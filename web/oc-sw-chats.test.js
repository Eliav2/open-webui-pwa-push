// node --test web/oc-sw-chats.test.js: kept chats (oc-sw.js), run in a sandbox
// with a fake Cache Storage and a network each test answers by hand. The worker is
// served as the proxy serves it, with its switches set (OFFLINE, CHAT_CACHE).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const SW = process.env.OC_SW || new URL("oc-sw.js", import.meta.url);
const ORIGIN = "https://chat.example";
const CHAT = "11111111-2222-4333-8444-555555555555";
const OTHER = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const chatUrl = (id) => ORIGIN + "/api/v1/chats/" + id;
const TOKEN_A = "Bearer token-of-a", TOKEN_B = "Bearer token-of-b";
const KEPT = "x-oc-kept";
const MIB = 1024 * 1024;
const OK = 200, NOT_FOUND = 404, BAD_GATEWAY = 502;
const FAST_CLOCK_DIVISOR = 500;

// An answer of this site, as a browser gives it (node's own is "default", never kept).
class SiteResponse extends Response {
  get type() { return "basic"; }
  clone() { return Object.setPrototypeOf(super.clone(), SiteResponse.prototype); }
}

// The worker reached a fake (a cache lookup, a network request): what the tests wait
// on, never a count of event-loop turns (the token's hash runs off the main thread,
// a slow machine takes longer than any fixed number of turns).
let waiters = [];
function reached() { const w = waiters; waiters = []; for (const ok of w) ok(); }
const nextReach = () => new Promise((ok) => waiters.push(ok));

// Cache Storage as Chrome keeps it: a copy per match, keys in the order they were
// (last) put.
function cacheStorage() {
  const stores = new Map();
  const matched = new Map();   // url -> how many times a cache was asked for it
  const full = { on: false };  // storage full: every put fails
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    const url = (k) => new URL(typeof k === "string" ? k : k.url, ORIGIN).href;
    return {
      async match(k) {
        matched.set(url(k), (matched.get(url(k)) || 0) + 1);
        reached();
        const e = m.get(url(k));
        return e && new SiteResponse(e.body, { status: e.status, headers: e.headers });
      },
      async put(k, res) {
        if (full.on) throw new Error("QuotaExceededError");
        const body = await res.blob();
        m.delete(url(k));
        m.set(url(k), { body, status: res.status, headers: [...res.headers] });
      },
      async delete(k) { return m.delete(url(k)); },
      async keys() { return [...m.keys()].map((u) => ({ url: u })); },
    };
  };
  return {
    stores,
    matches: (u) => matched.get(u) || 0,
    full,
    open,
    has: async (name) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

// A network whose answers the test gives: each request waits until answered.
function network() {
  const asked = [];
  const fetch = (input, init) => new Promise((resolve, reject) => {
    const url = new URL(typeof input === "string" ? input : input.url, ORIGIN).href;
    asked.push({ url, init, resolve, reject });
    reached();
  });
  const waiting = (url) => asked.filter((a) => a.url === url && !a.done);
  return {
    asked,
    fetch,
    count: (url) => asked.filter((a) => a.url === url).length,
    // Answers every request for `url` that is waiting.
    answer(url, body, status = OK) {
      for (const a of waiting(url)) {
        a.done = true;
        a.answer = new SiteResponse(body, { status, headers: { "content-type": "application/json" } });
        a.resolve(a.answer);
      }
    },
    fail(url) {
      for (const a of waiting(url)) { a.done = true; a.reject(new TypeError("Failed to fetch")); }
    },
  };
}

function worker({ chats = "1", offline = "1", fastClock = false, storage = cacheStorage() } = {}) {
  const listeners = {};
  const caches = storage;
  const authn = { user: "A", offline: false };
  const net = network();
  const pending = new Set();
  const told = [];   // what the worker posted to the page
  const page = { postMessage: (m) => told.push(m) };
  const self = {
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", maxTouchPoints: 0 },
    location: { origin: ORIGIN },
    registration: { getNotifications: async () => [], showNotification: async () => {} },
    clients: { matchAll: async () => [page], claim: async () => {}, get: async () => null },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const source = fs.readFileSync(SW, "utf8").replaceAll("__OC_OFFLINE__", offline).replaceAll("__OC_CHAT_CACHE__", chats);
  vm.runInNewContext(source, {
    self, URL, console, clearTimeout, caches,
    // fastClock: the worker's waits (a slow network is given LIE_FI_MS, seconds) last a few ms.
    setTimeout: fastClock ? (f, ms) => setTimeout(f, Math.ceil(ms / FAST_CLOCK_DIVISOR)) : setTimeout, fetch: (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
      if (/^\/api\/v1\/auths\/(signin|signout|signup)$/.test(url.pathname) && !authn.hold)
        return Promise.resolve(new SiteResponse("{}"));
      if (url.pathname !== "/api/v1/auths/") return net.fetch(input, init);
      authn.checks = (authn.checks || 0) + 1;
      if (authn.delay) return authn.delay();
      if (authn.offline) return Promise.reject(new TypeError("offline"));
      const token = new Headers(init?.headers || input.headers).get("authorization");
      const id = token === TOKEN_B ? "B" : authn.user;
      return Promise.resolve(new SiteResponse(JSON.stringify({id}), { status: id ? 200 : 401 }));
    },
    Response: SiteResponse, Request, Headers, Blob, TextEncoder, crypto, JSON, Promise, Map, Set, Math, Date, Object,
  });
  // A request of the page `client`; resolves to the worker's answer (null: not answered by it).
  // `open`: Open WebUI's first read after the page went to the chat (oc-push.js marks it).
  // `decided`: the worker has looked for its kept copy (a kept chat's read does that
  // once) or asked the network, and done what follows up to its next wait: answered, asked the network, or
  // joined a request on its way. Answer the network after it, not before.
  function read(url, { auth = TOKEN_A, method = "GET", own = false, open = false, client = "page", signal } = {}) {
    let answer = null;
    const before = caches.matches(url), asked = net.count(url);
    const headers = { ...(auth ? { authorization: auth } : {}), ...(own ? { "x-oc-own": own === true ? "1" : own } : {}),
      ...(open ? { "x-oc-open": open === true ? "1" : open } : {}) };
    const request = new Request(url, { method, headers, signal });
    listeners.fetch({
      request, clientId: client,
      respondWith: (p) => { answer = p; },
      waitUntil: (p) => { pending.add(p); p.finally(() => pending.delete(p)); },
    });
    // (With kept chats off a read asks the network before it looks in a cache.)
    if (answer) answer.decided = turnsUntil(() => caches.matches(url) > before || net.count(url) > asked);
    return answer;
  }
  // Every piece of work the worker started is done (its cache writes included).
  async function settled() {
    while (pending.size) await Promise.allSettled([...pending]);
  }
  return { read, net, caches, settled, told, authn,
    activate: () => listeners.activate({waitUntil: p => pending.add(p.finally(() => pending.clear()))}) };
}

const chat = (id, text, size = 0) => JSON.stringify({ id, chat: { history: { text, pad: "x".repeat(size) } } });
const text = async (res) => JSON.parse(await (await res).text()).chat.history.text;
// The network gets the request, or the test waits for nothing: a microtask turn
// for the worker's own awaits (opening the cache, the token's hash).
const asked = async (w, url, n) => {
  while (w.net.count(url) < n) await nextReach();
  await turn();
};

// A turn of the event loop: every microtask the worker queued has run.
const turn = () => new Promise((r) => setImmediate(r));

// Until `ready()` (checked each time the worker reaches a fake), and one turn more (its code after that point has run).
async function turnsUntil(ready) {
  while (!ready()) await nextReach();
  await turn();
}

// Does `act` to the network (answer or fail what is waiting) until `answer` is in.
async function until(answer, act) {
  let done = false;
  answer.finally(() => { done = true; });
  while (!done) {
    act();
    await Promise.race([answer.catch(() => {}), nextReach()]);
  }
  return answer;
}

// The first open of a chat: the network; kept for the next.
async function opened(w, id, body, opts) {
  const res = w.read(chatUrl(id), opts);
  await res.decided;
  w.net.answer(chatUrl(id), body);
  const r = await res;
  await w.settled();
  return r;
}

test("the page script's own read (for the chat's folder) may take the kept copy; Open WebUI's read is still the network's", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const own = await w.read(chatUrl(CHAT), { own: true });
  assert.equal(await text(own), "old");
  assert.equal(w.net.count(chatUrl(CHAT)), 1, "no download for it");
  const load = w.read(chatUrl(CHAT), { open: true });
  await load.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
  const res = await load;
  assert.equal(res.headers.get(KEPT), null);
  assert.equal(await text(res), "new");
});

test("a read that is not an open (Open WebUI reloading the chat) never gets the kept copy: the network's", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const reload = w.read(chatUrl(CHAT));
  await reload.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
  const res = await reload;
  assert.equal(res.headers.get(KEPT), null);
  assert.equal(await text(res), "new");
});

test("an open while the page script's own read is fetching the chat: that fetch, one download", async () => {
  const w = worker();
  const own = w.read(chatUrl(CHAT), { own: true });
  await asked(w, chatUrl(CHAT), 1);
  const open = w.read(chatUrl(CHAT), { open: true });
  await open.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "first"));
  assert.equal(await text(own), "first");
  const res = await open;
  assert.equal(res.headers.get(KEPT), null);
  assert.equal(await text(res), "first");
  assert.equal(w.net.count(chatUrl(CHAT)), 1);
});

test("no network for the open and the refresh: the kept copy, never an error (Open WebUI would leave the chat)", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  for (const open of [true, false]) {
    // Every attempt fails (the worker asks a failed read once more at once).
    const res = await until(w.read(chatUrl(CHAT), { open }), () => w.net.fail(chatUrl(CHAT)));
    assert.equal(res.status, OK);
    assert.equal(res.headers.get(KEPT), "1");
    assert.equal(await text(res), "old");
  }
});

test("the server down (502): the kept copy; back up, the page's next read gets the network's", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const refresh = until(w.read(chatUrl(CHAT), { open: true }), () => w.net.answer(chatUrl(CHAT), "bad gateway", BAD_GATEWAY));
  assert.equal(await text(refresh), "old");
  await w.settled();
  // A reconnect: Open WebUI refreshes again.
  const later = until(w.read(chatUrl(CHAT)), () => w.net.answer(chatUrl(CHAT), chat(CHAT, "new")));
  assert.equal(await text(later), "new");
});

test("a chat deleted or no longer the user's (404): the answer as it is, and the kept copy goes", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const open = w.read(chatUrl(CHAT), { open: true });
  await open.decided;
  w.net.answer(chatUrl(CHAT), JSON.stringify({ detail: "not found" }), NOT_FOUND);
  assert.equal((await open).status, NOT_FOUND);
  await w.settled();
  const offline = await until(w.read(chatUrl(CHAT), { open: true }), () => w.net.fail(chatUrl(CHAT)));
  assert.equal(offline.headers.get("x-oc-not-saved"), "1", "not opened from a kept copy");
});

test("a chat bigger than the per-chat limit is not kept", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "big", 33 * MIB));
  const next = w.read(chatUrl(CHAT), { open: true });
  await next.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "big again"));
  const res = await next;
  assert.equal(res.headers.get(KEPT), null);
  assert.equal(await text(res), "big again");
});

test("over the total limit, the chat opened longest ago goes first", async () => {
  const w = worker();
  const ids = Array.from({ length: 5 }, (_, i) => `${i}0000000-0000-4000-8000-000000000000`);
  for (const id of ids) await opened(w, id, chat(id, "c" + id, 30 * MIB));   // 150 MiB, over 128
  // The first one opened is gone; the others are kept.
  const store = [...w.caches.stores.values()].find((m) => m.size > 1);
  const kept = ids.filter((id) => store.has(chatUrl(id)));
  assert.deepEqual(kept, ids.slice(1));
  // Opening one again makes it the most recent: the next one in goes past it.
  await opened(w, ids[1], chat(ids[1], "c" + ids[1], 30 * MIB), { open: true });
  const extra = "f0000000-0000-4000-8000-000000000000";
  await opened(w, extra, chat(extra, "extra", 30 * MIB));
  assert.ok(store.has(chatUrl(ids[1])), "opened again: kept");
  assert.ok(!store.has(chatUrl(ids[2])), "the least recently opened went");
});

test("another user on the same browser: never the first user's kept chat", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "a's chat"));
  const asB = w.read(chatUrl(CHAT), { auth: TOKEN_B, open: true });
  await asB.decided;
  w.net.answer(chatUrl(CHAT), JSON.stringify({ detail: "not found" }), NOT_FOUND);
  const res = await asB;
  assert.equal(res.status, NOT_FOUND);
  assert.equal(res.headers.get(KEPT), null);
  await w.settled();
  for (const [, m] of w.caches.stores) assert.ok(!m.has(chatUrl(CHAT)), "A's kept chat went with A's cache");
});

test("a sign-out drops every kept chat of the user", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "mine"));
  await opened(w, OTHER, chat(OTHER, "mine too"));
  assert.ok((await w.caches.keys()).some((k) => k.startsWith("oc-api-")));
  w.read(ORIGIN + "/api/v1/auths/signout", { method: "POST" });
  await w.settled();
  assert.ok(!(await w.caches.keys()).some((k) => k.startsWith("oc-api-")));
});

test("the switch off (CHAT_CACHE unset): a chat opened before waits for the network, as before", async () => {
  const w = worker({ chats: "0" });
  await opened(w, CHAT, chat(CHAT, "old"));
  const next = w.read(chatUrl(CHAT), { open: true });
  await asked(w, chatUrl(CHAT), 2);
  w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
  const res = await next;
  assert.equal(res.headers.get(KEPT), null);
  assert.equal(await text(res), "new");
});

test("storage full: the read still gets the network's answer, and the old copy is not taken for it", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  w.caches.full.on = true;
  const refresh = w.read(chatUrl(CHAT), { open: true });
  await refresh.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
  assert.equal(await text(refresh), "new");
  await w.settled();
  const offline = await until(w.read(chatUrl(CHAT), { open: true }), () => w.net.fail(chatUrl(CHAT)));
  assert.equal(await text(offline), "old", "the copy kept before is what there is: the new one was never taken for it");
});

test("a sign-out while a read is on its way: nothing of it is kept", async () => {
  const w = worker();
  const res = w.read(chatUrl(CHAT), { open: true });
  w.read(ORIGIN + "/api/v1/auths/signout", { method: "POST" });   // before the read found its user's cache
  await until(res, () => w.net.answer(chatUrl(CHAT), chat(CHAT, "mine")));
  await w.settled();
  assert.ok(!(await w.caches.keys()).some((k) => k.startsWith("oc-api-")), await w.caches.keys());
});

test("chats an older worker kept (offline open, unmarked) are not opened from, and go with the first kept chat", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "kept"));
  const store = [...w.caches.stores.entries()].find(([n]) => n.startsWith("oc-api-"))[1];
  store.set(chatUrl(OTHER), { body: new Blob([chat(OTHER, "legacy")]), status: OK, headers: [] });
  const open = w.read(chatUrl(OTHER), { open: true });
  await open.decided;
  assert.equal(w.net.count(chatUrl(OTHER)), 1, "the network, not the unmarked copy");
  w.net.answer(chatUrl(OTHER), chat(OTHER, "fresh"));
  assert.equal(await text(open), "fresh");
  await w.settled();
  const index = JSON.parse(await (await (await w.caches.open([...w.caches.stores.keys()].find((n) => n.startsWith("oc-api-")))).match(ORIGIN + "/_oc/chats")).text());
  assert.deepEqual(Object.keys(index).sort(), [chatUrl(CHAT), chatUrl(OTHER)].sort());
});

test("the page script's folder read before a mute (OWN fresh): the network's copy, not the kept one", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "in folder A"));
  const own = w.read(chatUrl(CHAT), { own: "fresh" });
  await own.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "moved to folder B"));
  assert.equal(await text(own), "moved to folder B");
});

test("the page script's fresh folder read, then Open WebUI's next read: the network again, not that copy", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const own = w.read(chatUrl(CHAT), { own: "fresh" });
  await own.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "at the folder read"));
  await own;
  await w.settled();
  const asked = w.net.count(chatUrl(CHAT));
  const refresh = w.read(chatUrl(CHAT));   // a reconnect's refresh, a reply since
  await refresh.decided;
  assert.equal(w.net.count(chatUrl(CHAT)), asked + 1, "it asked the network");
  w.net.answer(chatUrl(CHAT), chat(CHAT, "with the reply since"));
  assert.equal(await text(await refresh), "with the reply since");
});

test("an open of a kept chat while its network copy is on its way: that download, not a second one, and never the kept copy", async () => {
  const w = worker();
  await opened(w, CHAT, chat(CHAT, "old"));
  const first = w.read(chatUrl(CHAT), { open: true });
  await first.decided;
  const again = w.read(chatUrl(CHAT), { open: true });   // the chat left and opened again
  await again.decided;
  w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
  assert.equal(await text(first), "new");
  assert.equal(await text(again), "new");
  assert.equal(w.net.count(chatUrl(CHAT)), 2, "one download for both");
});


// A chat as Open WebUI sends it, its last message `last` (done or still running).
const ending = (id, text, last) => JSON.stringify({ id, chat: { history: { text, currentId: "m2", messages: {
  m1: { id: "m1", role: "user", content: "q" }, m2: { id: "m2", role: last.role, done: last.done, content: text } } } } });
const tasksUrl = (id) => ORIGIN + "/api/tasks/chat/" + id;
// An open with no network: the kept copy.
const offlineOpen = (w) => until(w.read(chatUrl(CHAT), { open: true }), () => w.net.fail(chatUrl(CHAT)));

test("a kept chat opened with no network that ends with a finished reply: its running tasks are none at once (Open WebUI draws it without the network)", async () => {
  const w = worker();
  await opened(w, CHAT, ending(CHAT, "old", { role: "assistant", done: true }));
  await offlineOpen(w);
  const tasks = await w.read(tasksUrl(CHAT));
  assert.deepEqual(JSON.parse(await tasks.text()), { task_ids: [] });
  assert.equal(w.net.count(tasksUrl(CHAT)), 0, "not asked");
  await until(w.read(chatUrl(CHAT)), () => w.net.answer(chatUrl(CHAT), ending(CHAT, "new", { role: "assistant", done: true })));
  await w.settled();
  const again = w.read(tasksUrl(CHAT));   // once the network's copy came: the network's
  await again.decided;
  assert.equal(w.net.count(tasksUrl(CHAT)), 1);
  w.net.answer(tasksUrl(CHAT), '{"task_ids":["t1"]}');
  assert.deepEqual(JSON.parse(await (await again).text()), { task_ids: ["t1"] });
});

test("two reads of the tasks before the chat's network copy came (the socket's on connect, then Open WebUI's open): none to both, the network not asked", async () => {
  // Open WebUI reads a chat's tasks when its socket connects, and again in loadChat, in
  // either order. Only the first getting the kept answer left loadChat waiting on a
  // slow network, the chat never drawn (e2e: reload with the network slow, 7/20 runs).
  const w = worker();
  await opened(w, CHAT, ending(CHAT, "old", { role: "assistant", done: true }));
  await offlineOpen(w);
  for (const who of ["the socket's", "loadChat's"]) {
    const tasks = w.read(tasksUrl(CHAT));
    // Answered, or sent to the network (where it would wait: the network is slow). An
    // answer from the worker alone reaches no fake, so the answer itself is raced.
    await Promise.race([tasks, turnsUntil(() => w.net.count(tasksUrl(CHAT)) > 0)]);
    assert.equal(w.net.count(tasksUrl(CHAT)), 0, `${who}: the network not asked`);
    assert.deepEqual(JSON.parse(await (await tasks).text()), { task_ids: [] }, who);
  }
  // The network answered for the chat: a later read (a reconnect's) is the network's.
  await until(w.read(chatUrl(CHAT)), () => w.net.answer(chatUrl(CHAT), ending(CHAT, "new", { role: "assistant", done: true })));
  await w.settled();
  const later = w.read(tasksUrl(CHAT));
  await later.decided;
  assert.equal(w.net.count(tasksUrl(CHAT)), 1);
  w.net.answer(tasksUrl(CHAT), '{"task_ids":["t1"]}');
  assert.deepEqual(JSON.parse(await (await later).text()), { task_ids: ["t1"] });
});

test("a kept chat whose last reply was still running: its tasks are the network's (they decide what Open WebUI shows)", async () => {
  const w = worker();
  await opened(w, CHAT, ending(CHAT, "old", { role: "assistant", done: false }));
  await offlineOpen(w);
  const tasks = w.read(tasksUrl(CHAT));
  await tasks.decided;
  assert.equal(w.net.count(tasksUrl(CHAT)), 1);
  w.net.answer(tasksUrl(CHAT), '{"task_ids":["t1"]}');
  assert.deepEqual(JSON.parse(await (await tasks).text()), { task_ids: ["t1"] });
});

test("a chat opened from the network (nothing kept): its tasks are the network's", async () => {
  const w = worker();
  const open = w.read(chatUrl(CHAT), { open: true });
  await open.decided;
  w.net.answer(chatUrl(CHAT), ending(CHAT, "new", { role: "assistant", done: true }));
  await open;
  const tasks = w.read(tasksUrl(CHAT));
  await tasks.decided;
  assert.equal(w.net.count(tasksUrl(CHAT)), 1);
});

// ELI-564: Open WebUI 0.13.5 awaits the user's machines before it sets the model list, and follows a chat only
// once the models are in. A machines read that hangs on a slow network kept every chat from drawing.
const MACHINES = ORIGIN + "/api/v1/machines/";
const list = (names) => JSON.stringify(names.map((id) => ({ id })));
const ids = async (res) => JSON.parse(await (await res).text()).map((m) => m.id);

test("the machines list: the network's while it comes in time, and kept for the next read", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(MACHINES);
  await first.decided;
  w.net.answer(MACHINES, list(["a"]));
  assert.deepEqual(await ids(first), ["a"]);
  await w.settled();
  const second = w.read(MACHINES);
  await second.decided;
  w.net.answer(MACHINES, list(["a", "b"]));
  assert.deepEqual(await ids(second), ["a", "b"], "a changed list is the network's, not the kept one that would stay stale");
});

test("the machines list on a slow network: the kept copy once the network is slow, not a wait for it", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(MACHINES);
  await first.decided;
  w.net.answer(MACHINES, list(["a"]));
  await first;
  await w.settled();
  const slow = w.read(MACHINES);   // the network never answers
  assert.deepEqual(await ids(slow), ["a"]);
});

test("the machines list with the server down (502) or no network: the kept copy", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(MACHINES);
  await first.decided;
  w.net.answer(MACHINES, list(["a"]));
  await first;
  await w.settled();
  assert.deepEqual(await ids(until(w.read(MACHINES), () => w.net.answer(MACHINES, "bad gateway", BAD_GATEWAY))), ["a"]);
  await w.settled();
  assert.deepEqual(await ids(until(w.read(MACHINES), () => w.net.fail(MACHINES))), ["a"]);
});

test("the machines list nothing is kept of, on a slow network: the network's answer, when it comes", async () => {
  const w = worker({ fastClock: true });
  const read = w.read(MACHINES);
  await read.decided;
  await new Promise((r) => setTimeout(r, 50));   // past the worker's (shortened) wait for the network
  w.net.answer(MACHINES, list(["late"]));
  assert.deepEqual(await ids(read), ["late"]);
});

test("another user on the same browser: never the first user's machines", async () => {
  const w = worker({ fastClock: true });
  const mine = w.read(MACHINES, { auth: TOKEN_A });
  await mine.decided;
  w.net.answer(MACHINES, list(["mine"]));
  await mine;
  await w.settled();
  const theirs = w.read(MACHINES, { auth: TOKEN_B });   // no answer from the network
  await theirs.decided;
  await new Promise((r) => setTimeout(r, 50));
  w.net.answer(MACHINES, list(["theirs"]));
  assert.deepEqual(await ids(theirs), ["theirs"]);
});

// Mute stopped working on Open WebUI 0.13.5 (2026-11-29): the page script reads its state (devices, mutes) from the user's
// settings before every write, and the worker answered that read from the kept copy, refreshed behind. A mute written a
// moment before was not in it, and the write that followed put the old state back over the mute.
const SETTINGS = ORIGIN + "/api/v1/users/user/settings";
const settings = (mutes) => JSON.stringify({ ui: {}, "web_push:openclaw_web_push": { mutes: JSON.stringify(mutes) } });
const mutesOf = async (res) => JSON.parse(JSON.parse(await (await res).text())["web_push:openclaw_web_push"].mutes);

test("the page script's settings read (its mute state): the network's copy while it comes in time, never the kept one", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(SETTINGS, { own: true });
  await first.decided;
  w.net.answer(SETTINGS, settings({}));
  await first;
  await w.settled();
  const read = w.read(SETTINGS, { own: true });   // a mute was written since
  await read.decided;
  w.net.answer(SETTINGS, settings({ chat: 0 }));
  assert.deepEqual(await mutesOf(read), { chat: 0 });
});

test("the page script's settings read before a write (OWN fresh): the network only, never a kept copy", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(SETTINGS, { own: true });
  await first.decided;
  w.net.answer(SETTINGS, settings({}));
  await first;
  await w.settled();
  const before = w.net.count(SETTINGS);
  const read = w.read(SETTINGS, { own: "fresh" });
  await read.decided;
  await new Promise((r) => setTimeout(r, 50));   // past the worker's (shortened) wait for the network: a kept copy would be given now
  w.net.answer(SETTINGS, settings({ chat: 0 }));
  assert.deepEqual(await mutesOf(read), { chat: 0 });
  assert.equal(w.net.count(SETTINGS), before + 1);
});

test("the page script's settings read with the network gone: the kept copy (it only shows the state)", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(SETTINGS, { own: true });
  await first.decided;
  w.net.answer(SETTINGS, settings({ chat: 0 }));
  await first;
  await w.settled();
  assert.deepEqual(await mutesOf(until(w.read(SETTINGS, { own: true }), () => w.net.fail(SETTINGS))), { chat: 0 });
});

test("Open WebUI's own settings read (no OWN mark): the kept copy at once, refreshed behind, as before", async () => {
  const w = worker({ fastClock: true });
  const first = w.read(SETTINGS);
  await first.decided;
  w.net.answer(SETTINGS, settings({}));
  await first;
  await w.settled();
  const read = w.read(SETTINGS);
  assert.deepEqual(await mutesOf(read), {});   // answered before the network is asked to answer
});

// ELI-651: a chat open is network-first while the network answers. The kept copy is for a network that fails (no
// answer, or the server down: 5xx), never a first paint that a reload then replaces, and never after a timer: a long
// chat on a phone takes longer than any fixed wait, and it then showed without its last messages.
const pastTheOldWait = () => new Promise((r) => setTimeout(r, 50));   // longer than LIE_FI_MS on the fast clock
for (const [mode, auth] of [["token", TOKEN_A], ["cookie (no Authorization header, Open WebUI 0.14.3)", null]]) {
  test(`ELI-651 ${mode}: an open of a chat that changed since it was kept gets the network's copy, not the kept one`, async () => {
    const w = worker({ fastClock: true });
    await opened(w, CHAT, chat(CHAT, "old"), { auth });
    const open = w.read(chatUrl(CHAT), { open: true, auth });
    await open.decided;
    w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
    const res = await open;
    assert.equal(res.headers.get(KEPT), null);
    assert.equal(await text(res), "new");
  });
  test(`ELI-651 ${mode}: a slow download (a long chat on a phone) is waited for, never answered from the kept copy`, async () => {
    const w = worker({ fastClock: true });
    await opened(w, CHAT, chat(CHAT, "old"), { auth });
    const open = w.read(chatUrl(CHAT), { open: true, auth });
    await open.decided;
    await pastTheOldWait();
    w.net.answer(chatUrl(CHAT), chat(CHAT, "new"));
    assert.equal(await text(open), "new");
    await pastTheOldWait();
    const refresh = w.read(chatUrl(CHAT), { auth });   // Open WebUI's second read (refreshChat), slow too
    await refresh.decided;
    await pastTheOldWait();
    w.net.answer(chatUrl(CHAT), chat(CHAT, "newer"));
    assert.equal(await text(refresh), "newer");
  });
  test(`ELI-651 ${mode}: offline open still works: no network, the kept copy`, async () => {
    const w = worker({ fastClock: true });
    await opened(w, CHAT, chat(CHAT, "old"), { auth });
    const res = await until(w.read(chatUrl(CHAT), { open: true, auth }), () => w.net.fail(chatUrl(CHAT)));
    assert.equal(res.status, OK);
    assert.equal(await text(res), "old");
  });
  test(`ELI-651 ${mode}: the server down (502) on an open: the kept copy`, async () => {
    const w = worker({ fastClock: true });
    await opened(w, CHAT, chat(CHAT, "old"), { auth });
    const res = await until(w.read(chatUrl(CHAT), { open: true, auth }),
      () => w.net.answer(chatUrl(CHAT), "bad gateway", BAD_GATEWAY));
    assert.equal(await text(res), "old");
  });
}

const logoutPath = ORIGIN + "/api/v1/auths/signout";
const privateRead = (w, auth = null, opts = {}) => w.read(chatUrl(CHAT), {auth, open:true, ...opts});
const fail502 = w => w.net.answer(chatUrl(CHAT), "down", BAD_GATEWAY);
async function seedPrivate(w,auth=null) {
  await opened(w,CHAT,chat(CHAT,"private A"),{auth});
}
const chatReads = (w) => w.net.asked.filter((a) => a.url === chatUrl(CHAT));   // not the chat list's
async function noPrivate(response) {
  assert.doesNotMatch(await response.text(), /private A/);
}

for (const auth of [null,TOKEN_A]) {
  const mode = auth ? "bearer" : "cookie";
  for (const status of [401,403,404]) test(mode+" privacy: denial "+status+" then 502 cannot revive a copy",async()=>{
    const w=worker();
    await seedPrivate(w,auth);
    const denial=await until(privateRead(w,auth),()=>w.net.answer(chatUrl(CHAT),"denied",status));
    assert.equal(denial.status,status);
    await noPrivate(await until(privateRead(w,auth),()=>fail502(w)));
  });
  for (const status of [200,502]) test(mode+" privacy: late "+status+" after logout cannot return or store A",async()=>{
    const w=worker();
    await seedPrivate(w,auth);
    const held=privateRead(w,auth);
    await asked(w,chatUrl(CHAT),2);
    w.read(logoutPath,{method:"POST"});
    w.net.answer(chatUrl(CHAT),status===200?chat(CHAT,"private A late"):"down",status);
    await noPrivate(await held);
    await w.settled();
    for(const store of w.caches.stores.values()) assert.ok(!store.has(chatUrl(CHAT)));
  });
  test(mode+" privacy: abort is neither a retry nor a fallback",async()=>{
    const w=worker();
    await seedPrivate(w,auth);
    const held=privateRead(w,auth);
    await asked(w,chatUrl(CHAT),2);
    const request=chatReads(w).at(-1);
    request.done=true;
    request.reject(new DOMException("cancelled","AbortError"));
    await noPrivate(await until(held,()=>fail502(w)));
    assert.equal(w.net.count(chatUrl(CHAT)),2);
  });
}
test("cookie privacy: a direct A to B switch cannot use A's saved chat",async()=>{
  const w=worker();
  await seedPrivate(w);
  w.authn.user="B";
  await noPrivate(await until(privateRead(w),()=>fail502(w)));
});
test("cookie privacy: verified offline client only, never a new tab or unknown identity",async()=>{
  const w=worker();
  await seedPrivate(w);
  w.authn.offline=true;
  assert.equal(await text(await until(privateRead(w),()=>w.net.fail(chatUrl(CHAT)))),"private A");
  await noPrivate(await until(privateRead(w,null,{client:"unknown"}),()=>fail502(w)));
  const next=worker({storage:w.caches});
  next.authn.offline=true;
  await noPrivate(await until(privateRead(next),()=>fail502(next)));
});
test("cookie privacy: a new account cannot join a held A request across logout",async()=>{
  const w=worker();
  const a=privateRead(w);
  await asked(w,chatUrl(CHAT),1);
  await w.read(logoutPath,{method:"POST"});
  w.authn.user="B";
  const b=privateRead(w);
  await turn(); await turn();
  const first=chatReads(w)[0];
  first.done=true; first.resolve(new SiteResponse(chat(CHAT,"private A")));
  await noPrivate(await until(b,()=>fail502(w)));
  await noPrivate(await a);
  assert.equal(w.net.count(chatUrl(CHAT)),2);
});
test("cookie privacy: activate purges legacy private shell entries without losing the app",async()=>{
  const w=worker(),shell=await w.caches.open("oc-shell-v1");
  for(const key of [chatUrl(CHAT),"/api/v1/auths/","/api/v1/users/user/settings","/"]) await shell.put(key,new SiteResponse("old"));
  w.activate(); await w.settled();
  assert.ok(await shell.match("/"));
  for(const key of [chatUrl(CHAT),"/api/v1/auths/","/api/v1/users/user/settings"]) assert.equal(await shell.match(key),undefined);
});

// ELI-364: the page that asked as A has the server's answer to that request, as it would without a worker (the account is
// asked again after it). No copy of it is kept, and what was kept of A is gone: B, or anybody offline, gets nothing.
test("cookie privacy: account changes during a download without a logout",async()=>{
  const w=worker();
  await seedPrivate(w);
  const held=privateRead(w);
  await asked(w,chatUrl(CHAT),2);
  w.authn.user="B";
  w.net.answer(chatUrl(CHAT),chat(CHAT,"private A late"));
  assert.equal(await text(held),"private A late");
  await w.settled();
  for(const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)));
  await noPrivate(await until(privateRead(w),()=>fail502(w)));
  w.authn.offline=true;
  await noPrivate(await until(privateRead(w),()=>fail502(w)));
});
// The failed download is the other case: what would answer it is a kept copy, so the account is asked before it.
test("cookie privacy: the account changes during a download that fails: A's kept copy is not the answer",async()=>{
  const w=worker();
  await seedPrivate(w);
  const held=privateRead(w);
  await asked(w,chatUrl(CHAT),2);
  w.authn.user="B";
  await noPrivate(await until(held,()=>fail502(w)));
  await w.settled();
  for(const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)));
});

test("cookie privacy: sign-in invalidates even before the next successful verification",async()=>{
  const w=worker();
  await seedPrivate(w);
  w.read(ORIGIN+"/api/v1/auths/signin",{auth:null,method:"POST"});
  w.authn.offline=true;
  await noPrivate(await until(privateRead(w),()=>fail502(w)));
});

test("cookie privacy: a denied session check invalidates the prior offline binding",async()=>{
  const w=worker();
  await seedPrivate(w);
  w.authn.user=null;
  const auth=w.read(ORIGIN+"/api/v1/auths/",{auth:null});
  if(auth) await auth;
  w.authn.offline=true;
  await noPrivate(await until(privateRead(w),()=>fail502(w)));
});

test("cookie privacy: abort signal after the fetch started suppresses a late fallback",async()=>{
  const w=worker(),controller=new AbortController();
  await seedPrivate(w);
  const held=privateRead(w,null,{signal:controller.signal});
  await asked(w,chatUrl(CHAT),2);
  controller.abort();
  fail502(w);
  await noPrivate(await held);
});

test("cookie privacy: simultaneous direct switch cannot join or store the old response", async () => {
  const w = worker();
  await seedPrivate(w);
  const a = privateRead(w);
  await asked(w, chatUrl(CHAT), 2);
  w.authn.user = "B";
  const b = privateRead(w);
  await asked(w, chatUrl(CHAT), 3);
  const old = chatReads(w)[1];
  old.done = true;
  old.resolve(new SiteResponse(chat(CHAT, "private A")));
  await noPrivate(await a);
  w.net.answer(chatUrl(CHAT), chat(CHAT, "only B"));
  assert.equal(await text(b), "only B");
  await w.settled();
  assert.equal(await text(await until(privateRead(w), () => fail502(w))), "only B");
});

// A second client signs out while the origin still accepts the original user.
// Without respondWith the browser itself issues the same auth request.
function transition(w, url, auth) {
  w.authn.hold = true;
  return w.read(url, {auth, method:"POST", client:"other-tab"}) || w.net.fetch(url);
}
for (const auth of [null, TOKEN_A]) {
  const mode = auth ? "bearer" : "cookie";
  test(mode+" two-tab logout: no repopulation during logout, no fallback afterwards", async () => {
    const w = worker();
    await seedPrivate(w,auth);
    const checks = w.authn.checks;
    const logout = transition(w,logoutPath,auth);
    await turn();
    const during = await until(privateRead(w,auth),()=>w.net.answer(chatUrl(CHAT),chat(CHAT,"private A late")));
    w.net.answer(logoutPath,"{}");
    assert.equal((await logout).status,OK);
    w.authn.offline = true;
    const after = await until(privateRead(w,auth),()=>w.net.fail(chatUrl(CHAT)));
    await noPrivate(after);
    await noPrivate(during);
    assert.equal(w.net.count(logoutPath),1);
    assert.equal(w.net.count(chatUrl(CHAT)),1);
    assert.equal(w.authn.checks,checks+1);
    await w.settled();
    for (const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)));
  });

  for (const logoutFirst of [true,false]) test(mode+" overlapping changes: logout settles first="+logoutFirst,async()=>{
    const w=worker();
    await seedPrivate(w,auth);
    const signin=ORIGIN+"/api/v1/auths/signin";
    const logout=transition(w,logoutPath,auth);
    const login=transition(w,signin,auth);
    const failed=assert.rejects(login,/Failed to fetch/);
    if (logoutFirst) { w.net.answer(logoutPath,"{}"); await logout; }
    else { w.net.fail(signin); await failed; }
    const during=await until(privateRead(w,auth),()=>w.net.answer(chatUrl(CHAT),chat(CHAT,"private A")));
    if (logoutFirst) { w.net.fail(signin); await failed; }
    else { w.net.answer(logoutPath,"{}"); await logout; }
    await noPrivate(during);
    w.authn.offline=true;
    await noPrivate(await until(privateRead(w,auth),()=>fail502(w)));
    w.authn.offline=false;
    await seedPrivate(w,auth);
    w.authn.offline=true;
    assert.equal(await text(await until(privateRead(w,auth),()=>fail502(w))),"private A");
  });

  test(mode+" late verification cannot rebind after signout settles", async () => {
    const w = worker();
    await seedPrivate(w, auth);
    let release;
    w.authn.delay = () => new Promise(resolve => { release = resolve; reached(); });
    const late = privateRead(w, auth);
    await turnsUntil(() => !!release);
    const logout = transition(w, logoutPath, auth);
    w.net.answer(logoutPath, "{}");
    await logout;
    w.authn.delay = null;
    release(new SiteResponse(JSON.stringify({id:"A"})));
    await noPrivate(await until(late, () => w.net.answer(chatUrl(CHAT), chat(CHAT,"private A"))));
    w.authn.offline = true;
    await noPrivate(await until(privateRead(w, auth), () => fail502(w)));
    assert.equal(w.net.count(chatUrl(CHAT)), 1);
  });

  if (!auth) test(mode+" worker eviction: same still-open tab must reverify before offline use",async()=>{
    const w=worker();
    await seedPrivate(w,auth);
    const next=worker({storage:w.caches});
    next.authn.offline=true;
    const result=await until(privateRead(next,auth),()=>next.net.fail(chatUrl(CHAT)));
    assert.equal(result.status,503);
    await noPrivate(result);
    next.authn.offline=false;
    await seedPrivate(next,auth);
    next.authn.offline=true;
    assert.equal(await text(await until(privateRead(next,auth),()=>fail502(next))),"private A");
  });
}

// ELI-651 (manager, 12-19): offline open must keep working. With a bearer token the token is the credential: the chats kept
// for it are named by its hash, so a reload while offline (a new client) and a worker the browser stopped and started again
// (a phone does that after about 30 s idle) still open them; another token never does, and a sign-out removes them.
test("bearer offline: a reload while offline (a new client) opens the kept chat", async () => {
  const w = worker();
  await seedPrivate(w, TOKEN_A);
  w.authn.offline = true;
  const res = await until(privateRead(w, TOKEN_A, { client: "reloaded-page" }), () => w.net.fail(chatUrl(CHAT)));
  assert.equal(res.status, OK);
  assert.equal(await text(res), "private A");
});
test("bearer offline: after the browser stopped the worker, the same token opens the kept chat", async () => {
  const w = worker();
  await seedPrivate(w, TOKEN_A);
  const next = worker({ storage: w.caches });
  next.authn.offline = true;
  const res = await until(privateRead(next, TOKEN_A, { client: "reloaded-page" }), () => next.net.fail(chatUrl(CHAT)));
  assert.equal(res.status, OK);
  assert.equal(await text(res), "private A");
  // Back online and verified as the same user: still the same kept chats, nothing dropped.
  next.authn.offline = false;
  const online = privateRead(next, TOKEN_A);
  await online.decided;
  next.net.answer(chatUrl(CHAT), chat(CHAT, "private A newer"));
  assert.equal(await text(online), "private A newer");
});
test("bearer offline: another token never opens the first token's kept chat, live or after a restart", async () => {
  const w = worker();
  await seedPrivate(w, TOKEN_A);
  w.authn.offline = true;
  await noPrivate(await until(privateRead(w, TOKEN_B, { client: "other" }), () => w.net.fail(chatUrl(CHAT))));
  const next = worker({ storage: w.caches });
  next.authn.offline = true;
  await noPrivate(await until(privateRead(next, TOKEN_B, { client: "other" }), () => next.net.fail(chatUrl(CHAT))));
});
test("bearer offline: a sign-out removes the kept chats, also for a worker started after it", async () => {
  const w = worker();
  await seedPrivate(w, TOKEN_A);
  w.read(logoutPath, { method: "POST" });
  await w.settled();
  const next = worker({ storage: w.caches });
  next.authn.offline = true;
  await noPrivate(await until(privateRead(next, TOKEN_A, { client: "reloaded-page" }), () => next.net.fail(chatUrl(CHAT))));
});

// ELI-651 (manager, 12-19): cookie sessions stay fail-closed offline. The worker cannot read the session cookie, so with
// the network down a reload (a new client) or a worker the browser stopped and started again gets no kept chat: a refusal
// the page tells apart (x-oc-not-saved: verify) and says in plain words, and never another identity's kept chat.
const NOT_SAVED = "x-oc-not-saved", NEEDS_CONNECTION = "verify";
async function failClosed(res) {
  assert.equal(res.status, 503);
  assert.equal(res.headers.get(NOT_SAVED), NEEDS_CONNECTION, "marked: the chat needs a connection to open");
  await noPrivate(res);
}
test("cookie offline: a reload (a new client) is refused, marked as needing a connection, never the kept chat", async () => {
  const w = worker();
  await seedPrivate(w);
  w.authn.offline = true;
  await failClosed(await until(privateRead(w, null, { client: "reloaded-page" }), () => w.net.fail(chatUrl(CHAT))));
});
test("cookie offline: after the browser stopped the worker, the same tab is refused the same way", async () => {
  const w = worker();
  await seedPrivate(w);
  const next = worker({ storage: w.caches });
  next.authn.offline = true;
  await failClosed(await until(privateRead(next), () => next.net.fail(chatUrl(CHAT))));
});
test("cookie offline: another identity on this browser (a switch the worker did not see) never gets the first one's chat", async () => {
  const w = worker();
  await seedPrivate(w);
  w.authn.user = "B";   // the cookie is now B's
  const next = worker({ storage: w.caches });
  next.authn.offline = true;
  await failClosed(await until(privateRead(next, null, { client: "b-page" }), () => next.net.fail(chatUrl(CHAT))));
  w.authn.offline = true;
  await failClosed(await until(privateRead(w, null, { client: "b-page" }), () => w.net.fail(chatUrl(CHAT))));
});

// W8 @a0a49fc: a denial seen by a worker the browser stopped and started again (no session in it) must still delete the
// token's kept chats, so the same token never opens them offline, in that worker or in one started after it.
test("bearer offline: a denial (401) seen by a restarted worker deletes the token's kept chats", async () => {
  const w = worker();
  await seedPrivate(w, TOKEN_A);
  const next = worker({ storage: w.caches });   // the browser restarted the worker
  next.authn.user = null;                       // the token is now rejected (401)
  await until(privateRead(next, TOKEN_A), () => next.net.answer(chatUrl(CHAT), "denied", 401));
  await next.settled();
  assert.ok(![...w.caches.stores.keys()].some((n) => n.startsWith("oc-api-session-t")), "the token's kept chats are gone");
  next.authn.offline = true;
  await noPrivate(await until(privateRead(next, TOKEN_A, { client: "reloaded-page" }), () => next.net.fail(chatUrl(CHAT))));
  const third = worker({ storage: w.caches });  // started after the denial
  third.authn.offline = true;
  await noPrivate(await until(privateRead(third, TOKEN_A, { client: "reloaded-page" }), () => third.net.fail(chatUrl(CHAT))));
});

// ELI-713: Open WebUI's own account check (GET /api/v1/auths/ with the cookie) decides whether its app opens or its sign-in
// page does. Something else dropping the kept chats while that check is on its way is no change of account: the check is
// asked again and answered, not failed.
const WHO_URL = ORIGIN + "/api/v1/auths/";
const whoChecks = (w) => {
  const held = [];
  w.authn.delay = () => new Promise((resolve) => { held.push(resolve); reached(); });
  return { held, answer(id) { held.shift()(new SiteResponse(JSON.stringify({ id }), { status: id ? OK : 401 })); } };
};
test("ELI-713: a request refused for a bad login while Open WebUI checks its account: the check is answered, not failed", async () => {
  const w = worker();
  await seedPrivate(w, null);
  const check = whoChecks(w);
  const who = w.read(WHO_URL, { auth: null });
  await turnsUntil(() => check.held.length === 1);
  const odd = w.read(chatUrl(CHAT), { auth: "Bearer null" });
  await turnsUntil(() => check.held.length === 2);
  check.held.splice(1, 1)[0](new SiteResponse("{}", { status: 401 }));
  await odd;
  check.answer("A");
  while (check.held.length) check.answer("A");
  const res = await who;
  assert.equal(res.type, "basic", "Response.error() sends Open WebUI to its sign-in page");
  assert.equal((await res.json()).id, "A");
});
test("ELI-713: a bad login that is not the session's own leaves the session's kept chats", async () => {
  const w = worker();
  await seedPrivate(w, null);
  const odd = w.read(chatUrl(CHAT), { auth: "Bearer nobody" });
  w.authn.user = null;
  await odd.catch(() => {});
  w.authn.user = "A";
  w.authn.offline = true;
  assert.equal(await text(await until(privateRead(w, null), () => fail502(w))), "private A");
});
test("ELI-713: the account really changed while the check was on its way: the answer is the new account, never the old", async () => {
  const w = worker();
  await seedPrivate(w, null);
  const check = whoChecks(w);
  const who = w.read(WHO_URL, { auth: null });
  await turnsUntil(() => check.held.length === 1);
  const logout = w.read(ORIGIN + "/api/v1/auths/signout", { auth: null, method: "POST" });
  await logout;
  check.answer("A");   // asked before the sign-out: of no use
  await turnsUntil(() => check.held.length === 1);
  check.answer("B");
  assert.equal((await (await who).json()).id, "B");
});
test("ELI-713: the session's cookie is refused (it ran out): the page gets the server's own 401 and can renew, and no kept chat", async () => {
  const w = worker();
  await seedPrivate(w, null);
  w.authn.user = null;
  const open = privateRead(w, null);
  await asked(w, chatUrl(CHAT), 2);
  w.net.answer(chatUrl(CHAT), "{}", 401);
  const res = await open;
  assert.equal(res.status, 401);
  await noPrivate(res);
});

test("OFFLINE on again: the worker that takes over keeps chats again", async () => {
  const storage = cacheStorage();
  await storage.open("oc-switched-off");
  const w = worker({ storage });
  w.activate();
  await w.settled();
  assert.ok(!storage.stores.has("oc-switched-off"));
  await opened(w, CHAT, chat(CHAT, "kept"));
  assert.ok([...storage.stores.keys()].some((k) => k.startsWith("oc-api-")));
});

// ELI-364: the page gets the network's answer when it is in. The second account check and the storing come after it: they
// decide only whether a copy is KEPT. What the page is given is what the server answered to that page's own request.
const LIST = ORIGIN + "/api/v1/chats/?include_pinned=true&include_folders=true&page=1";
const SAVED_AT = 1700000000, LONG_AFTER_S = 3600;
const heldCheck = (w) => {   // the account checks from here on wait; `release(user)` answers those waiting (the first `from` go on waiting)
  const held = [];
  w.authn.delay = () => new Promise((resolve) => { held.push(resolve); reached(); });
  return { held, release(user, from = 0) {
    w.authn.delay = null;
    for (const resolve of held.splice(from)) resolve(new SiteResponse(JSON.stringify({ id: user }), { status: user ? OK : 401 }));
  } };
};
for (const [mode, auth] of [["token", TOKEN_A], ["cookie", null]]) {
  test(`ELI-364 ${mode}: the page has the chat before the second account check has answered`, async () => {
    const w = worker();
    const open = privateRead(w, auth);
    await asked(w, chatUrl(CHAT), 1);
    const check = heldCheck(w);
    w.net.answer(chatUrl(CHAT), chat(CHAT, "private A"));
    assert.equal(await text(open), "private A");   // the check never answered: before, this waited for it
    await turnsUntil(() => check.held.length > 0);
    for (const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)), "nothing kept before the check");
    check.release("A");
    await w.settled();
    assert.ok([...w.caches.stores.values()].some((m) => m.has(chatUrl(CHAT))), "kept once checked");
  });
  for (const user of ["B", null]) test(`ELI-364 ${mode}: the second check says ${user ? "another user" : "signed out"}: nothing is kept, what was kept goes`, async () => {
    const w = worker();
    await seedPrivate(w, auth);
    const open = privateRead(w, auth);
    await asked(w, chatUrl(CHAT), 2);
    const check = heldCheck(w);
    w.net.answer(chatUrl(CHAT), chat(CHAT, "private A late"));
    await open;
    await turnsUntil(() => check.held.length > 0);
    check.release(user);
    await w.settled();
    for (const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)));
    w.authn.offline = true;
    await noPrivate(await until(privateRead(w, auth), () => fail502(w)));
  });
  test(`ELI-364 ${mode}: a read while the copy is being checked and kept joins that download, not a second one`, async () => {
    const w = worker();
    const open = privateRead(w, auth);
    await asked(w, chatUrl(CHAT), 1);
    const check = heldCheck(w);
    w.net.answer(chatUrl(CHAT), chat(CHAT, "private A"));
    await open;
    await turnsUntil(() => check.held.length > 0);
    const refresh = privateRead(w, auth, { open: false });
    await turnsUntil(() => check.held.length > 1);   // its own first check
    check.release("A", 1);
    await refresh.decided;   // it has joined, and only then is the copy kept
    check.release("A");
    assert.equal(await text(refresh), "private A");
    assert.equal(w.net.count(chatUrl(CHAT)), 1);
  });
  test(`ELI-364 ${mode}: kept chats outlive a worker the browser stopped, for the same verified user`, async () => {
    const w = worker();
    await seedPrivate(w, auth);
    const next = worker({ storage: w.caches });
    await opened(next, OTHER, chat(OTHER, "another chat"), { auth });   // the first verified read of the new worker
    next.net.asked.length = 0;
    assert.equal(await text(await until(privateRead(next, auth), () => fail502(next))), "private A");
  });
  test(`ELI-364 ${mode}: after a restart, another user's first verified read drops the first user's kept chats`, async () => {
    const w = worker();
    await seedPrivate(w, auth);
    const next = worker({ storage: w.caches });
    next.authn.user = "B";
    const asB = auth ? TOKEN_B : null;
    await noPrivate(await until(privateRead(next, asB), () => fail502(next)));
    await next.settled();
    for (const m of w.caches.stores.values()) assert.ok(!m.has(chatUrl(CHAT)));
  });

  // A chat opened before, not changed on the server since it was kept: its copy, as soon as the server's (small) chat list
  // says so. The list's time alone is not proof: Open WebUI writes parts of a reply some seconds after it moves that time
  // (0.14.3), so a copy read soon after it is never taken for current.
  const finished = (says, savedAt = SAVED_AT, done = true) => JSON.stringify({ id: CHAT, updated_at: savedAt, current_message_id: "m",
    chat: { history: { text: says, currentId: "m", messages: { m: { id: "m", role: "assistant", done } } } } });
  const listed = (savedAt) => JSON.stringify([{ id: OTHER, updated_at: 1 }, { id: CHAT, updated_at: savedAt }]);
  async function seeded(readAfterS = LONG_AFTER_S, body = finished("kept")) {
    const w = worker();
    const first = privateRead(w, auth);
    await asked(w, chatUrl(CHAT), 1);
    for (const a of w.net.asked) if (a.url === chatUrl(CHAT)) {
      a.done = true;
      a.resolve(new SiteResponse(body, { headers: { "content-type": "application/json", date: new Date((SAVED_AT + readAfterS) * 1000).toUTCString() } }));
    }
    await first;
    w.net.fail(LIST);
    await w.settled();
    return w;
  }
  test(`ELI-364 ${mode}: a chat not changed since it was kept shows while the server is still busy with it`, async () => {
    const w = await seeded();
    const open = privateRead(w, auth);
    await asked(w, LIST, 2);
    w.net.answer(LIST, listed(SAVED_AT));
    const res = await open;   // the chat's own read was never answered
    assert.equal(await text(res), "kept");
    assert.equal(res.headers.get(KEPT), null, "current: no 'Updating…', no locked box");
  });
  for (const [why, readAfterS, body, list] of [
    ["changed since", LONG_AFTER_S, finished("kept"), listed(SAVED_AT + 1)],
    ["not in the list", LONG_AFTER_S, finished("kept"), JSON.stringify([])],
    ["read right after its last change", 5, finished("kept"), listed(SAVED_AT)],
    ["its last reply was still running", LONG_AFTER_S, finished("kept", SAVED_AT, false), listed(SAVED_AT)],
    ["the list is not a list", LONG_AFTER_S, finished("kept"), "{}"],
  ]) test(`ELI-364 ${mode}: ${why}: the network's copy, never the kept one first`, async () => {
    const w = await seeded(readAfterS, body);
    const open = privateRead(w, auth);
    await asked(w, LIST, 2);
    w.net.answer(LIST, list);
    await asked(w, chatUrl(CHAT), 2);
    await turn();
    w.net.answer(chatUrl(CHAT), finished("fresh", SAVED_AT + 1));
    assert.equal(await text(open), "fresh");
  });
  test(`ELI-364 ${mode}: an unchanged kept chat is never given to another user, whatever the list says`, async () => {
    const w = await seeded();
    w.authn.user = "B";
    const open = privateRead(w, auth && TOKEN_B);
    await asked(w, LIST, 2);
    w.net.answer(LIST, listed(SAVED_AT));
    await asked(w, chatUrl(CHAT), 2);
    w.net.answer(chatUrl(CHAT), finished("b's own"));
    assert.equal(await text(open), "b's own");
  });

  // Option B: a page whose Open WebUI asks again after a kept copy and swaps the answer in (oc-push.js ocChatFromKept) says
  // so on its open read. It gets the kept copy at once, marked, whether or not the chat changed; its refresh decides.
  const openKept = (w) => privateRead(w, auth, { open: "kept" });
  test(`ELI-364 ${mode}: the kept copy at once, marked, with the server still busy; the refresh is the server's, one download`, async () => {
    const w = await seeded();
    const res = await openKept(w);   // neither the list nor the chat was answered
    assert.equal(await text(res), "kept");
    assert.equal(res.headers.get(KEPT), "1", "marked: never taken for current");
    const refresh = privateRead(w, auth, { open: false });
    await asked(w, LIST, 2);
    await asked(w, chatUrl(CHAT), 2);
    await refresh.decided;   // it has joined the open's read
    w.net.answer(LIST, listed(SAVED_AT + 1));
    w.net.answer(chatUrl(CHAT), finished("fresh", SAVED_AT + 1));
    const now = await refresh;
    assert.equal(await text(now), "fresh");
    assert.equal(now.headers.get(KEPT), null);
    assert.equal(w.net.count(chatUrl(CHAT)), 2, "the seeding one and one more");
  });
  test(`ELI-364 ${mode}: not changed: the refresh ends as soon as the list says so, not after the whole chat`, async () => {
    const w = await seeded();
    await openKept(w);
    const refresh = privateRead(w, auth, { open: false });
    await asked(w, LIST, 2);
    w.net.answer(LIST, listed(SAVED_AT));
    const res = await refresh;   // the chat's own read was never answered
    assert.equal(await text(res), "kept");
    assert.equal(res.headers.get(KEPT), null);
  });
  // A switch inside the page: Open WebUI shows the chat from its own memory and asks for it once ("check").
  const check = (w) => privateRead(w, auth, { open: "check" });
  test(`ELI-364 ${mode}: a switch inside the page, not changed: done as soon as the list says so, not after the whole chat`, async () => {
    const w = await seeded();
    const refresh = check(w);
    await asked(w, LIST, 2);
    w.net.answer(LIST, listed(SAVED_AT));
    const res = await refresh;   // the chat's own read was never answered
    assert.equal(await text(res), "kept");
    assert.equal(res.headers.get(KEPT), null);
  });
  for (const [why, body, act] of [
    ["changed", finished("kept"), (w) => w.net.answer(LIST, listed(SAVED_AT + 1))],
    ["the list fails", finished("kept"), (w) => w.net.fail(LIST)],
    ["the list has a server error", finished("kept"), (w) => w.net.answer(LIST, "down", BAD_GATEWAY)],
    ["the list is not answered at all", finished("kept"), () => {}],
    ["its last reply was still running", finished("kept", SAVED_AT, false), (w) => w.net.answer(LIST, listed(SAVED_AT))],
  ]) test(`ELI-364 ${mode}: a switch inside the page, ${why}: the server's copy and nothing before it`, async () => {
    const w = await seeded(LONG_AFTER_S, body);
    const refresh = check(w);
    let got = false;
    refresh.then(() => { got = true; });
    await asked(w, LIST, 2);
    await asked(w, chatUrl(CHAT), 2);
    await refresh.decided;
    act(w);
    await turn();
    await turn();
    assert.equal(got, false);
    w.net.answer(chatUrl(CHAT), finished("fresh", SAVED_AT + 1));
    const res = await refresh;
    assert.equal(await text(res), "fresh");
    assert.equal(res.headers.get(KEPT), null);
  });
  test(`ELI-364 ${mode}: a list that fails is not left an open request`, async () => {
    const w = await seeded();
    const refresh = check(w);
    await asked(w, LIST, 2);
    w.net.answer(LIST, "down", BAD_GATEWAY);
    await until(refresh, () => w.net.answer(chatUrl(CHAT), finished("fresh", SAVED_AT + 1)));
    assert.equal(w.net.asked.findLast((a) => a.url === LIST).answer.bodyUsed, true);
  });
  test(`ELI-364 ${mode}: a switch inside the page with no server: the kept copy is marked, never the current one`, async () => {
    const w = await seeded();
    const res = await until(check(w), () => { w.net.fail(LIST); fail502(w); });
    assert.equal(res.headers.get(KEPT), "1");
  });
  test(`ELI-364 ${mode}: a later refresh (a reconnect) asks the server: what the list said at the open is not used again`, async () => {
    const w = await seeded();
    await openKept(w);
    await asked(w, LIST, 2);
    w.net.answer(LIST, listed(SAVED_AT));
    w.net.answer(chatUrl(CHAT), finished("kept"));
    await w.settled();
    const later = privateRead(w, auth, { open: false });
    await asked(w, chatUrl(CHAT), 3);
    w.net.answer(chatUrl(CHAT), finished("fresh", SAVED_AT + 1));
    assert.equal(await text(later), "fresh");
  });
  test(`ELI-364 ${mode}: a copy whose last reply was still running is not opened from`, async () => {
    const w = await seeded(LONG_AFTER_S, finished("half", SAVED_AT, false));
    const open = openKept(w);
    await asked(w, chatUrl(CHAT), 2);
    w.net.answer(chatUrl(CHAT), finished("whole", SAVED_AT + 1));
    assert.equal(await text(open), "whole");
  });
  test(`ELI-364 ${mode}: no kept copy before the account is checked, and none at all for another user or a signed-out one`, async () => {
    for (const user of ["B", null]) {
      const w = await seeded();
      const check = heldCheck(w);
      const open = openKept(w);
      let answered = false;
      open.finally(() => { answered = true; });
      await turnsUntil(() => check.held.length > 0);
      await turn();
      assert.equal(answered, false, "nothing while the check is on its way");
      check.release(user);
      const res = await until(open, () => fail502(w));
      await noPrivate(res);
      await w.settled();
    }
  });
  test(`ELI-364 ${mode}: a sign-out in another tab while the account is being checked: no kept copy`, async () => {
    const w = await seeded();
    const check = heldCheck(w);
    const open = openKept(w);
    await turnsUntil(() => check.held.length > 0);
    const logout = transition(w, logoutPath, auth);
    check.release("A");
    await noPrivate(await until(open, () => fail502(w)));
    w.net.answer(logoutPath, "{}");
    await logout;
  });
}
