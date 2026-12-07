// A fixed fleet's answers, byte for byte: three numbered workers (w1 also a stock desk), a hire-only worker and a
// desk-only worker, with fixed wallets, ids and clock, so the 402s and the manifest recorded from one commit can be held
// against another's (test/payee-name.test.mjs). No network: the facilitator, the chain, the brief source and the model
// are stand-ins that the unpaid answers never call. Recorded with
//   node test/payee-name-fixture.mjs <commit> > test/fixtures/payee-name-base.json
import { pathToFileURL } from "node:url";
import { makeDesk } from "../src/desk.mjs";
import { memoryStore } from "../src/store.mjs";
import { settingsFromEnv } from "../src/settings.mjs";

export const WALLETS = Object.freeze({
  w1: "0x1000000000000000000000000000000000000001",
  w2: "0x1000000000000000000000000000000000000002",
  w3: "0x1000000000000000000000000000000000000003",
  hire: "0x2000000000000000000000000000000000000001",
  deskOnly: "0x3000000000000000000000000000000000000001",
});

export const FIXED_ENV = Object.freeze({
  AGENT002_MODEL: "stub",
  AGENT002_WORKER_ADDRESS_1: WALLETS.w1, AGENT002_WORKER_AGENT_ID_1: "9001",
  AGENT002_WORKER_ADDRESS_2: WALLETS.w2, AGENT002_WORKER_AGENT_ID_2: "9002",
  AGENT002_WORKER_ADDRESS_3: WALLETS.w3, AGENT002_WORKER_AGENT_ID_3: "9003",
  AGENT002_HIRE_WORKERS: `20201:${WALLETS.hire}`,
  AGENT002_STOCK_DESKS: `9001,20101:${WALLETS.deskOnly}`,
});

/** The fixture's clock: every quote is issued at this instant. */
export const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
export const ORIGIN = "https://agent002.priors.trade";

const TASK = "Fixture task: summarize Priors agent 437.";
/** The fixed requests, answered in this order by one desk: [name, method, path, body]. */
export const REQUESTS = Object.freeze([
  ["job-w1", "POST", "/jobs", { agentId: 9001, minutes: 2, task: TASK }],
  ["job-w2", "POST", "/jobs", { agentId: 9002, minutes: 2, task: TASK }],
  ["job-w3", "POST", "/jobs", { agentId: 9003, minutes: 3, task: TASK }],
  ["job-any", "POST", "/jobs", { minutes: 1, task: TASK }],
  ["recipe", "POST", "/recipes/agent-file", { agent: 437 }],
  ["desk-w1", "GET", "/desks/9001/stock-brief?token=TSLA"],
  ["desk-only", "GET", "/desks/20101/stock-brief?token=TSLA"],
  ["hire-only", "POST", "/jobs", { agentId: 20201, minutes: 2, task: TASK }],
  ["manifest", "GET", "/manifest"],
]);

const unused = (what) => async () => { throw new Error(`${what} is not called by an unpaid answer`); };
const briefs = { status: async () => ({ tokens: [{ symbol: "TSLA", name: "Tesla", ready: true }] }), brief: unused("the brief source"), check: unused("the check") };
const model = { name: "fixture", estimateUsd: () => 0.001, maxTokensFor: () => 500, complete: unused("the model") };
const noFacilitator = { verify: unused("the facilitator"), settle: unused("the facilitator") };

/** The fixed desk, with `over` added to its environment; `facilitator` settles for every worker. */
export function fixedDesk(over = {}, { facilitator = noFacilitator } = {}) {
  const settings = settingsFromEnv({ ...FIXED_ENV, ...over });
  let n = 0;
  return makeDesk({
    settings, store: memoryStore(), runner: { start() {} }, facilitatorFor: () => facilitator,
    rpc: unused("the chain"), now: () => T0, newId: (p) => `${p}_${String(++n).padStart(32, "0")}`,
    briefs, modelFor: async () => model,
  });
}

export const request = (method, path, body, headers = {}) => new Request(`${ORIGIN}${path}`, {
  method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** Each fixed request's answer from one fixed desk: { name: { status, headers: [[name, value]...] sorted, body } }. */
export async function fixedAnswers(over = {}) {
  const desk = fixedDesk(over);
  const out = {};
  for (const [name, method, path, body] of REQUESTS) {
    const r = await desk.handle(request(method, path, body));
    out[name] = { status: r.status, headers: [...r.headers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), body: await r.text() };
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const from = process.argv[2] || null;
  process.stdout.write(`${JSON.stringify({ from, answers: await fixedAnswers() }, null, 2)}\n`);
}
