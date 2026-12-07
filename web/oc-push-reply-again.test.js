// node --test web/oc-push-reply-again.test.js: a reply that could not be sent (the service worker opened the
// chat with ?oc-reply=unsent, its text in the drafts cache) is put in the message box, its draft dropped. Open
// WebUI 0.13.5 then writes its own URL back, ?oc-reply included, twice (SvelteKit's replaceState): each is a new
// run that finds no draft. That is the same reply again, not a new one: it must leave the reply's outcome as it
// was (window.ocPushReply, read by tests and tools), not say "nothing was put".
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(process.env.OC_PUSH || new URL("oc-push.js", import.meta.url), "utf8");
const CHAT = "12345678";
const TEXT = "Yes please";
const DRAFTS = "oc-push-drafts", DRAFT_KEY = "/oc-push/draft/" + CHAT;   // oc-sw.js
const REPLY_URL = "/c/" + CHAT + "?oc-reply=unsent";
const OWUI_WRITES_BACK = 2;   // Open WebUI 0.13.5's replaceState calls with its stale URL (measured)

function page({ boxText = "" } = {}) {
  const local = new Map([["token", "user-token"]]), session = new Map();
  const drafts = new Map([[DRAFT_KEY, JSON.stringify({ text: TEXT, at: 1, id: "reply-1" })]]);
  const location = {
    pathname: "/c/" + CHAT, search: "?oc-reply=unsent", hash: "", origin: "https://chat.example",
    get href() { return this.origin + this.pathname + this.search + this.hash; },
    reload() {}, replace() {},
  };
  const reg = {
    pushManager: { getSubscription: async () => null, subscribe: async () => { throw new Error("not in this test"); } },
    update: async () => {}, getNotifications: async () => [],
  };
  const element = () => ({
    style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; },
    prepend() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  });
  // Open WebUI's message box, drawn.
  const box = { innerText: boxText, focused: 0, focus() { this.focused++; }, closest: () => null };
  let selected = null;   // what the selection holds: the box's whole text once selectAllChildren(box)
  const sandbox = {
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: true, maxTouchPoints: 5,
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
      documentElement: {}, body: { appendChild: (c) => c, children: [] }, visibilityState: "visible", createElement: element,
      addEventListener() {}, getElementById: (id) => (id === "chat-input" ? box : null),
      querySelector: (sel) => (sel === "#chat-input" ? box : null),
      querySelectorAll: () => [],
      // insertText replaces the selection, else goes in at the caret (the start of the box, as Chrome leaves it on focus()).
      execCommand: (cmd, _ui, text) => {
        box.innerText = selected === box ? text : text + box.innerText;
        selected = null;
        return true;
      },
    },
    history: {
      state: null, pushState() {},
      replaceState(_s, _t, url) { const u = new URL(url, location.origin); location.pathname = u.pathname; location.search = u.search; },
    },
    getSelection: () => ({ selectAllChildren: (e) => { selected = e; } }),
    location, fetch: async () => new Response("{}", { status: 200 }),
    caches: {
      has: async () => false,
      open: async (name) => ({
        match: async (k) => (name === DRAFTS && drafts.has(k) ? new Response(drafts.get(k)) : undefined),
        put: async () => {}, delete: async (k) => name === DRAFTS && drafts.delete(k),
      }),
    },
    MutationObserver: class { observe() {} disconnect() {} },
    WebSocket: class {}, addEventListener() {},
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout,
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC.replaceAll("__VAPID_PUBLIC_KEY__", "test-vapid-public-key").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  return { sandbox, location, box, drafts };
}

const ticks = async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const SETTLE_TICKS = 200;
const until = async (check) => {
  for (let i = 0; i < 1000 && !check(); i++) await ticks(1);
  assert.ok(check(), "never happened");
};

test("Open WebUI writes the ?oc-reply back after the reply is in the box: the outcome stays, the box once", async () => {
  const p = page();
  await p.sandbox.ocPushReady;
  await until(() => p.sandbox.ocPushReply?.put === true);
  assert.equal(p.box.innerText, TEXT);
  assert.equal(p.drafts.size, 0, "the draft is dropped once it is in the box");
  for (let i = 0; i < OWUI_WRITES_BACK; i++) {
    p.sandbox.history.replaceState(null, "", REPLY_URL);
    await until(() => p.location.search === "");   // the page script took it off again
    await ticks(SETTLE_TICKS);
  }
  assert.deepEqual({ ...p.sandbox.ocPushReply }, { mode: "unsent", text: TEXT, put: true });
  assert.equal(p.box.innerText, TEXT);
  assert.equal(p.box.focused, 1, "the box is focused for the reply, not again for each write-back");
});

// Open WebUI 0.13.5 restores the chat's own draft (sessionStorage) into the box before the page script puts the reply
// there (0.13.2 did it after): the reply went in at the caret, before that draft, as one line with it.
test("the chat's own draft is in the box first (Open WebUI 0.13.5): the box holds the reply, once", async () => {
  const p = page({ boxText: "an older draft" });
  await p.sandbox.ocPushReady;
  await until(() => p.sandbox.ocPushReply?.put === true);
  assert.equal(p.box.innerText, TEXT);
});
