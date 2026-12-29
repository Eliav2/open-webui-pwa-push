// oc-sw.js: the Web Push service worker for Open WebUI (README.md).
// Serve it at /oc-sw.js. With offline open on (the proxy sets OFFLINE, see
// below) it also keeps the app and the chats read last, so Open WebUI opens
// on a slow network or none; with it off it never caches or intercepts a request.
self.addEventListener("install", () => self.skipWaiting());
// Turning OFFLINE off reaches a device by this. Chrome sometimes leaves the new worker waiting all the same, and the old one
// answers on: at the latest until the app is closed (ELI-382).
const SWITCHED_OFF = "oc-switched-off";   // a cache by that name: OFFLINE was on here and was turned off
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  // Turned off, not just never on: marked for the page, which then starts nothing by itself (oc-push.js).
  if (OFFLINE) await caches.delete(SWITCHED_OFF);
  else if (await caches.has(SHELL)) await caches.open(SWITCHED_OFF);
  if (!OFFLINE) await dropCaches(() => true);   // turned off: nothing of it stays on the device
  await caches.delete(OWN_ICON);   // Open WebUI's icon is read again
  if (OFFLINE) await purgeOldPrivate();
  await self.clients.claim();
})()));

// iOS and iPadOS: every push must show a notification (userVisibleOnly), or
// WebKit revokes the subscription.
const MUST_SHOW = /iPhone|iPad|iPod/.test(self.navigator.userAgent) ||
  (/Macintosh/.test(self.navigator.userAgent) && self.navigator.maxTouchPoints > 1);
const HOUR_S = 3600;
const MUTE_ACTION_HOURS = 8;
const MUTE_ACTION_S = MUTE_ACTION_HOURS * HOUR_S;
const MS_PER_S = 1000;
const VISIBLE = "visible";
// A notification's buttons (`event.action`, "" for the notification itself).
const ACTION = Object.freeze({ REPLY: "reply", READ: "read", MUTE: "mute" });
// The notification tag is per chat (oc-push.js uses the same).
const TAG_PREFIX = "chat-";
const CHANNEL_TAG_PREFIX = "channel-";   // a channel message (Open WebUI channels), one notification per channel
// The buttons a push may ask for. "text" gives Reply a text field in the shade.
// The notification's picture: Open WebUI's own app icon (the first picture of its
// web app manifest, the one an installed app has), unless the function's
// NOTIFICATION_ICON valve names another (`icon` in the push). It is read with the
// session cookie and kept as a data: URL: it shows even when the server would answer
// with a sign-in page (an expired Cloudflare Access session). A new version of this
// worker reads it again. The badge, Android's small icon, is drawn from its alpha
// only, so an app icon (an opaque square) would be a blank square there: it is the
// browser's own unless NOTIFICATION_BADGE names one (`badge`).
const OWN_ICON = "oc-push-icon";
const OWN_ICON_KEY = "/oc-push/icon";
const MANIFEST = "/manifest.json";
const FALLBACK_ICON = "/static/favicon.png";   // Open WebUI's, for a manifest without icons
// The notification does not wait longer for its picture; nor for anything else it can do without, nor for its turn (inTurn).
const ICON_WAIT_MS = 3000;
const BYTES_PER_CALL = 8192;   // String.fromCharCode takes the bytes in pieces

const BUTTONS = {
  [ACTION.REPLY]: { action: ACTION.REPLY, title: "Reply", type: "text", placeholder: "Reply" },
  [ACTION.READ]: { action: ACTION.READ, title: "Mark as read" },
  [ACTION.MUTE]: { action: ACTION.MUTE, title: `Mute ${MUTE_ACTION_HOURS} h` },
};
// Where a reply that could not be sent waits for the page (oc-push.js reads it).
const DRAFTS = "oc-push-drafts";
// Notifications this code closed itself (a tap, the chat opened: oc-push.js), so a
// close event for one is not taken for a swipe. Keyed by the notification's tag and
// time: one shown later with the same tag is another notification.
const OWN_CLOSES = "oc-push-own-closes";
const ownCloseKey = (n) => "/oc-push/closed/" + n.tag + "/" + n.timestamp;
// One at a time, in the order they came: what reads the list of shown notifications, or shows one. Desktop Chrome loses a
// notification that is being shown while the list is read (it stays on screen, a tap does nothing), and two pushes of one chat
// at the same moment would not see each other's stack (ELI-721). The open pages read the list too: a lock they share with this
// worker (oc-push.js). It goes when its holder ends. A holder that hangs says nothing, so only then is it a matter of time: after
// ICON_WAIT_MS this goes on without its turn. A browser without locks: the same.
const TURN_LOCK = "oc-push-shown";   // oc-push.js
async function inTurn(work) {
  let started = false;
  try {
    return await self.navigator.locks.request(TURN_LOCK, { signal: AbortSignal.timeout(ICON_WAIT_MS) }, () => {
      started = true;
      return work();
    });
  } catch (err) {
    if (started) throw err;
    return work();
  }
}
// What a push can do without: `otherwise` when it fails, or hangs.
async function within(work, otherwise) {
  let timer;
  const late = new Promise((ok) => { timer = setTimeout(() => ok(otherwise), ICON_WAIT_MS); });
  try { return await Promise.race([work(), late]); }
  catch { return otherwise; }
  finally { clearTimeout(timer); }
}
async function closeOwn(n) {
  await (await caches.open(OWN_CLOSES)).put(ownCloseKey(n), new Response(""));
  n.close();
}
const DEFAULT_TITLE = "Open WebUI", DEFAULT_BODY = "New reply", CHANNEL_BODY = "New message";

// Several replies in one chat stack in its one notification, as in a messaging
// app: the title counts them, the body keeps the latest previews, newest last.
// The stack lives in the shown notification's data, so whatever closes it
// (opening the chat, Mark as read, a swipe) starts the next one from one.
const STACK_MAX_LINES = 5;
const STACK_LINE_CHARS = 120;
const ELLIPSIS = "…";
const SINGLE = 1;

function stackLine(text) {
  const line = String(text || "").replace(/\s+/g, " ").trim();
  return line.length > STACK_LINE_CHARS ? line.slice(0, STACK_LINE_CHARS - ELLIPSIS.length).trimEnd() + ELLIPSIS : line;
}

// `prev`: the chat's notification still shown (its data), or none. Returns what to show now.
function stacked(prev, p, emptyBody = DEFAULT_BODY) {
  const name = p.title || DEFAULT_TITLE;
  const line = stackLine(p.body);
  const count = (prev?.count || 0) + 1;
  const lines = [...(prev?.lines || []), ...(line ? [line] : [])].slice(-STACK_MAX_LINES);
  return {
    title: count > SINGLE ? `${name} · ${count} new messages` : name,
    body: lines.length ? lines.join("\n") : emptyBody,
    count, lines,
  };
}

// Open WebUI's own icon as a data: URL, read once (see OWN_ICON); nothing when it
// cannot be read, and the next push tries again.
async function ownIcon() {
  const kept = await caches.open(OWN_ICON);
  const hit = await kept.match(OWN_ICON_KEY);
  if (hit) return hit.text();
  try {
    const signal = AbortSignal.timeout(ICON_WAIT_MS);
    let src = FALLBACK_ICON;
    try {
      const icons = (await (await fetch(MANIFEST, { signal })).json()).icons || [];
      const any = icons.filter((i) => !i.purpose || i.purpose.split(" ").includes("any"));
      const size = (i) => Math.max(0, ...String(i.sizes || "").split(" ").map((s) => parseInt(s, 10) || 0));
      const best = any.sort((a, b) => size(b) - size(a))[0];
      if (best?.src) src = new URL(best.src, new URL(MANIFEST, self.location.origin)).pathname;
    } catch (_) {}   // no manifest, or a sign-in page instead: Open WebUI's favicon
    const res = await fetch(src, { signal });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || res.type !== SAME_ORIGIN || !type.startsWith("image/")) return unused(res);
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += BYTES_PER_CALL) bin += String.fromCharCode(...bytes.subarray(i, i + BYTES_PER_CALL));
    const url = `data:${type.split(";")[0]};base64,${btoa(bin)}`;
    await kept.put(OWN_ICON_KEY, new Response(url));
    return url;
  } catch (_) {
    return undefined;   // offline, or slower than ICON_WAIT_MS: the notification goes without
  }
}

// Separate from the offline caches. Only a successful explicit enrolment can
// clear logout markers it observed before starting, never a concurrent logout.
const PUSH_BLOCK = "oc-push-signed-out";
let revoking = 0;
async function suppressed(epoch = signOuts) {
  try {
    const keys = await (await caches.open(PUSH_BLOCK)).keys();
    return revoking || epoch !== signOuts || keys.length;
  // Silent on purpose, the one failure that is: a sign-out that cannot be ruled out, so showing could reach the wrong person.
  } catch { return true; }
}
// (In its turn: inTurn.)
async function closeShown() {
  const all = await self.registration.getNotifications();
  await Promise.allSettled(all.map((n) => closeOwn(n).catch(() => n.close())));
}
async function revokePush() {
  revoking++;
  try {
    await Promise.allSettled([
      caches.open(PUSH_BLOCK).then((c) => c.put("/logout/" + Date.now() + "-" + Math.random(), new Response(""))),
      inTurn(closeShown),
      (async () => (await self.registration.pushManager?.getSubscription())?.unsubscribe())(),
    ]);
  } finally { revoking--; }
}

self.addEventListener("push", (e) => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch (_) {}
  e.waitUntil((async () => {
    const epoch = signOuts;
    const { wins, shown, show } = await inTurn(() => showPush(p, epoch));
    if (!wins) return;
    await show;   // one that took longer than its turn
    if (await suppressed(epoch)) { await inTurn(closeShown); return; }
    // Each decision, once acted on, to the open pages (`oc-push` messages), for tests and tools.
    for (const c of wins) c.postMessage({ type: "oc-push", shown, payload: p });
  })());
});

const SIGNED_OUT = {};   // no windows: nothing shown, nobody told
async function showPush(p, epoch) {
  const silent = () => within(() => suppressed(epoch), true);
  if (await silent()) return SIGNED_OUT;
  const wins = await within(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }), []);
  // Open WebUI is in front of the user on this device, whatever chat is open:
  // nothing to tell, as in a messaging app (the page has its own cues).
  const inFront = wins.some((c) => c.focused && c.visibilityState === VISIBLE);
  if (!MUST_SHOW && inFront) return { wins, shown: false };
  const tag = p.channel_id ? CHANNEL_TAG_PREFIX + p.channel_id : TAG_PREFIX + (p.chat_id || "none");
  // From here to the show nothing is worth the notification: without the list no stack, without the storage no marks or picture.
  const [prev] = p.chat_id || p.channel_id ? await within(() => self.registration.getNotifications({ tag }), []) : [];
  await within(async () => {
    // The marks of this tag's earlier notifications: no close of theirs is coming any more.
    const own = await caches.open(OWN_CLOSES);
    for (const k of await own.keys()) if (new URL(k.url).pathname.startsWith("/oc-push/closed/" + tag + "/")) await own.delete(k);
    // The one showing is replaced by this one: this code's close, not a swipe.
    if (prev) await own.put(ownCloseKey(prev), new Response(""));
  });
  const s = stacked(prev?.data?.stack, p, p.channel_id ? CHANNEL_BODY : DEFAULT_BODY);
  const icon = p.icon || await within(ownIcon);
  if (await silent()) return SIGNED_OUT;
  const show = self.registration.showNotification(s.title, {
    body: s.body,
    tag,   // one per chat or channel: a newer one replaces it (oc-push.js closes it when it is opened)
    renotify: true,   // each new reply sounds once
    icon,
    badge: p.badge || undefined,   // Android's small icon: only its alpha is drawn
    data: { url: p.url || "/", chat_id: p.chat_id || "", fn: p.fn || "", stack: { count: s.count, lines: s.lines },
            // The user's swipe_read valve (an older function sends none: on).
            swipe_read: p.swipe_read !== false },
    // The function's NOTIFICATION_ACTIONS, in order; a push without them gets
    // no buttons. Android Chrome shows two (Notification.maxActions) and adds
    // its own "Unsubscribe" after them.
    actions: p.chat_id ? (p.actions || []).filter((a) => BUTTONS[a]).map((a) => BUTTONS[a]) : [],
  });
  await within(() => show);
  return { wins, shown: true, show };
}

// Open WebUI's own API with the session cookie (same origin; Open WebUI reads
// its `token` cookie when there is no Authorization header).
const unused = (res) => { res?.body?.cancel().catch(() => {}); };   // an answer nobody reads stays an open request
async function api(path, body, signal) {
  const r = await fetch(path, {
    method: body ? "POST" : "GET", credentials: "same-origin", redirect: "error", signal,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    unused(r);
    throw new Error(path + " " + r.status);
  }
  return r.json();
}

// A message in the chat as the user, the way Open WebUI 0.13's chat page sends
// one: a single /api/chat/completions with the new user message under the
// chat's current leaf, which Open WebUI inserts with an empty reply and runs.
// A run still going is not stopped: the message reaches it like one sent from
// another tab (the OpenClaw Pipe steers it in, or queues it behind the run).
async function sendReply(chatId, text) {
  const chat = (await api("/api/v1/chats/" + chatId)).chat || {};
  const history = chat.history || {};
  const leaf = history.currentId ?? null;
  const model = (chat.models || [])[0] || history.messages?.[leaf]?.model;
  if (!model) throw new Error("no model");
  const uid = crypto.randomUUID(), aid = crypto.randomUUID();
  const userMessage = { id: uid, parentId: leaf, childrenIds: [], role: "user", content: text,
    timestamp: Math.floor(Date.now() / MS_PER_S), models: [model] };
  await api("/api/chat/completions", {
    stream: true, model, chat_id: chatId, id: aid, parent_id: leaf, user_message: userMessage,
    message_ids: [{ model_id: model, message_id: aid, modelIdx: 0 }],
    session_id: "oc-push-" + uid,
  });
  return uid;
}

// The function's state (devices, mutes) is in the user's Open WebUI settings under its own key, not in its
// user valves (ELI-442). Open WebUI 0.13's settings update replaces only the top-level keys it is sent. What
// 0.6.0 kept in the user valves is read under it, field by field, so it carries over on the first write. A failed
// read of those fails the write too: they may hold the only copy of the devices (a user with no record gets null).
const STATE_KEY_PREFIX = "web_push:";
async function loadState(fn, signal) {
  const [settings, legacy] = await Promise.all([
    api("/api/v1/users/user/settings", undefined, signal),
    api("/api/v1/functions/id/" + fn + "/valves/user", undefined, signal),
  ]);
  return { ...(legacy || {}), ...(settings?.[STATE_KEY_PREFIX + fn] || {}) };
}

// Mute a chat: read the state, change the mutes, write the state back.
async function mute(fn, chatId, seconds, signal) {
  const state = await loadState(fn, signal);
  let mutes = {};
  try { mutes = JSON.parse(state.mutes || "{}") || {}; } catch (_) {}
  mutes[chatId] = seconds ? Math.floor(Date.now() / MS_PER_S) + seconds : 0;
  await api("/api/v1/users/user/settings/update",
    { [STATE_KEY_PREFIX + fn]: { ...state, mutes: JSON.stringify(mutes) } }, signal);
}

// Mark a chat read, as opening it does: Open WebUI 0.13 keeps the sidebar's
// unread dot on the server (chat.last_read_at), and sets it for one chat only
// through its Socket.IO event `events:chat` {type: "last_read_at"}; it then
// tells every open window of the user (`chat:list`), so the dot goes at once.
// The token comes from the session cookie (GET /api/v1/auths/), and is not kept.
// Engine.IO 4 packets (open, ping, pong) and Socket.IO's on the default namespace
// (connect, connect error, event): the first characters of each frame.
const EIO = Object.freeze({ OPEN: "0", PING: "2", PONG: "3" });
const SIO = Object.freeze({ CONNECT: "40", CONNECT_ERROR: "44", EVENT: "42" });
const SECURE_PROTOCOL = "https:";
// Open WebUI 0.13's read event, and its answer to the user's windows.
const READ_EVENT = "events:chat", READ_TYPE = "last_read_at";
const ANSWER_EVENT = "events", ANSWER_TYPE = "chat:list";
async function markRead(chatId, signal) {
  const { token } = await api("/api/v1/auths/", undefined, signal);
  if (!token) throw new Error("no session");
  const url = new URL("/ws/socket.io/?EIO=4&transport=websocket", self.location.origin);
  url.protocol = url.protocol === SECURE_PROTOCOL ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  try {
    await new Promise((ok, fail) => {
      const timeout = () => done(fail, new Error("socket timeout"));
      const done = (f, v) => { signal.removeEventListener("abort", timeout); f(v); };
      if (signal.aborted) return timeout();
      signal.addEventListener("abort", timeout);
      ws.onerror = () => done(fail, new Error("socket error"));
      ws.onclose = () => done(fail, new Error("socket closed"));
      ws.onmessage = ({ data }) => { try { onFrame(String(data)); } catch (e) { done(fail, e); } };
      const onFrame = (data) => {
        if (data === EIO.PING) return ws.send(EIO.PONG);
        if (data.startsWith(SIO.CONNECT_ERROR)) return done(fail, new Error("socket refused"));
        if (data.startsWith(SIO.CONNECT)) {
          return ws.send(SIO.EVENT + JSON.stringify([READ_EVENT, { chat_id: chatId, data: { type: READ_TYPE } }]));
        }
        if (data.startsWith(SIO.EVENT)) {
          const [name, ev] = JSON.parse(data.slice(SIO.EVENT.length));
          if (name === ANSWER_EVENT && ev?.chat_id === chatId && ev.data?.type === ANSWER_TYPE) done(ok);
          return;
        }
        if (data.startsWith(EIO.OPEN)) ws.send(SIO.CONNECT + JSON.stringify({ token }));
      };
    });
  } finally {
    // Every path ends here (answered, refused, error, closed, out of time): no socket is left open.
    ws.onclose = ws.onerror = ws.onmessage = null;
    ws.close();
  }
}

// The page script answers "oc-open-chat" with an ack and opens the chat inside
// the app. An older page script never answers: after this long the window is
// navigated instead (a full load), and the console says why. A safety net for a
// page without the handler, not a guess at how long the page takes.
const OPEN_ACK_TIMEOUT_MS = 3000;
const OPEN_CHAT = "oc-open-chat", OPEN_CHAT_ACK = "oc-open-chat-ack";
const PAGE_ACT = "oc-push-act";   // a page asks for an action (see the message listener)
const CALLABLE = "function";
const opening = new Map();   // request id -> the ack's resolve

function askPage(win, url) {
  const id = crypto.randomUUID();
  return new Promise((ok) => {
    const timer = setTimeout(() => { opening.delete(id); ok(false); }, OPEN_ACK_TIMEOUT_MS);
    opening.set(id, () => { clearTimeout(timer); opening.delete(id); ok(true); });
    win.postMessage({ type: OPEN_CHAT, id, url });
  });
}

async function openChat(url) {
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const win = wins.find((c) => new URL(c.url).origin === self.location.origin);
  if (!win) return self.clients.openWindow(url);   // nothing open: a full load is the only way
  // focus() is allowed only during a notification click (a user's tap).
  await win.focus().catch(() => {});
  // In the app, as a click in its sidebar would: no new document.
  if (await askPage(win, url)) return win;
  console.warn("oc-push: the page did not answer " + OPEN_CHAT + " within " + OPEN_ACK_TIMEOUT_MS + " ms; loading the chat");
  return win.navigate(url);
}

// Mute and Mark as read get this long, token fetch and socket included; past it
// the chat opens instead. Chrome lets a notification click open or focus a
// window for about 10 s, so the fallback must start well inside that.
// openChat focuses first (that needs the allowance); its wait for the page's
// answer and navigate() after it do not.
const ACTION_DEADLINE_MS = 6000;

// What a tap does. `action`: "" (the notification), "reply" or "mute".
async function act(action, data, reply) {
  const url = new URL(data.url || "/", self.location.origin).href;
  if (action === ACTION.MUTE && data.fn && data.chat_id) {
    try {
      await mute(data.fn, data.chat_id, MUTE_ACTION_S, AbortSignal.timeout(ACTION_DEADLINE_MS));
      return "muted";
    } catch (_) {
      await openChat(url);
      return "mute-failed";
    }
  }
  if (action === ACTION.READ && data.chat_id) {
    try {
      await markRead(data.chat_id, AbortSignal.timeout(ACTION_DEADLINE_MS));
      return "read";
    } catch (_) {
      // Not marked: opening the chat marks it read.
      await openChat(url);
      return "read-failed";
    }
  }
  if (action === ACTION.REPLY && data.chat_id) {
    const text = (reply || "").trim();
    if (text) {
      try {
        await sendReply(data.chat_id, text);
        return "sent";
      } catch (_) {
        // Not sent: the text waits for the chat page, which puts it in the
        // message box and says so. Never dropped.
        const drafts = await caches.open(DRAFTS);
        // Its own id: the page puts each draft in the box once (oc-push.js pendingReply).
        await drafts.put("/oc-push/draft/" + data.chat_id,
          new Response(JSON.stringify({ text, at: Date.now(), id: crypto.randomUUID() })));
      }
    }
    // The reply's own chat, whatever `url` opens: for a side chat that is its parent, but
    // the waiting text belongs in the side chat's box (oc-push.js pendingReply).
    const own = new URL("/c/" + data.chat_id, self.location.origin).href;
    await openChat(own + "?oc-reply=" + (text ? "unsent" : "compose"));
    return text ? "reply-failed" : "compose";
  }
  await openChat(url);
  return "opened";
}

self.addEventListener("notificationclick", (e) => {
  e.waitUntil(closeOwn(e.notification).catch(() => e.notification.close()));
  e.waitUntil(suppressed().then((blocked) => blocked ? "off" : act(e.action, e.notification.data || {}, e.reply)).then(async (result) => {
    for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
      c.postMessage({ type: "oc-push-action", action: e.action, result });
    }
  }));
});

// A notification swiped away (or "Clear all"): Android tells Chrome with a broadcast,
// so the shade stays open (a button's tap always collapses it, Chrome 149). With the
// user's swipe_read valve on, its chat is marked read, as the button would (marking
// a read chat read again changes nothing). Not when this code closed it: closeOwn,
// oc-push.js on the chat opened, or the push handler replacing it with a newer one
// (each marks that very notification; a newer one shown after a swipe does not
// make the swipe a replacement).
async function swiped(n) {
  if (await suppressed()) return "off";
  const data = n.data || {};
  if (!data.chat_id || data.swipe_read === false) return "off";
  const own = await caches.open(OWN_CLOSES);
  if (await own.delete(ownCloseKey(n))) return "own";
  await markRead(data.chat_id, AbortSignal.timeout(ACTION_DEADLINE_MS));
  return "read";
}

self.addEventListener("notificationclose", (e) => {
  e.waitUntil(swiped(e.notification).catch(() => "read-failed").then(async (result) => {
    for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
      c.postMessage({ type: "oc-push-action", action: "swipe", result });
    }
  }));
});

// A page of this origin can run the same actions (the e2e tests do; a page
// could call the same API itself, so this grants nothing new).
self.addEventListener("message", (e) => {
  const m = e.data || {};
  if (!e.source || new URL(e.source.url).origin !== self.location.origin) return;
  if (m.type === OPEN_CHAT_ACK) {
    // Only an id this worker handed out has a resolver.
    const answered = opening.get(m.id);
    if (typeof answered === CALLABLE) answered();
    return;
  }
  if (m.type === VERSION_CHECK) {
    // The page asks once it runs: told to reload if the kept app it got is not
    // this server's version (the answer can come before the page can hear it).
    const stale = staleApp.get(e.source.id);
    if (stale) e.waitUntil(stale.then((yes) => yes && e.source.postMessage({ type: NEW_VERSION })));
    return;
  }
  if (m.type !== PAGE_ACT) return;
  e.waitUntil(act(m.action, m.data || {}, m.reply).then((result) =>
    e.source.postMessage({ type: "oc-push-action", action: m.action, result })));
});

// Never create a subscription from a background event. In particular,
// unsubscribe itself may fire this event after the last window has closed.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    if (await suppressed()) {
      const replacement = e.newSubscription || await self.registration.pushManager?.getSubscription();
      await replacement?.unsubscribe();
    }
  })());
});


// --- Offline open (ELI-352) -------------------------------------------------
// The proxy replaces __OC_OFFLINE__ with its OFFLINE setting ("1" = on); served
// as a plain file it stays off.
const OFFLINE_SETTING = "__OC_OFFLINE__", ON = "1";
const OFFLINE = OFFLINE_SETTING === ON;
const SHELL = "oc-shell-v1";          // the app: its page, its hashed files, /static
const API_PREFIX = "oc-api-";         // + a hash of the user's token: one user's reads
// The device's own offline page, for a launch with no network and no kept app to open (none
// kept yet, or dropped): Open WebUI's name and icon, read when a page is kept, and nothing
// else. It loads nothing and holds no user data; it outlives a new Open WebUI version.
const OFFLINE_ID = "oc-offline-v1";
const OFFLINE_ID_KEY = "/_oc/offline";
const DEFAULT_NAME = "Open WebUI";
const OURS = (name) => name === SHELL || name === OFFLINE_ID || name.startsWith(API_PREFIX);
// How long a request waits for a network that does not answer at all (lie-fi)
// before the kept copy is used. Not a speed setting: it never fires on a network
// that answers at Slow 3G speed. Measured 2026-11-05 on DevTools' Slow 3G (2 s
// round trip, 50 KB/s), a cold open of a chat: the slowest answer an open waits
// for the network for was the page itself, 2.09 s (the chat 2.08 s). A network
// silent for twice that is taken as gone.
const SLOW_3G_SLOWEST_MS = 2100;
const SILENT_FACTOR = 2;
const LIE_FI_MS = SLOW_3G_SLOWEST_MS * SILENT_FACTOR;
const SHELL_MAX = 400;                // entries kept, the oldest go first
const API_MAX = 300;
const PAGE_KEY = "/";                 // Open WebUI is one page for every route
// The /api/version answer the kept page came with: the kept app runs only
// against that same Open WebUI.
const VERSION_KEY = "/_oc/version";
const VERSION_PATH = "/api/version";
const IMMUTABLE = "/_app/immutable/";
// Kept files of this Open WebUI version: the kept copy at once, refreshed behind.
const SAVED_FIRST = ["/static/", "/assets/"];
const FRESH_FIRST = ["/_app/version.json", "/manifest.json"];
// The reads Open WebUI needs to draw the app. Its settings, models and config
// change rarely: the kept copy at once, refreshed behind (one open late at most).
const SHELL_READS = [
  /^\/api\/config$/, /^\/api\/models$/, /^\/api\/v1\/auths\/$/,
  /^\/api\/v1\/users\/user\/settings$/, /^\/api\/v1\/configs\/banners$/,
  /^\/api\/v1\/chats\/all\/tags$/, /^\/api\/v1\/chats\/[\w-]+\/tags$/,
  /^\/api\/v1\/functions\/$/, /^\/api\/v1\/skills\/$/, /^\/api\/v1\/tools\/$/,
];
// The chat list and an opened chat: what a notification is opened for, so the
// network's answer, the kept copy only offline. /api/version too: Open WebUI
// reloads itself when it changes while the page is open. The user's machines
// (Open WebUI 0.13.5, ELI-564): its start awaits that list before it sets the model
// list, and a chat is followed only once the models are in, so a read that hangs on a
// slow network kept every chat from drawing, the kept copy included. The network's
// answer while it comes in time, the kept copy once it is slow or down (LIE_FI_MS):
// a changed list is the network's, never a stale one that stays.
const SETTINGS_READ = /^\/api\/v1\/users\/user\/settings$/;
const FRESH_READS = [
  /^\/api\/version$/, /^\/api\/v1\/folders\/$/, /^\/api\/v1\/chats\/$/, /^\/api\/v1\/chats\/pinned$/,
  /^\/api\/v1\/chats\/[\w-]+$/, /^\/api\/v1\/machines\/$/,
];
// Profile pictures (a model's, a user's): <img> loads, with the session cookie and
// no Authorization header. Kept in the signed-in user's cache, the kept copy at
// once; a model with no picture answers with a redirect to Open WebUI's own icon.
const IMAGES = [/^\/api\/v1\/models\/model\/profile\/image$/, /^\/api\/v1\/users\/[\w-]+\/profile\/image$/];
const NEW_VERSION = "oc-new-version";   // to the page: reload, the app it runs is not this server's
const HTTP_OK = 200, HTTP_SERVER_ERROR = 500;
const HASH_HEX = 16, HEX = 16, BYTE_DIGITS = 2;
const SAME_ORIGIN = "basic", ERROR = "error", GET = "GET", NAVIGATE = "navigate", NO_STORE = "no-store", MANUAL = "manual";
const OPAQUE_REDIRECT = "opaqueredirect";
const never = new Promise(() => {});
const after = (ms) => new Promise((r) => setTimeout(r, ms));

// Only a clean answer is kept: never a redirect (an expired Cloudflare Access
// session answers with one), an error or another site's answer.
const keepable = (res) => res && res.status === HTTP_OK && res.type === SAME_ORIGIN && !res.redirected;
// A picture may come through a redirect on this site (to Open WebUI's default icon).
const keepableImage = (res) => res && res.status === HTTP_OK && res.type === SAME_ORIGIN;
// The network gave nothing usable: no answer, or the server (or the tunnel in
// front of it) is down.
const down = (res) => !res || res.status >= HTTP_SERVER_ERROR;

async function dropCaches(which) {
  for (const name of await caches.keys()) if (OURS(name) && which(name)) await caches.delete(name);
}

async function trim(cache, max) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(k);
}

// The network within `ms`, else the cached copy; the network answer, when it
// comes, still refreshes the cache (`isIt` can refuse an answer that is not the
// thing being kept).
async function freshFirst(e, req, cacheName, key, ms, onFresh, isIt) {
  const cache = await caches.open(cacheName);
  const net = shared(req).then(async (res) => {
    if (keepable(res) && (!isIt || await isIt(res.clone()))) {
      await cache.put(key, res.clone());
      if (onFresh) await onFresh(res.clone(), cache);
    }
    return res;
  }, () => null);
  e.waitUntil(net);
  const first = await Promise.race([net, after(ms)]);
  if (first !== undefined && !down(first)) return first;
  const saved = await cache.match(key);
  if (saved) return saved;
  const res = await net;
  return res || Response.error();
}

// A read that fails on the network (no answer: a TypeError, not an HTTP error) is
// asked once more at once. A change of network (Wi-Fi to mobile) fails every
// request on its way with ERR_NETWORK_CHANGED, and Open WebUI does not ask again:
// a read it needs to start fails and the app stays half drawn. The second
// attempt goes out on the new network. Only reads (GET) come here.
const again = (input, init) => fetch(input, init).catch(() => fetch(input, init));

// The same read asked again while the first is on its way (Open WebUI loads an
// opened chat twice) shares that one request: one round trip, not two.
const inFlight = new Map();
function shared(req) {
  const key = req.url + "\n" + (req.headers.get("authorization") || "");
  let p = inFlight.get(key);
  if (!p) {
    p = again(req);
    inFlight.set(key, p);
    const done = () => inFlight.delete(key);
    p.then(done, done);
  }
  return p.then((res) => res.clone());
}

// The kept copy at once when there is one; the network's answer refreshes it for
// the next open.
async function savedFirst(e, req, cacheName, key, onFresh, keep = keepable) {
  const cache = await caches.open(cacheName);
  const net = again(req).then(async (res) => {
    if (keep(res)) {
      await cache.put(key, res.clone());
      if (onFresh) await onFresh(res.clone(), cache);
    }
    return res;
  }, () => null);
  e.waitUntil(net);
  const saved = await cache.match(key);
  // On a Worker upgrade the old loader lacks the layout predicate. Prefer a
  // fresh loader once, without evicting the last usable copy while offline.
  if (saved && new URL(req.url).pathname === LOADER_PATH &&
      !(await saved.clone().text()).includes("ocNativeChatMuted")) {
    const updated = await Promise.race([net, after(LIE_FI_MS).then(() => null)]);
    if (updated && keep(updated)) return updated;
  }
  return saved || (await net) || Response.error();
}

const bootVersion = new Map();   // page (client id) -> its load's /api/version answer (a promise)
const staleApp = new Map();      // page (client id) -> whether the kept app it got is another version
const VERSION_CHECK = "oc-version-check";   // from the page: was my app the server's version?
const JSON_TYPE = { "content-type": "application/json" };

// A page load. The kept app opens at once when it was kept with its version, and
// this Open WebUI's /api/version is asked alongside it. Another version (a newer
// Open WebUI): every cache goes and the page is told to reload, once (oc-push.js),
// onto the server's own app. A redirect instead of a version (an expired
// Cloudflare Access session): the kept page goes, and the reload gets the login.
// Kept without a version (an older worker kept it): the kept app is used only
// once the version matches, as before; with no network, at once; with a network
// that says nothing for LIE_FI_MS, too, and told to reload as above.
async function navigate(e, req) {
  const net = again(req).catch(() => null);
  let redirected = false;
  const asked = again(VERSION_PATH, { cache: NO_STORE, redirect: MANUAL })
    .then((r) => {
      redirected = r.type === OPAQUE_REDIRECT;
      return r.ok ? r.text() : null;
    }, () => null);
  const cache = await caches.open(SHELL);
  const saved = await cache.match(PAGE_KEY);
  const kept = await (await cache.match(VERSION_KEY))?.text();
  const other = (v) => v !== null && v !== kept;
  const version = asked.then(async (v) => {
    if (other(v)) await dropCaches((n) => n !== OFFLINE_ID);
    // A login instead of a version: the kept page is not opened again.
    else if (redirected) await cache.delete(PAGE_KEY);
    return v;
  });
  // The page's own first /api/version read gets this load's answer: no second round trip.
  bootVersion.clear();
  bootVersion.set(e.resultingClientId, asked);
  // A copy taken as the answer comes, before the page reads its body.
  e.waitUntil(keepPage(net.then((res) => res && res.clone()), version));
  if (!saved) return (await net) || offlinePage();
  if (kept !== undefined) {
    // The kept app is that version, so its own /api/version read gets that at once:
    // Open WebUI waits for it while it starts, and the server's answer is only for
    // the check here (a silent network leaves the app running, the check pending).
    bootVersion.set(e.resultingClientId, Promise.resolve(kept));
    const stale = version.then((v) => other(v) || redirected);
    staleApp.clear();
    staleApp.set(e.resultingClientId, stale);
    e.waitUntil(stale.then(async (yes) => {
      if (yes) (await self.clients.get(e.resultingClientId))?.postMessage({ type: NEW_VERSION });
    }));
    return saved;
  }
  const first = await Promise.race([
    net.then((res) => (down(res) ? never : { res })),
    version.then((v) => (v === null ? never : { v })),
    Promise.all([net, version]).then(([res, v]) => (down(res) && v === null ? {} : never)),
    after(LIE_FI_MS).then(() => ({ silent: true })),
  ]);
  if (first.res) return first.res;
  if (first.v !== undefined && first.v !== kept) return (await net) || offlinePage();
  if (first.silent) {
    // Nothing heard: the page's /api/version goes the usual way (the kept copy, as any read).
    bootVersion.delete(e.resultingClientId);
    e.waitUntil(version.then(async (v) => {
      if (other(v)) (await self.clients.get(e.resultingClientId))?.postMessage({ type: NEW_VERSION });
    }));
  }
  return saved;
}

// A page answer that is Open WebUI's app is kept, with the version it came with.
async function keepPage(net, version) {
  const [res, v] = await Promise.all([net, version]);
  if (!keepable(res) || !(await isAppPage(res.clone()))) return;
  await keepIdentity();   // before the page: a kept page always has the offline page's name and icon
  const cache = await caches.open(SHELL);
  await cache.put(PAGE_KEY, res.clone());
  if (v === null) await cache.delete(VERSION_KEY);
  else await cache.put(VERSION_KEY, new Response(v));
  await pruneShell(res.clone(), cache);
  await keepHeadFiles(await res.clone().text(), cache);
}

// The files the page's own tags load (its <script src>, <link href>: Open WebUI's
// /static/loader.js, which this add-on's page script comes in, custom.css, the
// manifest), kept with it. On a fresh device the first page kept can come before
// those files are (seen in Chrome): opened offline then, the app had no page script,
// so no offline pill and no locked message box.
const HEAD_FILE = /<(?:script|link)\b[^>]*?\b(?:src|href)=["'](\/(?:static\/|manifest\.json)[^"'?#]*)["']/g;
async function keepHeadFiles(html, cache) {
  for (const [, path] of html.matchAll(HEAD_FILE)) {
    if (await cache.match(path)) continue;
    const res = await again(path, { credentials: "same-origin" }).catch(() => null);
    if (keepable(res)) await cache.put(path, res);
  }
}

// The name and icon the offline page shows, read once (online, a page just kept).
async function keepIdentity() {
  const kept = await caches.open(OFFLINE_ID);
  if (await kept.match(OFFLINE_ID_KEY)) return;
  let name = DEFAULT_NAME;
  try { name = (await (await fetch(MANIFEST)).json()).name || name; } catch (_) {}
  await kept.put(OFFLINE_ID_KEY, Response.json({ name, icon: (await ownIcon()) || "" }));
}

// The page itself: built here from what was kept, nothing to load. It reloads when the
// browser says the network is back (its "online" event), or on "Try again".
const OFFLINE_PAGE_TEXT = "Offline: waiting for the network";
const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,[\w+/=]+$/;
const ICON_PX = 96;
const NO_ICON = "data:,";   // the page's icon when none was kept: the browser asks for /favicon.ico otherwise
async function offlinePage() {
  const id = await (await (await caches.open(OFFLINE_ID)).match(OFFLINE_ID_KEY))?.json().catch(() => null) || {};
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const name = esc(id.name || DEFAULT_NAME);
  const src = DATA_IMAGE.test(id.icon || "") ? id.icon : "";
  const icon = src ? `<img src="${src}" alt="" width="${ICON_PX}" height="${ICON_PX}">` : "";
  return new Response(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title>
<link rel="icon" href="${src || NO_ICON}">
<style>:root{color-scheme:light dark}body{margin:0;min-height:100dvh;display:flex;flex-direction:column;align-items:center;
justify-content:center;gap:14px;font:16px system-ui,sans-serif;background:#fff;color:#111}
@media (prefers-color-scheme:dark){body{background:#171717;color:#eee}}img{border-radius:20px}h1{font-size:22px;margin:0}
p{margin:0;opacity:.7}button{font:inherit;padding:8px 18px;border-radius:999px;border:1px solid #8886;background:none;color:inherit}</style>
</head><body id="oc-offline-page">${icon}<h1>${name}</h1><p role="status">${OFFLINE_PAGE_TEXT}</p>
<button type="button" onclick="location.reload()">Try again</button>
<script>addEventListener("online", () => location.reload());</script></body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8", "cache-control": NO_STORE } });
}

// A new page means a new Open WebUI build: its hashed files are new too, so the
// old ones go.
async function pruneShell(page, cache) {
  const html = await page.text();
  const used = new Set(html.match(/\/_app\/immutable\/[^"'\s)]+/g) || []);
  if (!used.size) return;
  const keys = await cache.keys();
  const stamp = await cache.match("/_oc/page-files");
  const before = stamp ? await stamp.text() : "";
  const now = [...used].sort().join("\n");
  if (before && before !== now) {
    for (const k of keys) {
      const path = new URL(k.url).pathname;
      if (path.startsWith(IMMUTABLE) && !used.has(path)) await cache.delete(k);
    }
  }
  await cache.put("/_oc/page-files", new Response(now));
  await trim(cache, SHELL_MAX);
}

// Open WebUI's page loads its hashed files; a login page (Cloudflare Access) or
// an error page does not, and is never kept as the app.
const isAppPage = async (res) => (await res.text()).includes(IMMUTABLE);

// OWUI 0.14.3 emits the final chat alert directly from its layout, before
// any Event function can mute it. Only transform the response to this page;
// the immutable HTTP and Cache Storage entries always stay upstream bytes.
const LOADER_PATH = "/static/loader.js";
const CHAT_LAYOUT = "/_app/immutable/nodes/0.DSkDkiHd.js";
const CHAT_LAYOUT_HASH = "0ad1a4336b5983d7a00a625730c5d33a87558deb1c64dfe3ff311c6bf2eec450";
const CHAT_LAYOUT_VERSION = "0.14.3";
const ALERT_BRANCH = "R&&!I&&((V()?.notificationSound";
const GUARDED_ALERT = "R&&!I&&!(await window.ocNativeChatMuted?.(t.chat_id,E()?.id))&&((V()?.notificationSound";
// Open WebUI 0.14.3's chat view (Chat.svelte, ELI-364). A chat it has in its own memory it shows at once, asks the server for
// again (refreshChat) and swaps the answer in: no reload, the reader's place kept. A copy this worker kept takes the same road:
// what loadChat was given is one (ocKeptChat, oc-push.js) counts as its own memory's. A chat with queued messages is asked for
// again first, as its own memory's copy is not used for one: they are sent once it loads. The page script is told when the
// view asks again (ocChatRefresh) and when the server's copy is the one shown (ocChatCurrent). Not this build: the stock view,
// which does not say ocChatFromKept, and an open waits for the network.
// A chat in a tab of the page's panel waits for the server's copy: the page script marks only the page's own chat. Nor does it
// start from Open WebUI's memory when what was left there is an old copy (ocOldCopy), nor from a good one while the server can
// give its own (ocServersCopy, ELI-733): an edit saved before the refresh is in would put the memory's whole chat back over what
// another device added. No network, a failed read, a silent server: the memory's, and the refresh, as Open WebUI does it.
// Take the fallback out immediately, as stock does. Only overlapping side loads share it. Abort releases the
// borrow synchronously (a return can precede the failed fetch); the last borrower alone may put it back.
// The build's Of filters out unfinished answers; prefer a newer usable copy without consuming it on fallback.
const SIDE_LOAD = `
const ocSideLoads = new Map();
async function ocSideRead(id, initial, signal, read) {
  const slot = ocSideLoads.get(id) ?? { users: 0 };
  slot.copy = initial;
  slot.users++;
  ocSideLoads.set(id, slot);
  let released = false;
  function release() {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", release);
    if (--slot.users) return;
    ocSideLoads.delete(id);
    if (signal.aborted && !jf.has(id)) jf.set(id, slot.copy);
  }
  signal.addEventListener("abort", release);
  try {
    const current = signal.aborted ? null : await window.ocServersCopy?.(id, read, ${LIE_FI_MS}, signal);
    return { current, slot };
  } finally {
    slot.copy = Of(id) ?? slot.copy;
    release();
  }
}
`;
// A branch picked on the kept copy (ocChatPicked: its save was refused) does not keep the server's copy from being loaded whole,
// and is shown again on it (showMessage, without its scrolling and its save).
// A send (submitPrompt) asks the page script first and may have to wait (ocHoldSend). Open WebUI has dropped its draft of the
// message by then: it is saved again for the wait, so a reload brings the message back, unsent.
// A text that is in no box (spoken in a voice call) is put into it when it is not sent.
const SUBMIT = "Do=async(w,{_raw:ae=!1,bridge:ye=null}={})=>{";
const SHOW_PICKED = "Vt=>e(Ce).messages[Vt]&&qi({id:Vt},!1,!1)";
const CHAT_VIEW = {
  path: "/_app/immutable/chunks/DCvcSbur.js",
  hash: "daa9403916235992b0a252513ac16550bfdf22de55ee6e820b3b5edca5f2fad2",
  edits: [
    ["Rt=ye&&!V()[lt]?.length?Of(lt):null",
      "ocInitial=ye&&!V()[lt]?.length&&!(de()&&window.ocOldCopy?.(lt))?(Of(lt)??(de()?ocSideLoads.get(lt)?.copy:null)):null"],
    ["sa=ae??Rt??await(Qt??", "ocSide=!ae&&ocInitial&&de()?await ocSideRead(lt,ocInitial,w,()=>bi(Tt(),lt,w)):null," +
      "Rt=ocSide?(Of(lt)??ocSide.slot.copy):ocInitial,sa=ae??ocSide?.current??Rt??await(Qt??"],
    ["await(Qt??bi(Tt(),lt,w)).catch(", "await(Qt??bi(Tt(),lt,w)).then(Vt=>(V()[lt]?.length||de())&&window.ocKeptChat?.(Vt)?bi(Tt(),lt,w):Vt).catch("],
    ["Jr=Rt?{...e(Ce),messages:{...e(Ce).messages}}:null,Rt&&Ao(),",
      "Jr=Rt&&sa===Rt||window.ocKeptChat?.(sa)?{...e(Ce),messages:{...e(Ce).messages}}:null,Jr?(window.ocChatRefresh?.(lt),Ao()):(ae&&zs(),window.ocChatCurrent?.(lt," + SHOW_PICKED + ")),"],
    ["_o(e(Ce),Jr)", "_o(window.ocChatPicked?.(w)?{...e(Ce),currentId:Jr.currentId}:e(Ce),Jr)"],
    ["Ml(ke.chat.history,ae),await vi(w,!1)}catch", "Ml(ke.chat.history,ae),await vi(w,!1),window.ocChatCurrent?.(w," + SHOW_PICKED + ")}catch"],
    [SUBMIT, SUBMIT + "const ob=Mr(),od=d(),oc=window.ocHoldSend?.(od,()=>JSON.stringify([Mr(),Ka().length]));" +
      "if(oc){fl({...Nd(),prompt:ob||w},od,!1);if(!await oc){if(!ob&&w&&d()===od)Gt()?.setText(Mr()?Mr()+\"\\n\"+w:w);return{status:\"rejected\"}}pu(od)}"],
  ],
  prefix: "window.ocChatFromKept=!0;" + SIDE_LOAD,
};
// Its message list (Messages.svelte) draws the last 8 messages: two that come in drop two at the top, and the lines of who
// reads there move. For the swap of a kept copy it draws as many more as came in (ocShownCount, oc-push.js).
const CHAT_MESSAGES = {
  path: "/_app/immutable/chunks/DGdcmNqV.js",
  hash: "01c705b4ca0a3726326c1338fdcd92fe40c6f56087bb0feedc92f3be2734bc05",
  edits: [["Q=W!==ft;ft=W,Q?(", "Q=W!==ft;Q&&ye(window.ocShownCount?.(i().messages,ft,W,ye())??ye()),ft=W,Q?("]],
};
function chatMessages(req, original) {
  return patched(req, original, "message list growing with a swap", CHAT_MESSAGES.hash, CHAT_MESSAGES.edits);
}
function chatLayout(req, original) {
  return patched(req, original, "native chat mute guard", CHAT_LAYOUT_HASH, [[ALERT_BRANCH, GUARDED_ALERT]]);
}
function chatView(req, original) {
  return patched(req, original, "kept chats first", CHAT_VIEW.hash, CHAT_VIEW.edits, CHAT_VIEW.prefix);
}
async function patched(req, original, what, expected, edits, prefix = "") {
  const fallback = reason => {
    console.error("[oc-push] " + what + " NOT applied:", reason);
    return original;
  };
  if (!original.ok || original.redirected || req.integrity ||
      ["content-digest", "digest", "signature", "repr-digest"].some(k => original.headers.has(k))) {
    return fallback("nonstandard response or integrity constraint");
  }
  try {
    const version = await fetch(VERSION_PATH, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(LIE_FI_MS) });
    if (!version.ok) unused(version);
    if (!version.ok || (await version.json()).version !== CHAT_LAYOUT_VERSION) return fallback("version mismatch");
    const bytes = await original.clone().arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = Array.from(digest, b => b.toString(HEX).padStart(BYTE_DIGITS, "0")).join("");
    if (hash !== expected) return fallback("hash mismatch");
    let js = new TextDecoder().decode(bytes);
    for (const [from, to] of edits) {
      if (!js.includes(from) || js.indexOf(from) !== js.lastIndexOf(from)) return fallback("expected exactly one site: " + from);
      js = js.replace(from, () => to);
    }
    const headers = new Headers(original.headers);
    for (const h of ["content-length", "content-encoding", "etag", "last-modified", "accept-ranges"]) headers.delete(h);
    headers.set("cache-control", "no-store");
    return new Response(prefix + js, { headers });
  } catch { return fallback("version or asset unavailable"); }
}

async function cacheFirst(e, req) {
  const cache = await caches.open(SHELL);
  const saved = await cache.match(req);
  if (saved) return saved;
  const res = await again(req);
  if (keepable(res)) e.waitUntil(cache.put(req, res.clone()));
  return res;
}

// One user's reads in one cache, named by a hash of their token: a sign-out or
// another user on this device starts a new one, and the others are deleted.
let apiCache = "";
async function authKey(auth) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(auth));
  return API_PREFIX + [...new Uint8Array(digest)].map((b) => b.toString(HEX).padStart(BYTE_DIGITS, "0")).join("").slice(0, HASH_HEX);
}
async function apiCacheFor(auth) {
  const session = signOuts;
  const name = await authKey(auth);
  // Signed out meanwhile: no user's cache is current.
  if (session === signOuts && name !== apiCache) {
    apiCache = name;
    await dropCaches((n) => n.startsWith(API_PREFIX) && !n.startsWith(CHAT_PREFIX) && n !== name);
  }
  return name;
}

// --- Kept chats: a chat opened before opens with no network ----------------
// Every read of a chat is the network's while the network answers, however long a
// long chat takes to come (ELI-651: a kept copy at once, then a reload into the
// network's, or the kept copy after a fixed wait, showed a chat without its last
// messages). The copy kept of it (marked KEPT_HEADER) answers only a read the
// network fails (no answer) or the server answers with a 5xx: an open with no
// network. The page script (oc-push.js) shows "Updating…" and locks the message
// box while a chat on screen is that copy: a message sent on it could branch off
// an old point.
// The proxy replaces __OC_CHAT_CACHE__ with its CHAT_CACHE setting ("1" = on);
// it works with offline open on (the kept chats are in the user's offline cache).
const CHAT_CACHE_SETTING = "__OC_CHAT_CACHE__";
const CHATS_KEPT = OFFLINE && CHAT_CACHE_SETTING === ON;
const CHAT_READ = /^\/api\/v1\/chats\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEPT_HEADER = "x-oc-kept";      // on a chat answered from the kept copy (oc-push.js)
const ANSWERED_HEADER = "x-oc-answered";   // on a kept copy whose last message is a finished reply
// From the page script (oc-push.js): OPEN_READ on Open WebUI's first read of a chat
// after the page went to it; OWN_READ on the script's own reads (a chat's folder).
// OPEN_SWAPS: that page's chat view takes a kept copy and swaps the server's in after it (CHAT_VIEW).
// OPEN_CHECKS: Open WebUI shows the chat from its own memory (a switch inside the page) and asks whether that is still it: the
// kept copy only if the server's list says nothing changed, else the server's.
const OPEN_READ = "x-oc-open", OPEN_SWAPS = "kept", OPEN_CHECKS = "check";
const OWN_READ = "x-oc-own", OWN_FRESH = "fresh";
const MIB = 1048576;
// A chat bigger than this is not kept (the network on every open): keeping it
// takes the whole chat through the worker's memory on every open. The biggest real
// chats (2026-11-06) are 31, 20 and 16 MB: each one is kept.
const CHAT_MAX_MIB = 32;
const CHAT_MAX_BYTES = CHAT_MAX_MIB * MIB;
// All the kept chats of a user; the least recently opened go first. Room for the
// three biggest real chats (67 MB) and as much again of ordinary ones (tens of KB
// to a few MB each), far under the storage Chrome gives a site on a phone.
const CHATS_MAX_MIB = 128;
const CHATS_MAX_BYTES = CHATS_MAX_MIB * MIB;
const CHATS_INDEX = "/_oc/chats";     // in the user's cache: {url: [bytes, last opened]}
const SIGNOUT_PATH = "/api/v1/auths/signout";
// Headers of the network's answer that do not hold for the kept body (decoded, its own length).
const NOT_KEPT_HEADERS = ["content-encoding", "content-length"];

// Sign-outs so far: a read that began before one keeps nothing (its user is gone).
let signOuts = 0;

// The index is read and written one change at a time.
let indexing = Promise.resolve();
function withIndex(cache, change) {
  indexing = indexing.then(async () => {
    const index = (await (await cache.match(CHATS_INDEX))?.json().catch(() => null)) || {};
    await change(index);
    await cache.put(CHATS_INDEX, new Response(JSON.stringify(index), { headers: JSON_TYPE }));
  }).catch(() => {});
  return indexing;
}

async function keepChat(cache, url, res, valid) {
  const body = await res.blob();
  if (body.size > CHAT_MAX_BYTES) return forgetChat(cache, url);
  const chat = JSON.parse(await body.text());
  const headers = new Headers(res.headers);
  for (const h of NOT_KEPT_HEADERS) headers.delete(h);
  headers.set(KEPT_HEADER, ON);
  if (answered(chat)) headers.set(ANSWERED_HEADER, ON);
  if (chat.updated_at) headers.set(SAVED_AT_HEADER, chat.updated_at);
  if (!valid()) return;
  await cache.put(url, new Response(body, { status: res.status, statusText: res.statusText, headers }));
  if (!valid()) return cache.delete(url);
  await withIndex(cache, async (index) => {
    index[url] = [body.size, Date.now()];
    // Chats an older worker kept (offline open) are outside the index: they go, and
    // each is kept again, counted, on its next open.
    for (const k of await cache.keys()) {
      if (CHAT_READ.test(new URL(k.url).pathname) && !index[k.url]) await cache.delete(k);
    }
    const oldestFirst = Object.entries(index).sort((a, b) => a[1][1] - b[1][1]);
    let total = oldestFirst.reduce((n, [, [bytes]]) => n + bytes, 0);
    for (const [old, [bytes]] of oldestFirst) {
      if (total <= CHATS_MAX_BYTES) break;
      await cache.delete(old);
      delete index[old];
      total -= bytes;
    }
  });
}

async function forgetChat(cache, url) {
  await cache.delete(url);
  return withIndex(cache, (index) => { delete index[url]; });
}

// The chat's last message is a finished reply: the one Open WebUI 0.13's loadChat
// goes to (current_message_id, or the history's currentId).
const ASSISTANT = "assistant";
function answered(chat) {
  const history = chat?.chat?.history;
  const id = history?.messages?.[chat.current_message_id] ? chat.current_message_id : history?.currentId;
  const last = history?.messages?.[id];
  return last?.role === ASSISTANT && last.done === true;
}

// Open WebUI draws an opened chat only once it also has the chat's running tasks
// (loadChat's getTaskIdsByChatId, after the chat and its tags). The answer counts only
// when the last message is not a finished reply (loadChat keeps the tasks then); for
// a chat opened from a kept copy that ends with one, it changes nothing, and waiting
// for it on a slow network is what kept the chat from drawing: "none", at once. Every
// read of them until the network has answered for the chat: Open WebUI also reads
// them when its socket connects, before or after loadChat's (only the first getting
// "none" left loadChat waiting). After that, the network's (a reconnect's).
const TASKS_READ = /^\/api\/tasks\/chat\/([0-9a-f-]+)$/;
const NO_TASKS = '{"task_ids":[]}';
const tasksMoot = new Set();   // current generation, by chat id: opened from a kept copy that ends answered

// A worker restart forgets the binding. A cache name is never proof of identity.
// Only a client verified in this generation can use the offline fallback.
const CHAT_PREFIX = API_PREFIX + "session-";
const OMIT = "omit", WHO = "/api/v1/auths/", ABORT = "AbortError", ID_TYPE = "string";
const ACCOUNT_CHANGE = /^\/api\/v1\/auths\/(?:signin|signup|signout)\/?$/;
let chatEpoch = 0, activeChatSession = null, authTransitions = 0;
const live = (session, req) => !authTransitions && session === activeChatSession && !req.signal?.aborted;
// Kept-chat caches this worker dropped (a sign-out, a denial, another user): never taken back up offline, even while
// their deletion is still on its way.
const droppedChats = new Set();
function invalidateChats() {
  chatEpoch++;
  const previous = activeChatSession;
  activeChatSession = null;
  tasksMoot.clear();
  if (!previous) return Promise.resolve();
  droppedChats.add(previous.name);
  return caches.delete(previous.name);
}
// With a bearer token the token is the credential: its kept chats are named by its hash, so a reload while offline (a new
// client) and a worker the browser stopped and started again (a phone, after about 30 s idle) still open them (ELI-651:
// offline open). Another token is another name; a sign-out or a denial deletes them, and a new sign-in is a new token.
// Without a token (the session cookie, which the worker cannot read) a generation is bound to the clients it verified,
// and its offline fallback to them.
const TOKEN_CHATS = "t";
const tokenChats = (auth) => CHAT_PREFIX + TOKEN_CHATS + auth.slice(API_PREFIX.length);
// With the cookie they are named by the user the server said it belongs to (0.14.2+ sends no token, ELI-364): a worker
// started again finds that user's again, but only after a check in this worker answered with that user. Offline it stays refused.
const USER_CHATS = "u";
const userChats = async (id) => CHAT_PREFIX + USER_CHATS + (await authKey(id)).slice(API_PREFIX.length);

async function purgeOldPrivate() {
  const shell = await caches.open(SHELL);
  for (const key of await shell.keys()) {
    const path = new URL(key.url).pathname;
    if (path.startsWith("/api/") && !publicRead(path)) await shell.delete(key);
  }
  await dropCaches(name => name.startsWith(API_PREFIX));
}
const CONFIG_PATH = "/api/config";
const publicRead = path => path === VERSION_PATH || path === CONFIG_PATH;

async function principal(req) {
  const auth = req.headers.get("authorization");
  if (!auth && req.credentials === OMIT) return null;
  let response;
  try {
    response = await fetch(WHO, { credentials: req.credentials, cache: NO_STORE, redirect: MANUAL,
      headers: auth ? {authorization:auth} : {}, signal: req.signal });
  } catch (err) {
    if (err.name === ABORT || req.signal?.aborted) throw err;
    return undefined;
  }
  if (down(response) || !keepable(response)) {
    unused(response);
    return down(response) ? undefined : null;
  }
  const user = await response.json().catch(() => null);
  return typeof user?.id === ID_TYPE && user.id ? user.id : null;
}

// Open WebUI's own check of who is signed in. Its answer opens the app or the sign-in page, so it is never failed because the
// kept chats were dropped while it was on its way (a sign-in or -out, but also a chat that is gone, ELI-713): what was
// answered before that is of no use, and it is asked again.
const ACCOUNT_CHECKS = 3;
async function accountCheck(req) {
  for (let i = 0; i < ACCOUNT_CHECKS; i++) {
    const epoch = chatEpoch;
    const res = await fetch(req, { cache: NO_STORE });
    if (down(res)) return res;
    const user = keepable(res) && await res.clone().json().catch(() => null);
    if (epoch !== chatEpoch) { unused(res); continue; }
    if (!user?.id || (activeChatSession && activeChatSession.id !== user.id)) await invalidateChats();
    return res;
  }
  return Response.error();
}

async function verifiedChatSession(e) {
  if (authTransitions) return null;
  const req = e.request, epoch = chatEpoch;
  const bearer = req.headers.get("authorization");
  const auth = bearer ? await authKey(bearer) : null;
  const id = await principal(req);
  const name = auth ? tokenChats(auth) : id && await userChats(id);
  if (authTransitions || epoch !== chatEpoch || req.signal?.aborted) return null;
  const previous = activeChatSession;
  if (id === undefined && previous && previous.auth !== auth) {
    await invalidateChats();
    return null;
  }
  if (id === undefined) {
    unverified.add(e);
    if (previous) return previous.auth === auth && (auth || previous.clients.has(e.clientId)) ? previous : null;
    // No session in this worker (stopped and started again): with a token, that token's own kept chats.
    if (!auth || droppedChats.has(tokenChats(auth)) || !(await caches.has(tokenChats(auth)))) return null;
    if (authTransitions || epoch !== chatEpoch || req.signal?.aborted) return null;
    if (activeChatSession) return activeChatSession.auth === auth ? activeChatSession : null;
    return activeChatSession = { id: undefined, auth, name: tokenChats(auth), clients: new Set(), reads: new Map() };
  }
  if (!id) {
    // Denied: this token's kept chats go too, even in a worker with no session for it (stopped and started again).
    if (auth) {
      droppedChats.add(tokenChats(auth));
      await caches.delete(tokenChats(auth));
    }
    // A bad login that is not the session's says nothing about the session's account (ELI-713).
    if (auth && previous && previous.auth !== auth) return null;
    denied.add(e);
    await invalidateChats();
    return null;
  }
  // A session taken up offline (its user not known then) is that user's once verified with the same token.
  if (previous && previous.id === undefined && previous.auth === auth) previous.id = id;
  if (previous && (previous.id !== id || previous.auth !== auth)) e.waitUntil(invalidateChats());
  droppedChats.delete(name);   // verified now: this token's chats may be kept again
  const session = activeChatSession ||= { id, auth, name, clients: new Set(), reads: new Map() };
  if (!previous) {
    // A restarted worker cannot authenticate a previous generation by its
    // cache name. Reclaim those orphaned buckets on first verification.
    e.waitUntil(dropCaches(n => n.startsWith(CHAT_PREFIX) && n !== activeChatSession?.name));
  }
  if (e.clientId) session.clients.add(e.clientId);
  return session;
}

// Reads refused because the account could not be checked (no network): the page says the chat needs a connection.
const unverified = new WeakSet();
// Reads whose own login the server refused: it may only have run out, and Open WebUI renews it on the server's 401.
const denied = new WeakSet();

// When the server last saved a chat, from its chat list (small: a long chat is megabytes), asked beside the account check.
// null: not in the first page, or no usable answer; the chat's own read then answers.
const CHAT_LIST = "/api/v1/chats/?include_pinned=true&include_folders=true&page=1";
async function listedAt(req) {
  const auth = req.headers.get("authorization");
  try {
    const res = await fetch(CHAT_LIST, { credentials: req.credentials, cache: NO_STORE, redirect: MANUAL,
      headers: auth ? { authorization: auth } : {}, signal: req.signal });
    if (!keepable(res)) {
      unused(res);
      return null;
    }
    const id = new URL(req.url).pathname.split("/").pop();
    return (await res.json()).find((c) => c.id === id)?.updated_at ?? null;
  } catch { return null; }
}
// The kept copy is the server's chat as it is now: it ends with a finished reply, the list's time is its own, and it was read
// at least SETTLED_S after that time. Open WebUI 0.14.3 writes parts of a reply up to 5 s after it moved the chat's time
// (measured), so a copy read before that can lack them and still have the same time.
const SETTLED_S = 60, SECOND_MS = 1000, SAVED_AT_HEADER = "x-oc-saved-at";
function unchanged(saved, listed) {
  const at = Number(saved.headers.get(SAVED_AT_HEADER));
  const read = Date.parse(saved.headers.get("date") || "") / SECOND_MS;
  return !!at && listed === at && read - at >= SETTLED_S && saved.headers.has(ANSWERED_HEADER);
}
// It is the network's: not marked as kept (no "Updating…", no locked box).
function asCurrent(saved) {
  const headers = new Headers(saved.headers);
  headers.delete(KEPT_HEADER);
  return new Response(saved.body, { status: saved.status, statusText: saved.statusText, headers });
}

// No global URL-based sharing for private data. Work already in flight belongs
// to its old session object, even if the same account immediately signs back in.
// The server refused a chat: gone, or not this account's. That says nothing about the login, so the login is asked; while it
// is the same account's, only this chat's copy goes.
async function refusedChat(req, session, cache) {
  const id = await principal(req).catch(() => undefined);
  if (session !== activeChatSession) return;
  if (id === undefined || id === session.id) await cache.delete(req.url);
  else await invalidateChats();
}
async function privateRead(e) {
  const req = e.request;
  const own = req.headers.get(OWN_READ);
  const listed = CHATS_KEPT && !own && req.headers.has(OPEN_READ) ? listedAt(req) : null;
  const session = await verifiedChatSession(e);
  if (!session && denied.has(e)) return fetch(req, { cache: NO_STORE });
  if (!session) return notSaved(undefined, unverified.has(e) ? NEEDS_CONNECTION : ON);
  if (!live(session, req)) return notSaved();
  const cache = await caches.open(session.name);
  if (!live(session, req)) {
    if (session !== activeChatSession) await caches.delete(session.name);
    return notSaved();
  }
  const saved = await cache.match(req.url);
  if (!live(session, req)) return notSaved();
  if (CHATS_KEPT && own && own !== OWN_FRESH && saved) return saved;
  // A kept copy that ends with a finished reply, at once and marked (KEPT_HEADER), to a page that then asks again: its refresh
  // joins the read started here, and only that is taken for current. The account was checked above, for this very read.
  const shown = !!listed && !!saved && req.headers.get(OPEN_READ) === OPEN_SWAPS && saved.headers.has(ANSWERED_HEADER);
  let pending = session.reads.get(req.url);
  if (!pending) {
    // The read is there to join until its copy is kept (or refused): Open WebUI's refresh right after an open is one download.
    let kept;
    pending = fetchPrivate(req, session, cache, (work) => { kept = work; });
    if (listed && saved) pending.unchanged = listed.then((at) => unchanged(saved, at));
    session.reads.set(req.url, pending);
    e.waitUntil(pending.then(() => kept).catch(() => {}).finally(() => session.reads.delete(req.url)));
  }
  if (shown) return saved;
  // The kept copy as the current one only if the server says it is still the chat, and says so before the chat itself is here.
  // (A refresh uses the answer the open got, while the read of that open is on its way: later it is no answer any more.)
  if (pending.unchanged && !own && saved && await Promise.race([pending.unchanged.then((is) => is || never), pending.then(() => false, () => false)])
    && live(session, req)) return asCurrent(saved);
  const res = await pending;
  if (!live(session, req)) return notSaved();
  if (!down(res)) {
    if (!res.ok || res.redirected) {
      e.waitUntil(refusedChat(req, session, cache));
    }
    return res.clone();
  }
  if (!saved) return notSaved(res);
  if (listed && req.headers.get(OPEN_READ) !== OPEN_CHECKS && saved.headers.has(ANSWERED_HEADER)) {
    tasksMoot.add(new URL(req.url).pathname.split("/").pop());
  }
  return saved;
}

// The network's answer as soon as it is in: it is the server's to this request, with this page's own credentials, the same as
// without a worker. `later` gets the work that follows it: the account asked again, and only for the same user the copy kept.
// A failed read is different: what would answer it is a kept copy, so there the account is asked first.
async function fetchPrivate(req, session, cache, later) {
  const attempt = async () => {
    try { return await fetch(req, {cache:NO_STORE}); }
    catch (err) {
      if (err.name === ABORT || !live(session, req)) throw err;
      return null;
    }
  };
  const first = await attempt();
  if (!live(session, req)) return null;
  const res = first || await attempt();
  if (!live(session, req)) return null;
  if (res && !down(res) && !keepable(res)) return res;
  if (down(res)) return await sameUser(req, session) === false ? null : res;
  tasksMoot.delete(new URL(req.url).pathname.split("/").pop());
  later(keepVerified(req, session, cache, res.clone()));
  return res;
}

// The actual cookie, asked again after a slow read: true, still this session's user; false, not (its kept chats go);
// undefined, the network does not say. Never attach an answer to a different user or to a later login.
async function sameUser(req, session) {
  const id = await principal(req);
  if (session !== activeChatSession || authTransitions) return false;
  if (id === undefined) return undefined;
  if (id === session.id) return true;
  await invalidateChats();
  return false;
}

async function keepVerified(req, session, cache, res) {
  // The page may have gone on (its request aborted) once it had its answer: the copy is still this user's.
  const valid = () => !authTransitions && session === activeChatSession;
  try {
    if (await sameUser(req, session) !== true) return;
    if (CHATS_KEPT) await keepChat(cache, req.url, res, valid);
    else {
      await cache.put(req.url, res);
      if (!valid()) await cache.delete(req.url);
      else await trim(cache, API_MAX);
    }
  }
  catch { /* aborted, or the storage full: no copy, the page has its answer */ }
}

// A chat read with no network (or the server down) and no copy kept here: an error Open
// WebUI handles as before (it goes home), marked so that the page script knows why:
// ON, nothing kept here; NEEDS_CONNECTION, the account could not be checked (a session
// cookie with the network down), so no kept copy is given.
const NOT_SAVED_HEADER = "x-oc-not-saved";   // oc-push.js
const NEEDS_CONNECTION = "verify";
const HTTP_UNAVAILABLE = 503;
const notSaved = (res, why = ON) => new Response(JSON.stringify({ detail: why === NEEDS_CONNECTION
  ? "This chat needs a connection to open" : "This chat is not saved on this device" }), {
  status: res?.status || HTTP_UNAVAILABLE, headers: { "content-type": "application/json", [NOT_SAVED_HEADER]: why },
});

// A sign-out: nothing of that user's stays on the device, and a read on its way
// (its user's cache name being worked out) keeps nothing either.
async function signedOut() {
  signOuts++;
  apiCache = "";
  await Promise.all([invalidateChats(), revokePush(), dropCaches((n) => n.startsWith(API_PREFIX))]);
}

// Sign-out starts before the server revokes the cookie. Block every client
// synchronously, and observe the actual request exactly once (never retry a
// mutation). Each settlement fences late verification, including a failed
// sign-in concurrent with sign-out. Only the last settlement reopens reads.
async function changeAccount(req, logout) {
  authTransitions++;
  const cleanup = logout ? signedOut() : invalidateChats();
  const cleaned = Promise.allSettled([cleanup]);
  try {
    return await fetch(req);
  } finally {
    try {
      await Promise.allSettled([cleaned, invalidateChats()]);
    } finally {
      authTransitions--;
    }
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (ACCOUNT_CHANGE.test(path)) {
    const logout = path === SIGNOUT_PATH || path === SIGNOUT_PATH + "/";
    e.respondWith(changeAccount(req, logout));
    return;
  }
  if (!OFFLINE) {
    // Turned off: a cache the previous worker still wrote after this one's
    // activate (its requests on their way) goes on the next page load.
    if (req.mode === NAVIGATE) e.waitUntil(dropCaches(() => true));
    return;
  }
  if (req.method !== GET) return;
  if (authTransitions && path.startsWith("/api/") && !publicRead(path)) {
    e.respondWith(Promise.resolve(notSaved()));
    return;
  }
  // A page can discover a cookie switch or a denial between chat opens.
  // Never use the public shell or a previous user response for this check.
  if (path === WHO && !req.headers.has("authorization")) {
    e.respondWith(accountCheck(req));
    return;
  }
  const bearer = req.headers.get("authorization");
  if (bearer && activeChatSession && !CHAT_READ.test(path)) {
    const current = activeChatSession;
    e.waitUntil(authKey(bearer).then(name => {
      if (current === activeChatSession && current.auth !== name) return invalidateChats();
    }));
  }
  if (CHAT_READ.test(path)) {
    if (!url.search) e.respondWith(privateRead(e).catch(() => notSaved()));
    return;
  }
  if (req.mode === NAVIGATE) {
    e.respondWith(navigate(e, req));
  } else if (path.startsWith(IMMUTABLE)) {
    const response = cacheFirst(e, req);
    const patch = url.search ? null : path === CHAT_LAYOUT ? chatLayout
      : !CHATS_KEPT ? null : path === CHAT_VIEW.path ? chatView : path === CHAT_MESSAGES.path ? chatMessages : null;
    e.respondWith(patch ? response.then(r => patch(req, r)) : response);
  } else if (SAVED_FIRST.some((p) => path.startsWith(p))) {
    e.respondWith(savedFirst(e, req, SHELL, req));
  } else if (FRESH_FIRST.some((p) => path.startsWith(p))) {
    e.respondWith(freshFirst(e, req, SHELL, req, LIE_FI_MS));
  } else if (IMAGES.some((r) => r.test(path))) {
    // Whose: the user whose reads came last (a sign-in or another user changes that
    // cache, and the old one goes with its pictures). None yet: the network only.
    if (apiCache) {
      e.respondWith(savedFirst(e, req, apiCache, req.url, async (_res, cache) => trim(cache, API_MAX), keepableImage));
    }
  } else if (path === VERSION_PATH && bootVersion.has(e.clientId)) {
    const asked = bootVersion.get(e.clientId);
    bootVersion.delete(e.clientId);
    e.respondWith(asked.then((v) => (v === null ? freshFirst(e, req, SHELL, req.url, LIE_FI_MS)
      : new Response(v, { headers: JSON_TYPE }))));
  } else if (SETTINGS_READ.test(path) && req.headers.has(OWN_READ) && req.headers.get("authorization")) {
    // The page script's own read of the user's settings, where its state (devices, mutes) is kept: the network's copy,
    // the kept one only when the network is slow or down (it then only shows the state), and for OWN_FRESH (the read
    // before a write) the network alone. Open WebUI's own read stays kept-first below: a kept copy of the state read
    // before a write put an old state over a mute written a moment before (Open WebUI 0.13.5 no longer re-reads the
    // settings often enough to refresh the kept copy behind its own read).
    const own = req.headers.get(OWN_READ);
    const session = signOuts;
    e.respondWith(apiCacheFor(req.headers.get("authorization")).then((name) => (session !== signOuts || own === OWN_FRESH
      ? again(req) : freshFirst(e, req, name, req.url, LIE_FI_MS, async (_res, cache) => trim(cache, API_MAX)))));
  } else if (CHATS_KEPT && TASKS_READ.test(path) && req.headers.get("authorization")) {
    const id = path.match(TASKS_READ)[1];
    e.respondWith(verifiedChatSession(e).then(session => session && live(session, req) && tasksMoot.has(id)
      ? new Response(NO_TASKS, { headers: JSON_TYPE }) : again(req)));
  } else {
    const fresh = FRESH_READS.some((r) => r.test(path));
    if (!fresh && !SHELL_READS.some((r) => r.test(path))) return;
    const auth = req.headers.get("authorization");
    if (!auth && !publicRead(path)) return;
    const read = (name, onFresh) => fresh
      ? freshFirst(e, req, name, req.url, LIE_FI_MS, onFresh)
      : savedFirst(e, req, name, req.url, onFresh);
    const session = signOuts;
    e.respondWith(auth ? apiCacheFor(auth).then((name) => (session === signOuts
      ? read(name, async (_res, cache) => trim(cache, API_MAX)) : again(req)))
      : read(SHELL));
  }
});
