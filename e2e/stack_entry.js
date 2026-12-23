// The stack's entry (tests only), around the Worker example. Deployed, the example sees a page's Origin and its own URL
// agree. Under `wrangler dev --local-upstream` they do not: its proxy turns the page's origin into its inner host,
// http://localhost without a port, while req.url is the upstream's. The example then refuses every write as
// cross-origin, and Open WebUI leaves a cookie socket signed out. This puts the page's own origin back to req.url's;
// any other Origin stays as it came.
import worker from "./index.js";

const INNER = "http://localhost";

export default {
  fetch(req, env, ctx) {
    if (req.headers.get("origin") !== INNER) return worker.fetch(req, env, ctx);
    const headers = new Headers(req.headers);
    headers.set("origin", new URL(req.url).origin);
    return worker.fetch(new Request(req, { headers }), env, ctx);
  },
};
