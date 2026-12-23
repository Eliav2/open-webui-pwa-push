"""A load of the app where this add-on's page script arrives while Open WebUI (0.14.2+) waits for the renewal of its login. It has
remembered the browser's fetch by then, and puts its own over this script's once the renewal is answered (ELI-713)."""
import time

RENEWAL = "**/api/v1/auths/sessions/refresh/browser"
LOADER = "**/static/loader.js"
APP_FILE_FAILED, LOADS_MAX, WAIT_MS = "Failed to fetch dynamically imported module", 3, 60000
# Counts what is put on window.fetch from here on, and leaves the rest as it is.
COUNT_PUT = """() => {
    const at = Object.getOwnPropertyDescriptor(window, 'fetch');
    let plain = window.fetch;
    window.ocE2eSamePage = true; window.ocE2ePut = 0;
    Object.defineProperty(window, 'fetch', { configurable: true, enumerable: true, get: at.get || (() => plain),
        set(f) { window.ocE2ePut++; if (at.set) at.set(f); else plain = f; } }); }"""


def leave(page):
    """Away from the app, and no kept page: the next load gets its files from the network."""
    page.evaluate("""() => caches.keys().then((ks) => Promise.all(
        ks.filter((k) => k.startsWith('oc-shell-')).map((k) => caches.delete(k)))).then(() => true)""")
    page.goto("about:blank")


def load(ctx, page, url, answer=None):
    """`url` opened so, after leave(). `answer(route)`: what every renewal gets from then on, instead of the server's."""
    loader, renewal = [], []
    reply = answer or (lambda r: r.fallback())
    held = [True]
    ctx.route(LOADER, lambda r: loader.append(r) if held else r.fallback())
    ctx.route(RENEWAL, lambda r: renewal.append(r) if held else reply(r))
    # wrangler dev at times loses its connection to Open WebUI and answers 500 for a file of the app, which then does not start.
    # This script loads the page again in that case, and it is held here: so the test does.
    broken = []
    page.on("pageerror", lambda e: broken.append(str(e)) if APP_FILE_FAILED in str(e) else None)
    for _ in range(LOADS_MAX):
        broken.clear()
        loader.clear()
        page.goto(url, wait_until="commit")
        end = time.time() + WAIT_MS / 1000
        while not (renewal and loader) and not broken:
            assert time.time() < end, (len(renewal), len(loader))
            page.wait_for_timeout(100)
        if not broken:
            break
    assert renewal and loader, broken
    for r in loader:
        r.fallback()
    page.wait_for_function("() => !!window.ocPushReady", timeout=WAIT_MS)
    page.evaluate(COUNT_PUT)
    held.clear()
    for r in renewal:
        reply(r)
    page.wait_for_function("() => window.ocE2ePut === 1", timeout=WAIT_MS)
