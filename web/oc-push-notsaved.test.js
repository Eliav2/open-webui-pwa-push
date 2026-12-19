// node --test web/oc-push-notsaved.test.js: a chat opened offline that the worker has no copy of. Open WebUI takes
// its "chat not found" path (goto("/"), a pushState); the page script puts the chat's address back and parks the
// chat there (a pill says why it is empty). Open WebUI 0.13.5 then writes "/" back once more: its tabs view
// reflects the main chat's address (still "/" for SvelteKit) with replaceState (Tabs.svelte). The chat must stay
// parked on its address. A navigation of the person's own (a pushState) still leaves it.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(process.env.OC_PUSH || new URL("oc-push.js", import.meta.url), "utf8");
const CHAT = "12345678", OTHER = "87654321";
const NOT_SAVED_HEADER = "x-oc-not-saved";   // oc-sw.js
const PILL = "oc-not-saved";   // oc-push.js NOT_SAVED_PILL
const ORIGIN = "https://chat.example";

function page(why = "1") {
  const local = new Map([["token", "user-token"]]), session = new Map(), pills = new Map();
  const location = {
    pathname: "/c/" + CHAT, search: "", hash: "", origin: ORIGIN,
    get href() { return this.origin + this.pathname + this.search + this.hash; },
    reload() {}, replace() {},
  };
  const reg = {
    pushManager: { getSubscription: async () => null, subscribe: async () => { throw new Error("not in this test"); } },
    update: async () => {}, getNotifications: async () => [],
  };
  const element = () => {
    const e = {
      style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; },
      prepend() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      remove() { pills.delete(e.id); },
    };
    return e;
  };
  // Offline: the worker answers the chat's read with its "not saved here" error.
  const fetch = async (url) => (String(url).endsWith("/api/v1/chats/" + CHAT)
    ? new Response("{}", { status: 503, headers: { [NOT_SAVED_HEADER]: why } })
    : new Response("{}", { status: 200 }));
  const history = {
    state: null,
    pushState(_s, _t, url) { const u = new URL(url, ORIGIN); location.pathname = u.pathname; location.search = u.search; },
    replaceState(_s, _t, url) { const u = new URL(url, ORIGIN); location.pathname = u.pathname; location.search = u.search; },
  };
  const sandbox = {
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: false, maxTouchPoints: 5,
      serviceWorker: {
        register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg,
        addEventListener() {}, startMessages() {}, controller: null,
      },
    },
    PushManager: class {}, Notification: { permission: "default", requestPermission: async () => "default" },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) },
    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
    document: {
      documentElement: {}, visibilityState: "visible", createElement: element,
      body: { appendChild: (c) => { pills.set(c.id, c); return c; }, children: [] },
      addEventListener() {}, getElementById: (id) => pills.get(id) ?? null,
      querySelector: () => null, querySelectorAll: () => [],
    },
    history, location, fetch,
    caches: { has: async () => false, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) },
    indexedDB: undefined,
    MutationObserver: class { observe() {} disconnect() {} },
    WebSocket: class {}, addEventListener() {},
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout,
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC.replaceAll("__VAPID_PUBLIC_KEY__", "test-vapid-public-key").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  return { sandbox, location, history: sandbox.history, pills };
}

// Open WebUI's open of the chat, offline: its read gets the worker's "not saved here", then its "not found" path.
async function openNotSaved(p) {
  await p.sandbox.ocPushReady;
  await p.sandbox.fetch("/api/v1/chats/" + CHAT);
  p.history.pushState(null, "", "/");   // loadChat: goto("/")
  assert.equal(p.location.pathname, "/c/" + CHAT, "the chat's address is put back");
  assert.ok(p.pills.has(PILL), "the pill says why the chat is empty");
}

test("Open WebUI 0.13.5's tabs view writes '/' back: the chat stays parked on its address", async () => {
  const p = page();
  await openNotSaved(p);
  p.history.replaceState(null, "", ORIGIN + "/");   // Tabs.svelte: the main chat's address, as SvelteKit has it
  assert.equal(p.location.pathname, "/c/" + CHAT);
  assert.ok(p.pills.has(PILL));
});

test("a parked chat is left by the person's own navigation", async () => {
  const p = page();
  await openNotSaved(p);
  p.history.pushState(null, "", "/c/" + OTHER);
  assert.equal(p.location.pathname, "/c/" + OTHER);
  assert.ok(!p.pills.has(PILL));
  p.history.pushState(null, "", "/");   // a new chat: home, not put back
  assert.equal(p.location.pathname, "/");
});

// ELI-651: a cookie session offline: the worker cannot verify whose chat it kept, and refuses it (x-oc-not-saved: verify).
test("a chat the worker could not verify offline (a cookie session): the pill says in plain words it needs a connection", async () => {
  const p = page("verify");
  await openNotSaved(p);
  const text = p.pills.get(PILL).textContent;
  assert.match(text, /needs a connection/);
  assert.doesNotMatch(text, /503|saved on this device/);
});
test("a chat not kept on this device at all: the pill says so, as before", async () => {
  const p = page();
  await openNotSaved(p);
  assert.match(p.pills.get(PILL).textContent, /isn't saved on this device/);
});
