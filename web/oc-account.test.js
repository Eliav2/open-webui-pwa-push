// Exercise the actual Worker handler with synthetic cookies and a fake origin only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../examples/cloudflare-worker/src/index.js", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace("export default", "globalThis.worker =");
const origin = "https://owui.invalid";
async function submit(cookie, expected, source = origin) {
  const writes = [];
  let browserCookie = cookie;
  const sandbox = { URL, Response, fetch: async (url, init) => {
    const principal = init.headers.cookie;
    if (url.pathname === "/api/v1/auths/") {
      browserCookie = "B";
      return Response.json({ id: principal });
    }
    assert.equal(url.pathname, "/api/v1/users/user/settings/update");
    writes.push({ principal, body: JSON.parse(init.body) });
    return Response.json({});
  }};
  vm.runInNewContext(src, sandbox);
  const result = await sandbox.worker.fetch(new Request(origin + "/oc-push-state", {
    method: "POST", headers: { cookie: browserCookie, origin: source, "x-oc-account": expected },
    body: JSON.stringify({ "web_push:test": { subscriptions: "[]" }, ui: { language: "x" } }),
  }), { FUNCTION_ID: "test" });
  return { status: result.status, writes, browserCookie };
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

test("a foreign origin cannot submit a cookie mutation", async () => {
  const r = await submit("A", "A", "https://other.invalid");
  assert.equal(r.status, 403);
  assert.deepEqual(r.writes, []);
});
