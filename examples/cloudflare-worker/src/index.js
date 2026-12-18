// Web Push for an Open WebUI behind Cloudflare (README.md).
// Bind this Worker to three routes of your Open WebUI hostname:
//   <host>/oc-push-state   principal-bound settings for cookie sessions
//   <host>/oc-sw.js          the service worker, served by the Worker
//   <host>/static/loader.js  Open WebUI's own loader.js with the page script appended
// Open WebUI loads /static/loader.js on every page, so no HTML is rewritten,
// and the Worker never runs on /api, /ws or /_app.
import SW from "../../../web/oc-sw.js";
import PAGE from "../../../web/oc-push.js";

const ON = "1", OFF = "0";   // a switch's values (OFFLINE, CHAT_CACHE)
const JS = { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" };

const STATE = "/oc-push-state", POST = "POST", GET = "GET", DENIED = 403, BAD_GATEWAY = 502;
const OBJECT = "object";
const ACCOUNT = "x-oc-account", COOKIE = "cookie", SETTINGS = "/api/v1/users/user/settings";

// Both subrequests use the exact same incoming Cookie snapshot. Never forward
// caller-selected authorization, paths, redirects, or unrelated settings.
async function pushState(req, env, url) {
  const account = req.headers.get(ACCOUNT), cookie = req.headers.get(COOKIE);
  const write = req.method === POST, origin = req.headers.get("origin");
  const deny = () => new Response(null, { status: DENIED });
  if (!account || !cookie || !env.FUNCTION_ID || (!write && req.method !== GET) ||
      (write && origin !== url.origin)) return deny();
  const key = "web_push:" + env.FUNCTION_ID;
  const read = async (path, init = {}) => {
    const headers = { cookie, "content-type": "application/json" };
    // OWUI checks cookie writes for same-origin. Relay only the validated
    // browser Origin on this fixed write, never on auth or settings reads.
    if (write && init.method === POST && path === SETTINGS + "/update") headers.origin = origin;
    const res = await fetch(new URL(path, url.origin), {
      ...init, headers, redirect: "manual", cache: "no-store",
    });
    // workerd rejects redirect: "error" before dispatch. Manual + ok rejects
    // Access redirects without following them or forwarding the cookie.
    if (!res.ok) throw new Error("Open WebUI rejected the request");
    return res.json();
  };
  try {
    if ((await read("/api/v1/auths/"))?.id !== account) return deny();
    if (write) {
      const value = (await req.json())?.[key];
      if (!value || typeof value !== OBJECT || Array.isArray(value)) return deny();
      await read(SETTINGS + "/update", { method: POST, body: JSON.stringify({ [key]: value }) });
      return Response.json({ account }, { headers: { "cache-control": "no-store" } });
    }
    const [settings, legacy] = await Promise.all([
      read(SETTINGS), read("/api/v1/functions/id/" + encodeURIComponent(env.FUNCTION_ID) + "/valves/user"),
    ]);
    return Response.json({ account, state: { ...legacy, ...settings?.[key] } },
      { headers: { "cache-control": "no-store" } });
  } catch {
    return new Response(null, { status: BAD_GATEWAY });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === STATE) return pushState(req, env, url);
    if (url.pathname === "/oc-sw.js") {
      // OFFLINE = "1" turns on offline open (README.md); unset, it is off.
      // CHAT_CACHE = "1" (with OFFLINE on) opens a chat opened before from its kept copy; unset, off.
      const sw = SW.replaceAll("__OC_OFFLINE__", env.OFFLINE === ON ? ON : OFF)
        .replaceAll("__OC_CHAT_CACHE__", env.CHAT_CACHE === ON ? ON : OFF);
      return new Response(sw, { headers: { ...JS, "service-worker-allowed": "/" } });
    }
    if (url.pathname !== "/static/loader.js") return fetch(req);
    const res = await fetch(req);
    const own = res.ok ? await res.text() : "";
    // VAPID_PUBLIC_KEY and FUNCTION_ID unset: push off, the service worker only (README.md, "SW-only").
    const page = PAGE.replaceAll("__VAPID_PUBLIC_KEY__", env.VAPID_PUBLIC_KEY || "")
      .replaceAll("__FUNCTION_ID__", env.FUNCTION_ID || "");
    return new Response(own + "\n;" + page, { headers: JS });
  },
};
