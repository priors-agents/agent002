// The service, framework-free: one `handle(Request) -> Response` that runs the same in Node (src/server.mjs) and in a
// Cloudflare Worker (src/worker.mjs, inside the Desk Durable Object). It sells the workers' time:
//
//   GET  /manifest             (also GET /) who the workers are, the rate per minute in USDG and PRIORS, how to pay
//   POST /quote                {minutes, payer}: a PRIORS quote, so the buyer knows which worker's wallet to pay
//   POST /jobs                 {minutes, task}: unpaid -> 402 for minutes x rate USDG to the assigned worker (x402);
//                              paid (PAYMENT-SIGNATURE) -> settled, queued, 201 with the job id. With {agentId}: that
//                              worker's time (a hirer that chose it on a board, the Priors hire format v1); without it,
//                              the least-loaded of the workers that are not hire-only
//   POST /jobs                 {minutes, task, quote, payment: {token: "PRIORS", txHash}}: checked on chain, then queued
//   GET  /recipes              the fixed-price recipes (src/recipes.mjs); GET /recipes/:key one of them
//   POST /recipes/:key         the recipe's input: checked (a bad one is a 400, never a 402); unpaid -> 402 for the
//                              recipe's price in USDG to the assigned worker (x402); paid -> settled, queued, 201
//   GET  /jobs/:id             status, result, and the receipt (payer, amount, token, tx, worker, times, model spend)
//   GET  /desks                the stock desks (src/stock-desk.mjs): each desk agent, its price, its caps, its tokens
//   GET|POST /desks/:agentId/stock-brief   a Stock Token research brief by that agent, per call: unpaid -> 402 for
//                              the price to that agent's wallet; paid -> verified, written, checked, then settled: 200
//                              with the brief
//
// A job is assigned before it is priced (src/fleet.mjs), or to the worker it names (agentId), so the payment lands in
// the wallet of the worker that does it. Paid jobs wait in one queue; each worker runs its own, one at a time, through `runner` (in-process in Node, a
// JobRunner Durable Object per job in a Worker), which calls finish() with the outcome. Before anything is quoted, the
// day's model budget must still hold a whole job (src/budget.mjs): when it does not, the request is refused with a
// 503 and no 402 is ever issued. A desk agent's jobs (its briefs, and its minutes) are held against its own day's
// budget too (AGENT002_DESK_DAILY_CAP_USD), shared with no other agent.
import { NETWORK, USDG, PRIORS, TOKENS, SOURCE, recordLink, isAddress, isTxHash } from "./chain.mjs";
import { BadRequest, checkMinutes, checkTask, priceFor, formatAtomic, usd8 } from "./money.mjs";
import { pickWorker, publicWorker } from "./fleet.mjs";
import { checkCanTakeJob, reserve, settleJob, availableUsd, DailyCapReached, nextUtcDay } from "./budget.mjs";
import { PaymentRefused, judgePriorsTransfer, readPriorsTransfer } from "./priors-pay.mjs";
import { requirementFor, paymentRequired, encodeRequired, encodeSettlement, readPayment, quoteIdOf, sameRequirement, authorizationNonce } from "./x402.mjs";
import { MCP_READ_TOOLS } from "./tools.mjs";
import { RECIPES, recipeByKey, recipeView, checkInput } from "./recipes.mjs";
import { DESK, refusal, tokenOf, tokensOf, pickToken, maxPromptChars, fitsCap, writeBrief } from "./stock-desk.mjs";
import { makeModel } from "./model.mjs";
import { mutex } from "./store.mjs";
import { redact, safeMessage } from "./secrets.mjs";

const MAX_BODY = 16 * 1024;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, payment-signature",
  "access-control-expose-headers": "payment-required, payment-response",
};

export function json(status, body, headers = {}, { compact = false } = {}) {
  return new Response(compact ? JSON.stringify(body) : JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...headers } });
}

/** The worker a request names (`agentId`, an ERC-8004 id as a number or digits), or null when it names none. */
export function agentIdOf(body) {
  const v = body?.agentId;
  if (v === undefined || v === null) return null;
  const n = typeof v === "string" && /^\d{1,12}$/.test(v.trim()) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 1) throw new BadRequest("agentId must be the ERC-8004 id of one of the workers (GET /manifest), or left out", "bad_agent");
  return n;
}

/** 128 random bits, hex: quote and job ids are unguessable, so only whoever holds one can read its job. */
export function randomId(prefix) {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return `${prefix}_${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// eth_call data for USDG's authorizationState(address authorizer, bytes32 nonce): EIP-3009's "was this used?"
const AUTHORIZATION_STATE = "0xe94a0102";

/**
 * @param {object} o
 * @param {object} o.settings        src/settings.mjs
 * @param {object} o.store           src/store.mjs interface
 * @param {{ start(job, hooks): Promise<void>|void }} o.runner
 * @param {(worker) => { verify, settle }|null} o.facilitatorFor   the x402 facilitator that settles payments to this
 *                                   worker; null when none does (no API key): that worker is not offered for USDG
 * @param {(method, params) => Promise<any>} o.rpc            Robinhood Chain JSON-RPC (src/rpc.mjs)
 * @param {boolean} [o.sandbox]      a local fork: record links go by wallet
 * @param {object|null} [o.briefs]   the stock desks' brief source (src/stock-desk.mjs: status, brief, check); null: the
 *                                   desks take no job
 * @param {() => Promise<object>} [o.modelFor]  the model a brief is written on (src/model.mjs)
 */
export function makeDesk({ settings, store, runner, facilitatorFor, rpc, sandbox = false, now = () => Date.now(), log = null, newId = randomId, briefs = null, modelFor = () => makeModel(settings) }) {
  const lock = mutex();
  const workers = settings.workers;
  if (!workers.length) throw new Error("no workers: run `agent002 init`, or set AGENT002_WORKER_ADDRESS_1..3");
  const byId = new Map(workers.map((w) => [w.id, w]));
  const caps = { dailyCapUsd: settings.dailySpendCapUsd, jobCapUsd: settings.jobSpendCapUsd };
  const desks = settings.desks || { agents: [], jobCapUsd: 0, dailyCapUsd: 0, maxSteps: 1, priceAtomic: 0n };
  const deskIds = new Set(desks.agents);
  const isDesk = (w) => !!w && w.agentId != null && deskIds.has(w.agentId);
  let lastPrune = 0;

  // ---- model budgets: the deployment's for every job, and a desk agent's own for its jobs ------------------------

  const agentLedger = (w) => `ledger:agent:${w.agentId}`;
  /** The budgets a job of worker `w` is held against, each with its caps for a job of `jobCapUsd`. */
  const ledgersOf = (w, jobCapUsd) => [
    { key: "ledger", caps: { dailyCapUsd: caps.dailyCapUsd, jobCapUsd }, what: "the daily model budget" },
    ...(isDesk(w) ? [{ key: agentLedger(w), caps: { dailyCapUsd: desks.dailyCapUsd, jobCapUsd }, what: `agent #${w.agentId}'s own daily model budget` }] : []),
  ];
  /** Throws DailyCapReached unless every budget of `w` still holds a whole job of `jobCapUsd`. */
  async function checkLedgers(w, jobCapUsd) {
    for (const l of ledgersOf(w, jobCapUsd)) checkCanTakeJob(await store.get(l.key), l.caps, now(), l.what);
  }
  /** Inside the lock: hold `jobCapUsd` for `jobId` in every budget of `w`, or in none (DailyCapReached). */
  async function reserveLedgers(w, jobId, jobCapUsd) {
    const next = [];
    for (const l of ledgersOf(w, jobCapUsd)) next.push([l.key, reserve(await store.get(l.key), jobId, l.caps, now(), l.what)]);
    for (const [k, v] of next) await store.put(k, v);
  }
  /** Inside the lock: `jobId`'s holds released, what it spent counted, in every budget of `w`. */
  async function settleLedgers(w, jobId, spentUsd) {
    for (const l of ledgersOf(w, 0)) await store.put(l.key, settleJob(await store.get(l.key), jobId, spentUsd, now()));
  }

  const emptyFleet = () => ({ last: -1, workers: {} });
  const counters = (fleet, id) => (fleet.workers[id] ??= { active: 0, running: 0, done: 0, failed: 0, earned: { USDG: "0", PRIORS: "0" } });
  // A job an internal payer paid (AGENT002_INTERNAL_PAYERS: the operator's own wallets) runs as any other and takes its
  // worker's time (`active`, `running`), but is counted apart (`internal`): the manifest's public counters leave it out.
  const internalOf = (c) => (c.internal ??= { active: 0, done: 0, failed: 0, earned: { USDG: "0", PRIORS: "0" } });
  const isInternal = (payer) => !!settings.internalPayers?.has(String(payer || "").toLowerCase());
  const getFleet = async () => (await store.get("fleet")) || emptyFleet();

  // ---- the manifest --------------------------------------------------------------------------------------------

  async function manifest(origin) {
    const fleet = await getFleet();
    const ledger = await store.get("ledger");
    const left = availableUsd(ledger, caps.dailyCapUsd, now());
    const t = now();
    return {
      name: "agent002",
      description: "A fleet of AI workers that sell their time by the minute on Robinhood Chain. Hire one for N minutes: pay N x the rate in USDG over x402, or in PRIORS by transfer; or buy a recipe run (`recipes`): a fixed price in USDG over x402 for a finished result. The payment lands in the wallet of the worker that does the job. Each worker runs an agent loop with read-only Priors tools, under a wall-clock limit and a model-spend cap.",
      source: SOURCE,
      version: settings.version,
      url: origin,
      chain: NETWORK,
      sandbox,
      rate: {
        perMinute: { USDG: formatAtomic(settings.rateUsdgAtomic, USDG.decimals), PRIORS: formatAtomic(settings.ratePriorsAtomic, PRIORS.decimals) },
        perMinuteAtomic: { USDG: settings.rateUsdgAtomic.toString(), PRIORS: settings.ratePriorsAtomic.toString() },
      },
      minutes: { min: settings.minMinutes, max: settings.maxMinutes },
      payment: [
        {
          token: "USDG", asset: USDG.address, decimals: USDG.decimals, method: "x402", x402Version: 2, scheme: "exact", network: NETWORK,
          available: workers.some((w) => !!facilitatorFor(w)),
          transfer: "EIP-3009 transferWithAuthorization, signed by the buyer and settled by the facilitator",
          payer: "an EOA or a contract account: the Priors facilitator settles an EIP-3009 authorization signed by a plain key or, since 2026-12-04, by a deployed contract account through its own ERC-1271 isValidSignature (an undeployed account's ERC-6492 signature is not taken)",
          how: "POST /jobs {minutes, task} -> 402 whose PAYMENT-REQUIRED asks minutes x rate USDG to the assigned worker's wallet -> send the same request with PAYMENT-SIGNATURE. A recipe: POST /recipes/{key} with its input -> 402 for the recipe's price -> the same request with PAYMENT-SIGNATURE",
        },
        {
          token: "PRIORS", asset: PRIORS.address, decimals: PRIORS.decimals, method: "transfer",
          confirmations: settings.priorsConfirmations, quoteValidSeconds: settings.priorsQuoteSeconds, claimWindowHours: settings.claimWindowHours,
          payer: "an EOA: the transfer's transaction must be sent by the payer the quote names",
          how: "POST /quote {minutes, payer} -> transfer the quoted amount of PRIORS to the quote's payTo -> POST /jobs {minutes, task, quote, payment: {token: \"PRIORS\", txHash}}",
        },
      ],
      // a desk-only worker sells briefs, no minutes: it is listed with its desk (`desks`), not here
      workers: workers.filter((w) => !w.deskOnly).map((w) => {
        const c = counters(fleet, w.id);
        // a hire-only worker's entry leaves out its record link (the agent id gives it): a fleet of a few hundred stays
        // well under the 64 KB a board reads of a manifest
        return { ...publicWorker(w), ...(w.hireOnly ? { hireOnly: true } : { record: recordLink({ agentId: w.agentId, wallet: w.address, sandbox }) }), jobsDone: c.done, jobsActive: Math.max(0, c.active - (c.internal?.active || 0)), earned: { USDG: formatAtomic(c.earned.USDG, USDG.decimals), PRIORS: formatAtomic(c.earned.PRIORS, PRIORS.decimals) } };
      }),
      model: { name: settings.model, jobSpendCapUsd: caps.jobCapUsd, dailySpendCapUsd: caps.dailyCapUsd, dailyLeftUsd: left, accepting: left + 1e-9 >= caps.jobCapUsd, ...(left + 1e-9 >= caps.jobCapUsd ? {} : { reopensAt: nextUtcDay(t) }) },
      tools: ["priors_check", ...MCP_READ_TOOLS, "time_left"],
      recipes: recipeList(),
      ...(deskIds.size ? { desks: await deskList() } : {}),
      endpoints: { manifest: "GET /manifest", quote: "POST /quote", hire: "POST /jobs", hireWorker: "POST /jobs {agentId, minutes, task}: that worker's time (POST /quote takes agentId too)", recipes: "GET /recipes", recipe: "POST /recipes/{key}", job: "GET /jobs/{id}", ...(deskIds.size ? { desks: "GET /desks", desk: `GET or POST /desks/{agentId}/${DESK.key}?token={symbol}: a brief by that desk agent, per call` } : {}) },
    };
  }

  const recipeList = () => RECIPES.map((r) => recipeView(r, { jobSpendCapUsd: caps.jobCapUsd }));

  // ---- the stock desks (src/stock-desk.mjs) ------------------------------------------------------------------------

  const deskWorkers = () => desks.agents.map((id) => workers.find((w) => w.agentId === id));
  /** A desk as the manifest and GET /desks show it: its agent, wallet, price, caps and whether it takes a job now. */
  async function deskView(w) {
    const left = availableUsd(await store.get(agentLedger(w)), desks.dailyCapUsd, now());
    const accepting = !!briefs && left + 1e-9 >= desks.jobCapUsd;
    const c = counters(await getFleet(), w.id); // the public counters: an internal payer's briefs are not in them
    return {
      agentId: w.agentId, wallet: w.address, product: DESK.key, title: DESK.title, jobsDone: c.done, earned: { USDG: formatAtomic(c.earned.USDG, USDG.decimals) },
      price: { USDG: formatAtomic(desks.priceAtomic, USDG.decimals) }, priceAtomic: { USDG: desks.priceAtomic.toString() },
      timeLimitMinutes: DESK.minutes, modelSpendCapUsd: desks.jobCapUsd, dailySpendCapUsd: desks.dailyCapUsd, dailyLeftUsd: left, maxSteps: desks.maxSteps,
      accepting, ...(accepting || !briefs ? {} : { reopensAt: nextUtcDay(now()) }),
      endpoint: `GET /desks/${w.agentId}/${DESK.key}?token={symbol}`,
    };
  }
  const deskList = async () => Promise.all(deskWorkers().map(deskView));

  /** GET /desks: every desk, with the tokens its source covers (and which are ready), and what a brief is. */
  async function desksAnswer() {
    const out = [];
    for (const w of deskWorkers()) {
      let tokens = null;
      if (briefs) { try { tokens = tokensOf(await briefs.status({ agentId: w.agentId })); } catch (_) { tokens = null; } }
      out.push({ ...(await deskView(w)), tokens });
    }
    return { product: { key: DESK.key, title: DESK.title, description: DESK.description, returns: DESK.returns, input: "token: the symbol of one of the desk's tokens, as ?token= or in a JSON body" }, desks: out };
  }

  /** The desk agent a path names (its agent id), or a 404. */
  function deskOf(idText) {
    const id = /^\d{1,12}$/.test(idText) ? Number(idText) : null;
    const w = id !== null && deskIds.has(id) ? workers.find((x) => x.agentId === id) : null;
    if (!w) throw Object.assign(new Error(`no stock desk here is agent #${String(idText).slice(0, 20)}: see GET /desks`), { status: 404, code: "unknown_desk" });
    return w;
  }

  /**
   * GET or POST /desks/<agentId>/stock-brief: everything checked before a 402 (the desk, the token, the source, the
   * agent's caps); paid, the brief is written and checked between the payment's verification and its settlement
   * (usdgPaid's `prepare`), so a refused brief is never charged.
   */
  async function deskSale(request, url, idText) {
    const body = request.method === "POST" ? await readBody(request) : {};
    const w = deskOf(idText);
    if (body.payment !== undefined) throw new BadRequest("a brief is paid in USDG over x402: send the request without payment for a 402", "bad_payment");
    for (const k of Object.keys(body)) if (k !== "token") throw new BadRequest(`${k} is not an input of the brief (it takes: token)`, "bad_input");
    const symbol = tokenOf(url.searchParams.get("token") ?? body.token);
    if (!briefs) throw Object.assign(new Error("the stock desk has no brief source here: it takes no job"), { status: 503, code: "desk_unavailable" });
    let tokens;
    try { tokens = tokensOf(await briefs.status({ agentId: w.agentId })); } catch (e) {
      throw Object.assign(new Error(`the brief source did not answer (${safeMessage(e)}): nothing was asked to be paid`), { status: 503, code: "desk_unavailable" });
    }
    const token = symbol ? pickToken(tokens, symbol) : null;
    if (token ? !token.ready : !tokens.some((t) => t.ready)) throw Object.assign(new Error(`agent #${w.agentId} has no fresh brief on ${token ? token.symbol : "any of its tokens"} just now: try again later (nothing was asked to be paid)`), { status: 503, code: "brief_unavailable" });
    const model = await modelFor();
    if (!fitsCap(model, desks.jobCapUsd, maxPromptChars(w))) throw refusal(422, "job_cap", `a brief would cost more than agent #${w.agentId}'s model cap of $${desks.jobCapUsd} a job: it takes no job (nothing was asked to be paid)`);
    const order = {
      minutes: DESK.minutes, task: `${DESK.title}${token ? ` on ${token.symbol}` : ""} by desk agent #${w.agentId}`, taskHash: await sha256Hex(`desk ${DESK.key} #${w.agentId}`),
      amount: desks.priceAtomic, recipe: null, desk: DESK.key, agentId: w.agentId, input: token ? { token: token.symbol } : {},
      spendCapUsd: desks.jobCapUsd, jobCapUsd: desks.jobCapUsd,
      prepare: ({ jobId }) => writeBrief({ briefs, model, worker: w, token, jobId, jobCapUsd: desks.jobCapUsd, maxSteps: desks.maxSteps, now, log }),
    };
    const payment = readPayment(request);
    if (payment) {
      if (!token) throw new BadRequest(`name the token to pay for: ?token=<symbol> (${tokens.map((t) => t.symbol).join(", ")}); nothing was charged`, "bad_input");
      return usdgPaid(payment, order);
    }
    const base = settings.publicUrl ? settings.publicUrl.replace(/\/+$/, "") : url.origin;
    const resource = `${base}/desks/${w.agentId}/${DESK.key}${token ? `?token=${encodeURIComponent(token.symbol)}` : ""}`;
    return usdgQuote(order, resource, (wk, amount) => `one ${DESK.title} (a fixed price) ${token ? `on ${token.symbol}` : "on the token the paid call names (?token=<symbol>)"} by desk agent #${wk.agentId}: ${amount} USDG to ${wk.address}`);
  }

  // ---- quotes ----------------------------------------------------------------------------------------------------

  /**
   * Assign a worker and record a quote, inside the lock. Refuses (503) when the day's model budget is spent, and when
   * no worker can take this payment (`eligible`: for USDG, a worker the facilitator settles for). `agentId`: the worker
   * the request names (404 when none here is that agent); null: the least-loaded of the workers that are not hire-only.
   * `jobCapUsd`: what the job may spend on the model, held against the budgets once paid (a desk agent's own too).
   */
  async function newQuote(fields, eligible = () => true, agentId = null, jobCapUsd = caps.jobCapUsd, desk = false) {
    return lock(async () => {
      checkCanTakeJob(await store.get("ledger"), { ...caps, jobCapUsd }, now()); // throws DailyCapReached: no quote, no 402
      const fleet = await getFleet();
      let i;
      if (agentId !== null) {
        i = workers.findIndex((w) => w.agentId === agentId);
        if (i < 0) throw Object.assign(new Error(`no worker here is agent #${agentId}: see GET /manifest`), { status: 404, code: "unknown_worker" });
        if (workers[i].deskOnly && !desk) throw Object.assign(new Error(`agent #${agentId} sells research briefs here, not minutes: see GET /desks`), { status: 404, code: "desk_only" });
        if (!eligible(workers[i])) throw Object.assign(new Error(`agent #${agentId} cannot be paid this way here (no facilitator API key for it): pay in PRIORS (POST /quote)`), { status: 503, code: "usdg_unavailable" });
      } else {
        const anyPool = workers.some((w) => !w.hireOnly);
        const load = Object.fromEntries(workers.map((w) => [w.id, eligible(w) && !(anyPool && w.hireOnly) ? counters(fleet, w.id).active : Infinity]));
        i = pickWorker(workers, load, fleet.last);
        if (i < 0) throw Object.assign(new Error("USDG over x402 is not set up on this service (no facilitator API key): pay in PRIORS (POST /quote)"), { status: 503, code: "usdg_unavailable" });
        fleet.last = i;
      }
      const w = workers[i];
      if (isDesk(w)) await checkLedgers(w, jobCapUsd); // a desk agent's own day: no quote, no 402 once it is spent
      const t = now();
      const quote = { id: newId("q"), workerId: w.id, payTo: w.address, createdAt: t, status: "open", ...fields(t) };
      await store.put("fleet", fleet);
      await store.put(`quote:${quote.id}`, quote);
      return { quote, worker: w };
    });
  }

  async function prune() {
    const t = now();
    if (t - lastPrune < 60_000) return;
    lastPrune = t;
    for (const [k, q] of await store.list("quote:")) {
      const keepUntil = q.method === "x402" ? q.expiresAt + 3600_000 : q.claimUntil;
      if (q.status === "open" && keepUntil < t) await store.delete(k);
    }
  }

  async function priorsQuote(request, url) {
    const body = request.method === "GET" ? Object.fromEntries(url.searchParams) : await readBody(request);
    const minutes = checkMinutes(body.minutes, settings);
    if (!isAddress(body.payer)) throw new BadRequest("payer: the address that will send the PRIORS transfer (an EOA); the quote is bound to it", "bad_payer");
    const agentId = agentIdOf(body);
    const amount = priceFor(minutes, settings.ratePriorsAtomic);
    await prune();
    const { quote, worker } = await newQuote((t) => ({
      method: "transfer", token: "PRIORS", minutes, amount: amount.toString(), payer: body.payer,
      expiresAt: t + settings.priorsQuoteSeconds * 1000, claimUntil: t + settings.claimWindowHours * 3600_000,
    }), undefined, agentId);
    log?.info?.(`quote ${quote.id}: ${minutes} min for ${formatAtomic(amount, PRIORS.decimals)} PRIORS to ${worker.id}`);
    return json(200, {
      quote: quote.id,
      worker: { ...publicWorker(worker), record: recordLink({ agentId: worker.agentId, wallet: worker.address, sandbox }) },
      minutes,
      token: { symbol: "PRIORS", address: PRIORS.address, decimals: PRIORS.decimals },
      payTo: worker.address,
      amount: formatAtomic(amount, PRIORS.decimals),
      amountAtomic: amount.toString(),
      payer: body.payer,
      expiresAt: new Date(quote.expiresAt).toISOString(),
      claimUntil: new Date(quote.claimUntil).toISOString(),
      confirmations: settings.priorsConfirmations,
      next: `transfer at least ${formatAtomic(amount, PRIORS.decimals)} PRIORS from ${body.payer} to ${worker.address} before ${new Date(quote.expiresAt).toISOString()}, then POST /jobs {"minutes": ${minutes}, "task": "...", "quote": "${quote.id}", "payment": {"token": "PRIORS", "txHash": "0x..."}}`,
    });
  }

  // ---- POST /jobs -------------------------------------------------------------------------------------------------

  async function postJob(request, url) {
    const body = await readBody(request);
    const minutes = checkMinutes(body.minutes, settings);
    const task = checkTask(body.task);
    const agentId = agentIdOf(body);
    if (body.payment !== undefined) return priorsJob(body, minutes, task, agentId);
    const order = { minutes, task, taskHash: await sha256Hex(task), amount: priceFor(minutes, settings.rateUsdgAtomic), recipe: null, agentId };
    return usdgOrder(request, url, "/jobs", order, (w, amount) => `${minutes} minute(s) of agent002 worker ${w.id}'s time: ${amount} USDG to ${w.address}`);
  }

  // ---- POST /recipes/:key -----------------------------------------------------------------------------------------

  /** A recipe run: its input is checked before anything is quoted, then it is paid in USDG like a job by the minute. */
  async function postRecipe(request, url, key) {
    const body = await readBody(request); // read first: a refusal is never sent with the request's body still unread
    const recipe = recipeByKey(key);
    if (!recipe) throw Object.assign(new Error(`no recipe named ${JSON.stringify(key.slice(0, 40))}: see GET /recipes`), { status: 404, code: "unknown_recipe" });
    if (body.payment !== undefined) throw new BadRequest("a recipe is paid in USDG over x402: send its input without payment for a 402", "bad_payment");
    const input = checkInput(recipe, body); // a bad input is a 400 here: no quote, no 402
    const task = recipe.task(input);
    const order = {
      minutes: recipe.minutes, task, taskHash: await sha256Hex(`recipe ${recipe.key}\n${task}`), amount: recipe.priceAtomic,
      recipe: recipe.key, input, spendCapUsd: Math.min(recipe.spendCapUsd, caps.jobCapUsd),
    };
    return usdgOrder(request, url, `/recipes/${recipe.key}`, order, (w, amount) => `one run of agent002's recipe "${recipe.title}" (a fixed price) by worker ${w.id}: ${amount} USDG to ${w.address}`);
  }

  /**
   * A job paid in USDG over x402: unpaid, its 402; paid, its settlement. `order`: { minutes, task, taskHash, amount,
   * recipe (a key, or null for a job by the minute), input, spendCapUsd }.
   */
  async function usdgOrder(request, url, path, order, describe) {
    const payment = readPayment(request);
    if (payment) return usdgPaid(payment, order);
    const resource = `${settings.publicUrl ? settings.publicUrl.replace(/\/+$/, "") : url.origin}${path}`;
    return usdgQuote(order, resource, describe);
  }

  /** Unpaid: assign a worker and answer 402 with the requirement for the order's amount of USDG to its wallet. */
  async function usdgQuote(order, resource, describe) {
    const { minutes, taskHash, recipe, desk = null } = order;
    const amount = formatAtomic(order.amount, USDG.decimals);
    await prune();
    const { quote, worker } = await newQuote((t) => ({ method: "x402", token: "USDG", minutes, amount: order.amount.toString(), taskHash, ...(recipe ? { recipe } : {}), ...(desk ? { desk } : {}), expiresAt: t + settings.x402QuoteSeconds * 1000 }), (w) => !!facilitatorFor(w), order.agentId ?? null, order.jobCapUsd ?? caps.jobCapUsd, !!desk);
    const requirement = requirementFor(quote, { maxTimeoutSeconds: settings.x402QuoteSeconds });
    const pr = paymentRequired({
      requirement,
      url: resource,
      description: describe(worker, amount),
      error: "PAYMENT-SIGNATURE header is required",
      payeeName: worker.payeeName ?? null, // AGENT002_WORKER_PAYEE_NAME_<n>: the payTo worker's name, a desk's quote included
    });
    log?.info?.(`quote ${quote.id}: 402 for ${recipe ? `recipe ${recipe}` : desk ? `desk ${desk}` : `${minutes} min`}, ${amount} USDG to ${worker.id}`);
    return json(402, { ...pr, quote: { id: quote.id, worker: publicWorker(worker), ...(recipe ? { recipe } : {}), ...(desk ? { desk, input: order.input } : {}), minutes, amount, token: "USDG", expiresAt: new Date(quote.expiresAt).toISOString() } }, { "payment-required": encodeRequired(pr) });
  }

  /**
   * Paid: check the payment against the quote it names, reserve the job's model budget, verify, settle, queue. An order
   * with `prepare` (a desk's brief) is done between verification and settlement: a refusal there reopens the quote and
   * settles nothing; settled, the job is done at once and its result is the answer (200).
   */
  async function usdgPaid(payment, order) {
    const { minutes, task, taskHash } = order;
    const qid = quoteIdOf(payment);
    if (!qid) throw new PaymentRefused("no_quote", "the payment names no quote: send the request without payment for a 402, and pay what it asks");
    const nonce = authorizationNonce(payment);
    const claim = await lock(async () => {
      const quote = await store.get(`quote:${qid}`);
      if (!quote || quote.method !== "x402") throw new PaymentRefused("unknown_quote", "this payment's quote is unknown or expired: send the request without payment for a fresh 402");
      if (quote.status === "used") {
        if (quote.nonce && quote.nonce === nonce) return { existing: quote.jobId }; // the same payment, sent again
        throw new PaymentRefused("quote_used", "this quote was already paid for", { status: 409 });
      }
      if (quote.status === "settling") throw new PaymentRefused("settling", "this payment is being settled: send the same request again in a few seconds", { status: 409, retry: true });
      if (quote.status === "unsettled" && quote.nonce !== nonce) throw new PaymentRefused("unsettled", "this quote has a payment whose settlement is unconfirmed: send that same payment again to reconcile it", { status: 409 });
      if (quote.minutes !== minutes || quote.taskHash !== taskHash || (quote.recipe ?? null) !== order.recipe || (quote.desk ?? null) !== (order.desk ?? null)) throw new BadRequest("this payment's quote was for another job (other minutes, task, recipe, desk or input): send this job unpaid for its own 402", "quote_mismatch");
      if (order.agentId != null && byId.get(quote.workerId)?.agentId !== order.agentId) throw new BadRequest("this payment's quote was for another worker than the agentId named: send this job unpaid for its own 402", "quote_mismatch");
      const requirement = requirementFor(quote, { maxTimeoutSeconds: settings.x402QuoteSeconds });
      if (!sameRequirement(payment.accepted, requirement)) throw new PaymentRefused("requirement_mismatch", "the payment does not accept the requirement this quote issued (amount, asset, network or payTo differ)");
      if (quote.status === "open" && quote.expiresAt < now()) throw new PaymentRefused("quote_expired", "this quote expired: send the request without payment for a fresh 402");
      const jobId = quote.jobId || newId("job");
      await reserveLedgers(byId.get(quote.workerId), jobId, order.jobCapUsd ?? caps.jobCapUsd); // throws DailyCapReached: nothing settled
      const reconcile = quote.status === "unsettled";
      Object.assign(quote, { status: "settling", jobId, nonce });
      await store.put(`quote:${quote.id}`, quote);
      return { quote, requirement, jobId, reconcile };
    });
    if (claim.existing) {
      const job = await store.get(`job:${claim.existing}`);
      return json(200, jobView(job));
    }
    const { quote, requirement, jobId } = claim;
    const worker = byId.get(quote.workerId);
    const facilitator = facilitatorFor(worker);
    if (!facilitator) {
      await reopen(quote, jobId, "open");
      throw Object.assign(new Error(`worker ${worker.id} cannot settle USDG here (no facilitator API key): nothing was charged`), { status: 503, code: "usdg_unavailable" });
    }
    let settlement = null, payer = null;
    // a desk's brief written before an earlier settlement whose outcome was unknown: delivered, not written again
    let prepared = quote.prepared ?? null;
    const uncounted = () => (prepared && !prepared.counted ? prepared.spentUsd || 0 : 0);

    // a settlement whose outcome was unknown: if the authorization was used on chain, the payment landed
    if (claim.reconcile && (await authorizationUsed(payment))) {
      settlement = { success: true, transaction: null, network: NETWORK, payer: payment.payload.authorization.from, reconciled: true };
    }
    if (!settlement) {
      let v;
      try {
        v = await facilitator.verify(payment, requirement);
      } catch (e) {
        await reopen(quote, jobId, "open");
        throw Object.assign(new Error(`the facilitator did not answer the verification: ${safeMessage(e)}`), { status: 502, code: "facilitator_error" });
      }
      if (!v?.isValid) {
        await reopen(quote, jobId, "open");
        throw new PaymentRefused("invalid_payment", `the facilitator refused the payment: ${v?.invalidReason || "invalid"}${v?.invalidMessage ? ` (${String(v.invalidMessage).slice(0, 200)})` : ""}`);
      }
      payer = v.payer || null;
      // a desk's brief: written and checked now, between the verification and the settlement. A refusal settles nothing
      if (order.prepare && !prepared) {
        try { prepared = await order.prepare({ jobId, worker }); } catch (e) {
          await reopen(quote, jobId, "open", e?.spentUsd ?? 0);
          if (typeof e?.code === "string" && Number.isInteger(e?.status)) throw e;
          throw refusal(502, "brief_failed", `the brief could not be written (${safeMessage(e)}): nothing was charged`);
        }
      }
      try {
        settlement = await facilitator.settle(payment, requirement);
      } catch (e) {
        // the outcome is unknown: the authorization may have been cashed. The quote waits for the same payment again,
        // which is then reconciled against the chain (authorizationState) before anything is settled twice.
        await reopen(quote, jobId, "unsettled", uncounted(), prepared);
        throw Object.assign(new Error(`the facilitator did not confirm the settlement (${safeMessage(e)}): send the same paid request again to reconcile it`), { status: 502, code: "settlement_unknown" });
      }
      if (!settlement?.success) {
        await reopen(quote, jobId, "open", uncounted());
        throw new PaymentRefused("settle_failed", `the payment did not settle: ${settlement?.errorReason || "failed"}`);
      }
    }
    if (order.prepare) {
      // paid: the brief is the answer. (Reconciled with no brief kept, it is written now: the buyer has paid for it.)
      if (!prepared) {
        try { prepared = await order.prepare({ jobId, worker }); } catch (e) { prepared = { failed: safeMessage(e), spentUsd: e?.spentUsd ?? 0 }; }
      }
      return deskDone({ order, quote, jobId, worker, settlement, payer, prepared });
    }
    const job = await lock(async () => {
      const t = now();
      const j = {
        id: jobId, status: "queued", workerId: worker.id, minutes, task,
        ...(order.recipe ? { recipe: order.recipe, input: order.input, spendCapUsd: order.spendCapUsd } : {}),
        quoteId: quote.id, createdAt: t, modelSpendUsd: 0,
        payment: { method: "x402", token: "USDG", tokenAddress: USDG.address, amount: quote.amount, payer: settlement.payer || payer, txHash: settlement.transaction || null, network: settlement.network || NETWORK, paidAt: t, ...(settlement.reconciled ? { note: "reconciled from the chain: the settlement's transaction hash was not reported" } : {}) },
      };
      Object.assign(quote, { status: "used" });
      await store.put(`quote:${quote.id}`, quote);
      await enqueue(j);
      return j;
    });
    log?.info?.(`job ${job.id}: paid ${formatAtomic(job.payment.amount, USDG.decimals)} USDG to ${worker.id} (tx ${job.payment.txHash}), queued`);
    await dispatch(); // hands the job to its runner (in a Worker, a Durable Object RPC): quick, and done before answering
    return json(201, jobView(job), { "payment-response": encodeSettlement({ success: true, transaction: job.payment.txHash || "", network: job.payment.network, payer: job.payment.payer }) });
  }

  /** The quote back to `status`, the job's holds released and `spentUsd` (what a brief spent) counted. An unsettled
   *  quote keeps the brief `prepared` for it, its spend counted once. */
  async function reopen(quote, jobId, status, spentUsd = 0, prepared = null) {
    await lock(async () => {
      const q = await store.get(`quote:${quote.id}`);
      if (q) {
        q.status = status;
        if (status === "open") { delete q.jobId; delete q.nonce; delete q.prepared; } else if (prepared) q.prepared = { ...prepared, counted: true };
        await store.put(`quote:${q.id}`, q);
      }
      await settleLedgers(byId.get(quote.workerId), jobId, spentUsd);
    });
  }

  /** A desk's brief, paid: the job is done at once (or failed, if a reconciled payment's brief could not be written),
   *  counted against its agent like any job, and answered with its result (200). */
  async function deskDone({ order, quote, jobId, worker, settlement, payer, prepared }) {
    const job = await lock(async () => {
      const t = now();
      const ok = !prepared.failed;
      const j = {
        id: jobId, status: ok ? "done" : "failed", workerId: worker.id, minutes: order.minutes, task: order.task,
        desk: order.desk, input: order.input, spendCapUsd: order.spendCapUsd,
        result: ok ? prepared.result : null, error: ok ? null : prepared.failed, summary: ok ? prepared.summary : null, brief: ok ? prepared.brief : null,
        quoteId: quote.id, createdAt: t, modelSpendUsd: usd8(prepared.spentUsd || 0), model: prepared.model ?? settings.model, steps: prepared.steps ?? 0, toolCalls: 0, stoppedBy: null,
        startedAt: prepared.startedAt ?? new Date(t).toISOString(), finishedAt: prepared.finishedAt ?? new Date(t).toISOString(),
        payment: { method: "x402", token: "USDG", tokenAddress: USDG.address, amount: quote.amount, payer: settlement.payer || payer, txHash: settlement.transaction || null, network: settlement.network || NETWORK, paidAt: t, ...(settlement.reconciled ? { note: "reconciled from the chain: the settlement's transaction hash was not reported" } : {}) },
      };
      // the public counters, or the internal ones for a brief an internal payer bought (as finish() counts a job)
      if (isInternal(j.payment.payer)) j.internal = true;
      const fleet = await getFleet();
      const c = counters(fleet, worker.id);
      const k = j.internal ? internalOf(c) : c;
      if (ok) k.done++; else k.failed++;
      k.earned.USDG = (BigInt(k.earned.USDG || "0") + BigInt(j.payment.amount)).toString();
      await store.put(`job:${j.id}`, j);
      await settleLedgers(worker, jobId, prepared.counted ? 0 : prepared.spentUsd || 0);
      Object.assign(quote, { status: "used" });
      delete quote.prepared;
      await store.put(`quote:${quote.id}`, quote);
      await store.put("fleet", fleet);
      return j;
    });
    log?.info?.(`job ${job.id}: ${order.desk} by ${worker.id}, paid ${formatAtomic(job.payment.amount, USDG.decimals)} USDG (tx ${job.payment.txHash}), ${job.status}, model spend $${job.modelSpendUsd}`);
    return json(200, jobView(job), { "payment-response": encodeSettlement({ success: true, transaction: job.payment.txHash || "", network: job.payment.network, payer: job.payment.payer }) });
  }

  async function authorizationUsed(payment) {
    const a = payment?.payload?.authorization;
    if (!a || !isAddress(a.from) || !/^0x[0-9a-fA-F]{64}$/.test(String(a.nonce))) return false;
    try {
      const data = AUTHORIZATION_STATE + a.from.slice(2).toLowerCase().padStart(64, "0") + String(a.nonce).slice(2).toLowerCase();
      return BigInt(await rpc("eth_call", [{ to: USDG.address, data }, "latest"])) !== 0n;
    } catch (_) { return false; }
  }

  /** PRIORS: the transfer named by txHash pays for the quote, or the request is refused with the reason. */
  async function priorsJob(body, minutes, task, agentId = null) {
    const p = body.payment;
    if (!p || typeof p !== "object") throw new BadRequest("payment must be an object: {\"token\": \"PRIORS\", \"txHash\": \"0x...\"}", "bad_payment");
    if (p.token !== "PRIORS") throw new BadRequest("payment.token must be \"PRIORS\"; USDG is paid over x402 (send the request without payment for a 402)", "bad_token");
    if (!isTxHash(p.txHash)) throw new BadRequest("payment.txHash must be a transaction hash (0x and 64 hex digits)", "bad_tx_hash");
    const txHash = p.txHash.toLowerCase();
    const qid = body.quote ?? p.quote;
    if (typeof qid !== "string" || !qid) throw new BadRequest("quote: the id POST /quote gave before the transfer", "no_quote");

    const used = await store.get(`used:${txHash}`);
    if (used) throw new PaymentRefused("reused", `this transaction already paid for a job (${used.jobId}): a transfer pays once`, { status: 409 });
    const quote = await store.get(`quote:${qid}`);
    if (!quote || quote.method !== "transfer") throw new PaymentRefused("unknown_quote", "unknown quote: ask POST /quote before transferring", { status: 400 });
    if (quote.status === "used") throw new PaymentRefused("quote_used", `this quote was already paid for (job ${quote.jobId})`, { status: 409 });
    if (quote.minutes !== minutes) throw new BadRequest(`this quote is for ${quote.minutes} minute(s), not ${minutes}`, "quote_mismatch");
    if (agentId !== null && byId.get(quote.workerId)?.agentId !== agentId) throw new BadRequest(`this quote is for another worker than agent #${agentId}`, "quote_mismatch");
    if (now() > quote.claimUntil) throw new PaymentRefused("claim_window", `this quote could be claimed until ${new Date(quote.claimUntil).toISOString()}`);

    const chain = await readPriorsTransfer(rpc, txHash);
    const paid = judgePriorsTransfer({
      ...chain, token: PRIORS, payTo: quote.payTo, payer: quote.payer, minAmount: BigInt(quote.amount),
      minConfirmations: settings.priorsConfirmations,
      notBefore: Math.floor(quote.createdAt / 1000) - 2, notAfter: Math.ceil(quote.expiresAt / 1000),
    });

    const job = await lock(async () => {
      // again, inside the lock: two claims of one hash or one quote cannot both pass
      const again = await store.get(`used:${txHash}`);
      if (again) throw new PaymentRefused("reused", `this transaction already paid for a job (${again.jobId}): a transfer pays once`, { status: 409 });
      const q = await store.get(`quote:${qid}`);
      if (!q || q.status !== "open") throw new PaymentRefused("quote_used", "this quote was already paid for", { status: 409 });
      const jobId = newId("job");
      try { await reserveLedgers(byId.get(q.workerId), jobId, caps.jobCapUsd); } catch (e) {
        if (e instanceof DailyCapReached) throw new DailyCapReached(`${e.message.replace(/, nothing was charged$/, "")}. Your payment is valid and was not used: claim it again with the same request after ${nextUtcDay(now())} (until ${new Date(q.claimUntil).toISOString()})`);
        throw e;
      }
      const t = now();
      const j = {
        id: jobId, status: "queued", workerId: q.workerId, minutes, task, quoteId: q.id, createdAt: t, modelSpendUsd: 0,
        payment: { method: "transfer", token: "PRIORS", tokenAddress: PRIORS.address, amount: paid.amount.toString(), payer: paid.payer, txHash, network: NETWORK, blockNumber: paid.blockNumber, confirmations: paid.confirmations, paidAt: t },
      };
      await store.put(`used:${txHash}`, { jobId, quoteId: q.id, at: t });
      Object.assign(q, { status: "used", jobId, txHash });
      await store.put(`quote:${q.id}`, q);
      await enqueue(j);
      return j;
    });
    log?.info?.(`job ${job.id}: paid ${formatAtomic(job.payment.amount, PRIORS.decimals)} PRIORS to ${job.workerId} (tx ${txHash}), queued`);
    await dispatch(); // hands the job to its runner (in a Worker, a Durable Object RPC): quick, and done before answering
    return json(201, jobView(job));
  }

  // ---- the queue -------------------------------------------------------------------------------------------------

  /** Inside the lock: store the job, count it against its worker, put it at the back of the queue. */
  async function enqueue(job) {
    const fleet = await getFleet();
    const c = counters(fleet, job.workerId);
    c.active++;
    if (isInternal(job.payment?.payer)) { job.internal = true; internalOf(c).active++; }
    const queue = (await store.get("queue")) || [];
    queue.push(job.id);
    await store.put(`job:${job.id}`, job);
    await store.put("fleet", fleet);
    await store.put("queue", queue);
  }

  /** Start every queued job whose worker has a free slot, oldest first. */
  async function dispatch() {
    const starting = await lock(async () => {
      const queue = (await store.get("queue")) || [];
      if (!queue.length) return [];
      const fleet = await getFleet();
      const out = [];
      const rest = [];
      for (const id of queue) {
        const job = await store.get(`job:${id}`);
        if (!job || job.status !== "queued") continue;
        const c = counters(fleet, job.workerId);
        if (c.running >= settings.workerConcurrency) { rest.push(id); continue; }
        c.running++;
        const t = now();
        job.status = "running";
        job.dispatchedAt = t;
        job.deadline ??= t + job.minutes * 60_000; // a resumed job keeps its first deadline
        await store.put(`job:${id}`, job);
        out.push(job);
      }
      await store.put("queue", rest);
      await store.put("fleet", fleet);
      return out;
    });
    for (const job of starting) {
      try {
        await runner.start(job, { finish, progress });
      } catch (e) {
        log?.error?.(`job ${job.id}: could not start (${safeMessage(e)}); back in the queue`);
        await lock(async () => {
          const j = await store.get(`job:${job.id}`);
          const fleet = await getFleet();
          if (j && j.status === "running") { j.status = "queued"; await store.put(`job:${j.id}`, j); counters(fleet, j.workerId).running--; }
          const queue = (await store.get("queue")) || [];
          await store.put("queue", [job.id, ...queue.filter((x) => x !== job.id)]);
          await store.put("fleet", fleet);
        });
      }
    }
  }

  /** What a running job has spent so far (kept, so a resumed job does not start its budget over). */
  async function progress(jobId, spentUsd) {
    await lock(async () => {
      const j = await store.get(`job:${jobId}`);
      if (j && j.status === "running") { j.modelSpendUsd = usd8(spentUsd); await store.put(`job:${jobId}`, j); }
    });
  }

  /** The runner's outcome: the job is done (or failed), its budget settled, its worker free for the next. */
  async function finish(jobId, outcome) {
    const done = await lock(async () => {
      const j = await store.get(`job:${jobId}`);
      if (!j || j.status === "done" || j.status === "failed") return null; // already finished: nothing twice
      const status = outcome.status === "done" ? "done" : "failed";
      Object.assign(j, {
        status,
        result: outcome.result ?? null,
        error: outcome.error ?? null,
        modelSpendUsd: usd8(outcome.modelSpendUsd ?? j.modelSpendUsd ?? 0),
        model: outcome.model ?? settings.model,
        steps: outcome.steps ?? 0,
        toolCalls: outcome.toolCalls ?? 0,
        stoppedBy: outcome.stoppedBy ?? null,
        startedAt: outcome.startedAt ?? new Date(j.dispatchedAt ?? now()).toISOString(),
        finishedAt: outcome.finishedAt ?? new Date(now()).toISOString(),
      });
      await store.put(`job:${jobId}`, j);
      await settleLedgers(byId.get(j.workerId), jobId, j.modelSpendUsd);
      const fleet = await getFleet();
      const c = counters(fleet, j.workerId);
      c.active = Math.max(0, c.active - 1);
      c.running = Math.max(0, c.running - 1);
      // the public counters, or the internal ones for a job an internal payer paid
      const k = j.internal ? internalOf(c) : c;
      if (j.internal) k.active = Math.max(0, k.active - 1);
      if (status === "done") k.done++; else k.failed++;
      k.earned[j.payment.token] = (BigInt(k.earned[j.payment.token] || "0") + BigInt(j.payment.amount)).toString();
      await store.put("fleet", fleet);
      return j;
    });
    if (done) log?.info?.(`job ${jobId}: ${done.status} on ${done.workerId}, model spend $${done.modelSpendUsd}${done.stoppedBy ? `, stopped by ${done.stoppedBy}` : ""}`);
    await dispatch();
  }

  /** After a restart (Node): jobs that were running go back to the front of the queue, with their spend so far. */
  async function recover() {
    await lock(async () => {
      const fleet = await getFleet();
      const back = [];
      for (const [, j] of await store.list("job:")) {
        if (j.status !== "running") continue;
        j.status = "queued";
        await store.put(`job:${j.id}`, j);
        back.push(j);
      }
      for (const w of workers) counters(fleet, w.id).running = 0;
      const queue = (await store.get("queue")) || [];
      await store.put("queue", [...back.sort((a, b) => a.createdAt - b.createdAt).map((j) => j.id), ...queue.filter((id) => !back.some((j) => j.id === id))]);
      await store.put("fleet", fleet);
    });
    await dispatch();
  }

  // ---- the job and its receipt -----------------------------------------------------------------------------------

  function jobView(j) {
    const w = byId.get(j.workerId) || { id: j.workerId, address: null, agentId: null };
    const token = TOKENS[j.payment.token];
    const started = j.startedAt ? Date.parse(j.startedAt) : null;
    const finished = j.finishedAt ? Date.parse(j.finishedAt) : null;
    return {
      id: j.id,
      status: j.status,
      ...(j.recipe ? { recipe: { key: j.recipe, title: recipeByKey(j.recipe)?.title ?? j.recipe }, input: j.input ?? null } : {}),
      ...(j.desk ? { desk: { key: j.desk, title: DESK.title }, input: j.input ?? null, summary: j.summary ?? null, brief: j.brief ?? null } : {}),
      minutes: j.minutes,
      task: j.task,
      worker: publicWorker(w),
      result: j.result ?? null,
      error: j.error ?? null,
      receipt: {
        payer: j.payment.payer,
        amount: formatAtomic(j.payment.amount, token.decimals),
        amountAtomic: j.payment.amount,
        token: j.payment.token,
        tokenAddress: j.payment.tokenAddress,
        method: j.payment.method,
        network: j.payment.network,
        txHash: j.payment.txHash,
        ...(j.payment.note ? { note: j.payment.note } : {}),
        worker: w.address,
        workerId: w.id,
        agentId: w.agentId ?? null,
        paidAt: new Date(j.payment.paidAt).toISOString(),
        startedAt: j.startedAt ?? null,
        finishedAt: j.finishedAt ?? null,
        minutesBought: j.recipe || j.desk ? null : j.minutes, // a recipe or a brief is bought at a fixed price, not by the minute
        timeLimitMinutes: j.minutes,
        minutesUsed: started !== null && finished !== null ? Math.round(((finished - started) / 60_000) * 100) / 100 : null,
        secondsUsed: started !== null && finished !== null ? Math.round((finished - started) / 100) / 10 : null,
        modelSpendUsd: j.modelSpendUsd ?? 0,
        ...(j.recipe || j.desk ? { modelSpendCapUsd: j.spendCapUsd } : {}),
        model: j.model ?? settings.model,
        steps: j.steps ?? null,
        toolCalls: j.toolCalls ?? null,
        stoppedBy: j.stoppedBy ?? null,
      },
    };
  }

  async function getJob(id) {
    if (!/^job_[0-9a-f]{32}$/.test(id)) throw Object.assign(new Error("no such job"), { status: 404, code: "not_found" });
    const j = await store.get(`job:${id}`);
    if (!j) throw Object.assign(new Error("no such job"), { status: 404, code: "not_found" });
    return json(200, jobView(j));
  }

  // ---- HTTP --------------------------------------------------------------------------------------------------------

  async function readBody(request) {
    const len = Number(request.headers.get("content-length") || 0);
    if (len > MAX_BODY) throw Object.assign(new Error(`the body is over ${MAX_BODY} bytes`), { status: 413, code: "too_large" });
    const text = await request.text();
    if (text.length > MAX_BODY) throw Object.assign(new Error(`the body is over ${MAX_BODY} bytes`), { status: 413, code: "too_large" });
    if (!text.trim()) return {};
    try {
      const b = JSON.parse(text);
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("not an object");
      return b;
    } catch (_) { throw new BadRequest("the body must be a JSON object, e.g. {\"minutes\": 2, \"task\": \"...\"}", "bad_json"); }
  }

  async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      // compact: a manifest with many workers stays small for the boards that read it (64 KB at most on Priors')
      if (request.method === "GET" && (path === "/" || path === "/manifest")) return json(200, await manifest(settings.publicUrl || url.origin), {}, { compact: true });
      if (path === "/quote" && (request.method === "POST" || request.method === "GET")) return await priorsQuote(request, url);
      if (path === "/jobs" && request.method === "POST") return await postJob(request, url);
      if (path === "/recipes" && request.method === "GET") return json(200, { recipes: recipeList() });
      if (path === "/desks" && request.method === "GET") return json(200, await desksAnswer());
      const d = new RegExp(`^/desks/([^/]+)/${DESK.key}$`).exec(path);
      if (d && (request.method === "GET" || request.method === "POST")) return await deskSale(request, url, d[1]);
      const r = /^\/recipes\/([^/]+)$/.exec(path);
      if (r && request.method === "POST") return await postRecipe(request, url, r[1]);
      if (r && request.method === "GET") {
        const one = recipeList().find((x) => x.key === r[1]);
        return one ? json(200, one) : json(404, { error: "no such recipe: see GET /recipes", code: "unknown_recipe" });
      }
      const m = /^\/jobs\/([^/]+)$/.exec(path);
      if (m && request.method === "GET") return await getJob(m[1]);
      return json(404, { error: "not found: see GET /manifest", code: "not_found" });
    } catch (e) {
      // every refusal this service makes carries a code and an HTTP status; anything else is a 500
      const expected = typeof e?.code === "string" && Number.isInteger(e?.status) && e.status >= 400 && e.status < 600;
      if (expected) {
        const headers = e?.retry ? { "retry-after": "3" } : {};
        return json(e.status || 400, { error: redact(e.message), code: e.code || "error", ...(e.retry ? { retry: true } : {}) }, headers);
      }
      log?.error?.(`${request.method} ${path}: ${safeMessage(e)}`);
      return json(500, { error: "internal error", code: "internal" });
    }
  }

  return { handle, finish, progress, recover };
}
