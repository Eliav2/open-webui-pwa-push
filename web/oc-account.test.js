// Exercise the actual Worker handler with synthetic cookies and a fake origin only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../examples/cloudflare-worker/src/index.js", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace("export default", "globalThis.worker =");
const origin = "https://owui.invalid";
async function submit(cookie, expected, source = origin) {
  const writes = [], upstream = [];
  let browserCookie = cookie;
  const sandbox = { URL, Response, fetch: async (url, init) => {
    upstream.push(url.pathname);
    assert.equal(url.origin, origin);
    const principal = init.headers.cookie;
    if (url.pathname === "/api/v1/auths/") {
      assert.equal(init.headers.origin, undefined);
      browserCookie = "B";
      return Response.json({ id: principal });
    }
    assert.equal(url.pathname, "/api/v1/users/user/settings/update");
    if (init.headers.origin !== origin) return new Response(null, {status:403});
    writes.push({ principal, body: JSON.parse(init.body) });
    return Response.json({});
  }};
  vm.runInNewContext(src, sandbox);
  const result = await sandbox.worker.fetch(new Request(origin + "/oc-push-state", {
    method: "POST", headers: { cookie: browserCookie, ...(source === null ? {} : {origin: source}), "x-oc-account": expected },
    body: JSON.stringify({ "web_push:test": { subscriptions: "[]" }, ui: { language: "x" } }),
  }), { FUNCTION_ID: "test" });
  return { status: result.status, writes, browserCookie, upstream };
}

test("a switch before the request arrives is refused by the Worker", async () => {
  const r = await submit("B", "A");
  assert.equal(r.status, 403);
  assert.deepEqual(r.writes, []);
});

test("a switch after authentication cannot redirect the write to B", async () => {
  const r = await submit("A", "A");
  assert.equal(r.status, 200);
  assert.equal(r.browserCookie, "B");
  assert.deepEqual(r.writes, [{ principal: "A", body: {"web_push:test":{subscriptions:"[]"}} }]);
});

for (const source of [null, "null", "https://other.invalid"]) {
  test("reject missing or untrusted Origin: " + JSON.stringify(source), async () => {
    const r = await submit("A", "A", source);
    assert.deepEqual(r.upstream, []);
    assert.equal(r.status, 403);
    assert.deepEqual(r.writes, []);
  });
}

// workerd rejects redirect:"error" before dispatch. Model that restriction,
// and verify a redirect is never followed with the caller's cookie.
async function readState(failPath, status) {
  const paths = [];
  const sandbox = { URL, Response, fetch: async (url, init) => {
    if (init.redirect !== "manual") throw new TypeError("expected workerd manual redirect mode");
    paths.push(url.pathname);
    assert.deepEqual(Object.keys(init.headers).sort(), ["content-type", "cookie"]);
    if (url.pathname === failPath) return new Response(null, {status, headers:{location:"https://access.invalid/"}});
    if (url.pathname === "/api/v1/auths/") return Response.json({id:"A"});
    if (url.pathname === "/api/v1/users/user/settings") return Response.json({"web_push:test": {subscriptions:"[]"}});
    return Response.json(null); // OWUI: authenticated, no legacy record
  }};
  vm.runInNewContext(src, sandbox);
  const response = await sandbox.worker.fetch(new Request(origin + "/oc-push-state", {
    headers: {cookie:"fake", "x-oc-account":"A", "CF-Access-Client-Secret":"fake-only"},
  }), {FUNCTION_ID:"test"});
  return {response, paths};
}

test("workerd can read settings with a null legacy record without forwarding Access headers", async () => {
  const {response, paths} = await readState();
  assert.equal(response.status, 200);
  assert.equal(paths.length, 3);
  assert.deepEqual(await response.json(), {account:"A", state:{subscriptions:"[]"}});
});

for (const status of [302, 401, 403]) {
  test("auth " + status + " stops before settings or legacy", async () => {
    const {response, paths} = await readState("/api/v1/auths/", status);
    assert.equal(response.ok, false);
    assert.deepEqual(paths, ["/api/v1/auths/"]);
  });
}
for (const path of ["/api/v1/users/user/settings", "/api/v1/functions/id/test/valves/user"]) {
  test("a failed read is not empty state: " + path, async () => {
    const {response, paths} = await readState(path, 503);
    assert.equal(response.ok, false);
    assert.ok(paths.includes(path));
  });
}

// A message that waited on a device (ELI-713): the account checked and the account that sends are one cookie's.
async function waiting({ cookie = "A", expected = "A", source = origin, method = "POST", who } = {}) {
  const sent = [], paths = [];
  const sandbox = { URL, Response, fetch: async (url, init) => {
    paths.push(url.pathname);
    if (url.pathname === "/api/v1/auths/") return who ? who() : Response.json({ id: init.headers.cookie });
    sent.push({ path: url.pathname, as: init.headers.cookie, origin: init.headers.origin, body: init.body, auth: init.headers.authorization });
    return Response.json({ status: true });
  }};
  vm.runInNewContext(src, sandbox);
  const headers = { "x-oc-send": "1", authorization: "Bearer other", ...(cookie && { cookie }), ...(source && { origin: source }), ...(expected && { "x-oc-account": expected }) };
  const res = await sandbox.worker.fetch(new Request(origin + "/oc-push-state", { method, headers, ...(method === "POST" && { body: '{"chat_id":"c"}' }) }), {});
  return { status: res.status, why: res.headers.get("x-oc-refused"), sent, paths };
}

test("a waiting message is sent with the cookie its account was checked with, push on or off", async () => {
  const r = await waiting();
  assert.equal(r.status, 200);
  assert.deepEqual(r.sent, [{ path: "/api/chat/completions", as: "A", origin, body: '{"chat_id":"c"}', auth: undefined }]);
});

for (const [name, how] of Object.entries({
  "another account's cookie": { cookie: "B" },
  "no cookie": { cookie: "" },
  "no account named": { expected: "" },
  "another origin": { source: "https://other.invalid" },
  "no origin": { source: "" },
  "a read": { method: "GET" },
  "a refused check": { who: () => new Response(null, { status: 401 }) },
  "a redirected check": { who: () => new Response(null, { status: 302, headers: { location: "https://access.invalid/" } }) },
  "a check with no account in it": { who: () => Response.json(null) },
  "a check that is not JSON": { who: () => new Response("<html>") },
  "a check with no answer": { who: () => Promise.reject(new TypeError("network")) },
})) {
  test("a waiting message is not sent: " + name, async () => {
    const r = await waiting(how);
    assert.ok([401, 403, 502].includes(r.status), String(r.status));
    assert.deepEqual(r.sent, []);
  });
}

test("the page can tell why nothing was sent", async () => {
  const is = async (how) => { const r = await waiting(how); return [r.status, r.why]; };
  assert.deepEqual(await is({ cookie: "B" }), [403, "account"]);
  assert.deepEqual(await is({ who: () => new Response(null, { status: 401 }) }), [401, null]);   // the login ran out
  assert.deepEqual(await is({ who: () => new Response(null, { status: 503 }) }), [502, null]);
  assert.deepEqual(await is({ who: () => Promise.reject(new TypeError("network")) }), [502, null]);
});
