// This script's fetch and another script's (ELI-713): the first part of oc-push.js, run on a page of its own.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(new URL("oc-push.js", import.meta.url), "utf8");
const GATE = SRC.slice(SRC.indexOf("(() => {\n  const PROBE"), SRC.indexOf("(() => {\n  const VAPID"));
const settle = () => new Promise(setImmediate);

// A page whose browser fetch logs, with this script's wrapper put in as oc-push.js does (over the one it finds).
function page() {
  const log = [];
  const sandbox = { Set, Promise, Object, Response, String, fetch: async (u) => { log.push("net " + (u.url || u)); return new Response("ok"); } };
  sandbox.window = sandbox;
  const browsers = sandbox.fetch;
  vm.runInNewContext(GATE, sandbox);
  sandbox.ocFetchLayer((inner) => function (u, init) { log.push("ours " + (u.url || u)); return inner.call(this, u, init); });
  log.length = 0;
  return { sandbox, log, browsers, asked: async (u) => { log.length = 0; await sandbox.fetch(u); return [...log]; } };
}
const wrap = (log, name, inner) => async (u, init) => { log.push(name + " " + u); return inner(u, init); };

test("an app's fetch built on this script's: left as it is", async () => {
  const p = page();
  const app = wrap(p.log, "app", p.sandbox.fetch.bind(p.sandbox));
  p.sandbox.fetch = app;
  assert.equal(p.sandbox.fetch, app);
  await settle();
  assert.equal(p.sandbox.fetch, app);
  assert.deepEqual(await p.asked("/x"), ["app /x", "ours /x", "net /x"]);
});

test("an app's fetch built on the browser's: this script's goes back on top, and each is asked once", async () => {
  const p = page();
  p.sandbox.fetch = wrap(p.log, "app", p.browsers);
  await settle();
  assert.deepEqual(await p.asked("/x"), ["ours /x", "app /x", "net /x"]);
  p.sandbox.fetch = wrap(p.log, "second", p.browsers);   // and again: the newest one counts, as on any page
  await settle();
  assert.deepEqual(await p.asked("/x"), ["ours /x", "second /x", "net /x"]);
});

test("built on this script's, but waits for something first: found out, no loop", async () => {
  const p = page();
  const inner = p.sandbox.fetch.bind(p.sandbox);
  const slow = async (u, init) => { await settle(); return inner(u, init); };
  p.sandbox.fetch = slow;
  await settle(); await settle();
  assert.equal(p.sandbox.fetch, slow);
  assert.deepEqual(await p.asked("/x"), ["ours /x", "net /x"]);
});

// What another script's fetch may do with an address it does not expect, each built on this script's or on the browser's.
const OTHERS = {
  "looks at the signal first": (inner) => async (u, init) => { if (init?.signal?.aborted) throw init.signal.reason; return inner(u, init); },
  "makes a Request of it": (inner) => async (u, init) => inner(new Request(new URL(u.url || u, "https://chat.example/"), init)),
  "refuses other schemes": (inner) => async (u, init) => { if (/^(?!https?:)\w+:/.test(u)) throw new TypeError("scheme"); return inner(u, init); },
  "gives other schemes to the browser's": (inner, browsers) => async (u, init) => (/^(?!https?:)\w+:/.test(u) ? browsers(u, init) : inner(u, init)),
};
for (const [what, make] of Object.entries(OTHERS)) {
  for (const late of [false, true]) {
    const waits = (f) => (late ? async (u, init) => { await settle(); return f(u, init); } : f);
    test(`one that ${what}${late ? ", after a wait" : ""}: ours is asked, the network once, no loop`, async () => {
      for (const base of ["ours", "browsers"]) {
        const p = page();
        p.sandbox.fetch = waits(make(base === "ours" ? p.sandbox.fetch.bind(p.sandbox) : p.browsers, p.browsers));
        for (let i = 0; i < 4; i++) await settle();
        const log = await p.asked("/x");
        assert.ok(log.some((l) => l.startsWith("ours ")), base + ": " + log);
        assert.equal(log.filter((l) => l.startsWith("net ")).length, 1, base + ": " + log);
        assert.ok(log.length <= 3, base + ": " + log);   // at worst through ours twice
      }
    });
  }
}

test("two put in at once, and the browser's own put back: this script's stays", async () => {
  const p = page();
  const first = wrap(p.log, "first", p.browsers);
  p.sandbox.fetch = first;
  p.sandbox.fetch = wrap(p.log, "over", first);
  await settle(); await settle();
  assert.deepEqual(await p.asked("/x"), ["ours /x", "over /x", "first /x", "net /x"]);
  p.sandbox.fetch = p.browsers;
  await settle();
  assert.deepEqual(await p.asked("/x"), ["ours /x", "net /x"]);
});

test("one that throws, or never answers: the page keeps what it was given, and nothing hangs", async () => {
  const p = page();
  p.sandbox.fetch = () => { throw new Error("no"); };
  await settle();
  await assert.rejects(async () => p.sandbox.fetch("/x"), /no/);
  const silent = () => new Promise(() => {});
  p.sandbox.fetch = silent;
  await settle();
  assert.equal(p.sandbox.fetch, silent);
});
