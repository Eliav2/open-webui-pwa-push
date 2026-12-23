// An answer nobody reads stays an open request; with a few of them Chrome held its first push subscription back for a minute
// (ELI-713). Each of our own requests, answered in ways we have no use for: every answer is read or cancelled.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (name) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
const PAGE = read("oc-push.js"), WORKER = read("oc-sw.js");
const pick = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, "not found: " + from);
  return src.slice(a, b);
};
const tick = () => new Promise(setImmediate);

async function unread(code, call, answers, more = {}) {
  const given = [], queue = [...answers];
  const fetch = async () => {
    const res = (queue.length > 1 ? queue.shift() : queue[0])();
    Object.defineProperty(res, "type", { value: "basic" });
    given.push(res);
    return res;
  };
  const sandbox = { fetch, Response, Headers, URL, Set, AbortSignal, Uint8Array, btoa, ...more };
  await vm.runInNewContext(code + "\n;(async () => { try { return await (" + call + "); } catch (_) {} })()", sandbox);
  await tick();
  assert.ok(given.length, "nothing was asked: " + call);
  return given.filter((r) => r.body && !r.bodyUsed).length;
}
const answer = (status, headers) => () => new Response("{}", { status, headers });
const REFUSED = [401, 403, 404, 429, 500, 503];

const page = `const store = { get: () => "" }, authHeaders = () => ({}), identity = () => ({ user: "u1" }), check = () => {}, validate = async () => {},
  invalidate = () => {}, tokenUser = () => "u1", confirmTexts = () => {}, OWN_READ = "x-oc-own", OWN_KEPT = "1", OWN_FRESH = "fresh",
  KEPT_HEADER = "x-oc-kept", NOT_SAVED_HEADER = "x-oc-not-saved", GONE_CHAT = "gone", GONE_STATUS = new Set([401, 403, 404]);\n` +
  pick(PAGE, "  async function boundState(", "  const signedIn = ") + pick(PAGE, "  const session = () => call(", "  // The function's state (devices") +
  pick(PAGE, "  const fromServer = async", "  // Already sent:");
const me = () => Response.json({ id: "u1" });
for (const [call, before] of [["session()", []], ["boundState(identity())", []], ["fromServer('c1')", [me]], ["kept('c1')", []], ["modelIds()", []]]) {
  test("the page's " + call + ": a refused answer is read to its end", async () => {
    for (const status of REFUSED) assert.equal(await unread(page, call, [...before, answer(status)]), 0, String(status));
  });
}
test("the page's fromServer(): the worker's own copy, not the server's answer, is read too", async () => {
  for (const mark of ["x-oc-kept", "x-oc-not-saved"]) assert.equal(await unread(page, "fromServer('c1')", [me, answer(200, { [mark]: "1" })]), 0, mark);
});

const worker = `const self = { location: { origin: "https://chat.example" } }, down = (r) => !r || r.status >= 500, NO_STORE = "no-store", MANUAL = "manual",
  keepable = (r) => r.status === 200, OMIT = "omit", ABORT = "AbortError", WHO = "/api/v1/auths/", ID_TYPE = "string", invalidateChats = async () => {},
  req = { headers: new Headers(), credentials: "same-origin" };
  let epochs = 0; const activeChatSession = null;
  Object.defineProperty(globalThis, "chatEpoch", { get: () => epochs++ });\n` +
  pick(WORKER, "const unused = ", "// A message in the chat as the user") + pick(WORKER, "async function principal(", "// Open WebUI's own check of who") +
  pick(WORKER, "const ACCOUNT_CHECKS", "async function verifiedChatSession(");
for (const call of ["api('/x')", "principal(req)"]) {
  test("the worker's " + call + ": a refused answer is cancelled", async () => {
    for (const status of REFUSED) assert.equal(await unread(worker, call, [answer(status)]), 0, String(status));
  });
}
test("the worker's account check, asked again: the answers it drops are cancelled", async () => {
  assert.equal(await unread(worker, "accountCheck(req)", [answer(401)]), 0);
});
