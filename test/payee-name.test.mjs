// A worker's 402 names its payee (AGENT002_WORKER_PAYEE_NAME_<n>): the setting and its refusals; the 402's
// extensions["payee-name"] in the body and in PAYMENT-REQUIRED for a quote paid to a named worker, a desk's quote
// included; every other 402, and every 402 with no name set, the base's byte for byte (test/fixtures/payee-name-base.json,
// recorded from 737d8a5 by test/payee-name-fixture.mjs); a named quote's paid retry; the manifest's payer sentence; the
// README's words. Network-free: the facilitator checks the buyer's real EIP-3009 signature.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { settingsFromEnv } from "../src/settings.mjs";
import { FIXED_ENV, WALLETS, fixedAnswers, fixedDesk, request } from "./payee-name-fixture.mjs";
import { sign, fakeFacilitator } from "./support.mjs";

const BASE = JSON.parse(readFileSync(new URL("./fixtures/payee-name-base.json", import.meta.url), "utf8")).answers;
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const NAME = "agent002w1.hoodfi.eth";
const ONE = { AGENT002_WORKER_PAYEE_NAME_1: NAME };

// The draft's schema, as RWA-ID/x402-Identity writes it (specs/extensions/payee-name.md:71-84 at 1f249a3e).
const DRAFT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { name: { type: "string", minLength: 3, maxLength: 255, description: "An ENS name, ENSIP-15 normalized" } },
  required: ["name"],
  additionalProperties: false,
};
const extensionOf = (name) => ({ "payee-name": { info: { name }, schema: DRAFT_SCHEMA } });

const headerOf = (a, k) => a.headers.find(([n]) => n === k)?.[1] ?? null;
const otherHeaders = (a) => a.headers.filter(([n]) => n !== "payment-required");

/** A named answer is the base's with `extensions` added, and nothing else: its body less `extensions` is the base's
 *  text, its header less `extensions` the base's header, every other header the base's. */
function assertBaseWithName(a, base, name, label) {
  assert.equal(a.status, 402, label);
  const body = JSON.parse(a.body);
  assert.deepEqual(body.extensions, extensionOf(name), `${label}: the body's extensions`);
  const header = decodePaymentRequiredHeader(headerOf(a, "payment-required"));
  const { quote, ...pr } = body;
  assert.deepEqual(header, pr, `${label}: PAYMENT-REQUIRED carries the same object as the body`);
  assert.deepEqual(header.extensions, extensionOf(name), `${label}: the header's extensions`);
  const { extensions, ...rest } = body;
  assert.equal(JSON.stringify(rest, null, 2), base.body, `${label}: the body less extensions is the base's, byte for byte`);
  const { extensions: _, ...headerRest } = header;
  assert.equal(encodePaymentRequiredHeader(headerRest), headerOf(base, "payment-required"), `${label}: the header less extensions is the base's`);
  assert.deepEqual(otherHeaders(a), otherHeaders(base), `${label}: every other header is the base's`);
}

// ---- the setting --------------------------------------------------------------------------------------------------

test("setting: AGENT002_WORKER_PAYEE_NAME_<n> names worker n's payee; unset or empty, no name; hire-only and desk-only workers take none", () => {
  const s = settingsFromEnv({ ...FIXED_ENV, ...ONE, AGENT002_WORKER_PAYEE_NAME_3: "agent002w3.hoodfi.eth" });
  assert.deepEqual(s.workers.map((w) => [w.id, w.payeeName ?? null]), [
    ["w1", NAME], ["w2", null], ["w3", "agent002w3.hoodfi.eth"], ["a20201", null], ["d20101", null],
  ]);
  for (const v of [undefined, "", "   "]) {
    const t = settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_1: v });
    assert.ok(t.workers.every((w) => !("payeeName" in w)), `${JSON.stringify(v)}: no name`);
  }
  // the longest name the schema takes, and a value with spaces around it (as every setting, trimmed)
  const longest = `${"a".repeat(251)}.eth`;
  assert.equal(longest.length, 255);
  assert.equal(settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_1: longest }).workers[0].payeeName, longest);
  assert.equal(settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_1: ` ${NAME} ` }).workers[0].payeeName, NAME);
  assert.equal(settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_1: "a-b.c0.eth" }).workers[0].payeeName, "a-b.c0.eth");
});

test("setting: the Node CLI's workers (from .agent002/workers.json) take their names from the environment, and the caller's objects are left as they were", () => {
  const base = [{ id: "w1", n: 1, address: WALLETS.w1, agentId: null }, { id: "w2", n: 2, address: WALLETS.w2, agentId: null }];
  const s = settingsFromEnv(ONE, { workers: base });
  assert.deepEqual(s.workers.map((w) => [w.id, w.payeeName ?? null]), [["w1", NAME], ["w2", null]]);
  assert.equal("payeeName" in base[0], false);
});

test("setting: any value that is not lower-case letter-digit-hyphen labels ending in .eth, 3 to 255 characters, stops the start with the setting's name", () => {
  const bad = [
    "Agent002w1.hoodfi.eth", // an upper-case letter
    "agent002w1.hoodfi", //     not under .eth
    "agent002w1.hoodfi.ETH",
    "eth", //                   no label under .eth
    ".eth",
    "agent002w1..eth", //       an empty label
    "agent002w1.hoodfi.eth.", // a trailing dot
    "-w1.hoodfi.eth", //        a label starting with a hyphen
    "w1-.hoodfi.eth", //        a label ending with one
    "xn--w1.hoodfi.eth", //     "--" at a label's 3rd and 4th characters (ENSIP-15 refuses it)
    "ag--1.eth",
    "agent_002.eth", //         another ASCII character
    "agent002 w1.eth",
    "agentéw1.eth", //          not ASCII (no ENSIP-15 normalizer here)
    "agent002w1。hoodfi.eth", // a full-width dot
    `${"a".repeat(252)}.eth`, //  256 characters
  ];
  for (const v of bad) {
    assert.throws(() => settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_2: v }), (e) => {
      assert.match(e.message, /^AGENT002_WORKER_PAYEE_NAME_2 /, JSON.stringify(v));
      return true;
    }, JSON.stringify(v));
  }
  // a name for a worker that is not there
  assert.throws(() => settingsFromEnv({ ...FIXED_ENV, AGENT002_WORKER_PAYEE_NAME_4: "agent002w4.hoodfi.eth" }), /^Error: AGENT002_WORKER_PAYEE_NAME_4 names no worker/);
});

// ---- the 402 ------------------------------------------------------------------------------------------------------

test("402: with no name set, every answer of the fixed fleet is the base's, byte for byte (737d8a5)", async () => {
  const now = await fixedAnswers();
  for (const [name, base] of Object.entries(BASE)) {
    if (name === "manifest") continue; // the payer sentence: below
    assert.deepEqual(now[name], base, name);
  }
});

test("402: a USDG quote paid to a named worker declares extensions[\"payee-name\"] (the draft's schema) in the body and in PAYMENT-REQUIRED; the others are the base's, byte for byte", async () => {
  const now = await fixedAnswers(ONE);
  // paid to w1: a job naming it, a job assigned to it, and its desk's brief
  for (const k of ["job-w1", "job-any", "desk-w1"]) {
    assert.equal(JSON.parse(now[k].body).accepts[0].payTo, WALLETS.w1, k);
    assertBaseWithName(now[k], BASE[k], NAME, k);
  }
  // w2 and w3 unnamed (a job each, and a recipe assigned to w2), the hire-only and the desk-only worker: the base's bytes
  for (const k of ["job-w2", "job-w3", "recipe", "hire-only", "desk-only"]) {
    assert.deepEqual(now[k], BASE[k], k);
    assert.equal("extensions" in JSON.parse(now[k].body), false, k);
    assert.equal("extensions" in decodePaymentRequiredHeader(headerOf(now[k], "payment-required")), false, k);
  }
});

test("402: each named worker declares its own name", async () => {
  const names = { AGENT002_WORKER_PAYEE_NAME_1: "agent002w1.hoodfi.eth", AGENT002_WORKER_PAYEE_NAME_2: "agent002w2.hoodfi.eth", AGENT002_WORKER_PAYEE_NAME_3: "agent002w3.hoodfi.eth" };
  const now = await fixedAnswers(names);
  for (const [k, name] of [["job-w1", "agent002w1.hoodfi.eth"], ["job-w2", "agent002w2.hoodfi.eth"], ["job-w3", "agent002w3.hoodfi.eth"], ["recipe", "agent002w2.hoodfi.eth"], ["desk-w1", "agent002w1.hoodfi.eth"]]) {
    assertBaseWithName(now[k], BASE[k], name, k);
  }
  for (const k of ["hire-only", "desk-only"]) assert.deepEqual(now[k], BASE[k], k);
});

test("402: a named quote's paid retry settles against the requirement it issued, with the extension echoed or not", async () => {
  for (const echo of [true, false]) {
    const facilitator = fakeFacilitator();
    const desk = fixedDesk(ONE, { facilitator });
    const job = { agentId: 9001, minutes: 2, task: "A paid fixture task." };
    const r402 = await desk.handle(request("POST", "/jobs", job));
    assert.equal(r402.status, 402);
    const pr = decodePaymentRequiredHeader(r402.headers.get("payment-required"));
    assert.deepEqual(pr.extensions, extensionOf(NAME));
    const buyer = ethers.Wallet.createRandom();
    let signature = await sign(buyer, pr.accepts[0]);
    // an x402 v2 client echoes the 402's resource and extensions in its payload
    if (echo) signature = encodePaymentSignatureHeader({ ...decodePaymentSignatureHeader(signature), resource: pr.resource, extensions: pr.extensions });
    const paid = await desk.handle(request("POST", "/jobs", job, { "payment-signature": signature }));
    assert.equal(paid.status, 201, await paid.clone().text());
    assert.deepEqual(facilitator.settled.map((s) => [s.to, s.amount, s.from]), [[WALLETS.w1, "200000", buyer.address]], `echo ${echo}`);
  }
});

// ---- the manifest -------------------------------------------------------------------------------------------------

const PAYER = /^an EOA or a contract account: /;
test("manifest: the base's, byte for byte, but for the USDG payer sentence, which says what the facilitator settles now; a name changes nothing in it", async () => {
  const off = (await fixedAnswers()).manifest;
  const base = JSON.parse(BASE.manifest.body);
  const now = JSON.parse(off.body);
  const sentence = now.payment[0].payer;
  assert.match(sentence, PAYER);
  assert.match(sentence, /since 2026-12-04/);
  assert.match(sentence, /ERC-1271/);
  assert.match(sentence, /ERC-6492 signature is not taken/);
  assert.doesNotMatch(sentence, /only|no smart-contract/);
  base.payment[0].payer = sentence;
  assert.equal(off.body, JSON.stringify(base), "the manifest less its payer sentence is the base's");
  assert.deepEqual([off.status, off.headers], [BASE.manifest.status, BASE.manifest.headers]);
  assert.equal(now.payment[1].payer, JSON.parse(BASE.manifest.body).payment[1].payer, "the PRIORS payer sentence is unchanged");
  assert.deepEqual((await fixedAnswers(ONE)).manifest, off, "a name set changes nothing in the manifest");
});

// ---- the words ----------------------------------------------------------------------------------------------------

/** The batch's words rules, for a string this change adds. */
function assertWords(text, label) {
  for (const [re, why] of [
    [/\bwill\b/i, "a promise"], [/guarantee/i, "a promise"], [/approved/i, "a promise"], [/\bprice\b/i, "price talk"],
    [/\bsafe\b/, "\"safe\" only for the Safe"], [/insurance/i, "\"cover\", never \"insurance\""], [/leverage/i, "never \"leverage\""],
    [/\$PRIORS/, "no new string names $PRIORS"], [/endorse/i, "an endorsement"],
  ]) assert.doesNotMatch(text, re, `${label}: ${why}`);
}
/** The README's paragraphs, a table's rows each its own. */
const paragraphs = (md) => md.split(/\n\s*\n/).flatMap((p) => (p.startsWith("|") ? p.split("\n") : [p]));

test("words: the README names its setting, says a named worker names its payee, credits the draft's authors, and its new words keep the rules", () => {
  assert.match(README, /^\| `AGENT002_WORKER_PAYEE_NAME_<n>` \| none \| /m, "the configuration table names the setting");
  const added = paragraphs(README).filter((p) => /payee-name|PAYEE_NAME|ERC-1271|contract account/.test(p));
  assert.ok(added.length >= 3, `the README's new paragraphs (${added.length})`);
  const text = added.join("\n\n");
  assert.match(text, /names its payee/);
  assert.match(text, /https:\/\/github\.com\/RWA-ID\/x402-Identity\/blob\/main\/specs\/extensions\/payee-name\.md/);
  assert.doesNotMatch(README, /settles only EOA payers|only for EOA payers|is not settled/, "no sentence left saying contract payers are not settled");
  assertWords(text, "README");
});

test("words: the manifest's sentence and the setting's refusals keep the rules", async () => {
  assertWords(JSON.parse((await fixedAnswers()).manifest.body).payment[0].payer, "manifest");
  for (const over of [{ AGENT002_WORKER_PAYEE_NAME_1: "Bad.eth" }, { AGENT002_WORKER_PAYEE_NAME_4: "w4.hoodfi.eth" }]) {
    try { settingsFromEnv({ ...FIXED_ENV, ...over }); assert.fail("not refused"); } catch (e) { assertWords(e.message, Object.keys(over)[0]); }
  }
});
