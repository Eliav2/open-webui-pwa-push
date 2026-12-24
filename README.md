# Push notifications and offline open for Open WebUI

[![CI](https://github.com/Eliav2/open-webui-pwa-push/actions/workflows/ci.yml/badge.svg)](https://github.com/Eliav2/open-webui-pwa-push/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Three things [Open WebUI](https://github.com/open-webui/open-webui) does not do on its own, for phones and computers:

- **Push notifications.** A notification when a reply finishes, also when Open WebUI is closed. Reply, mute or mark as read from the notification itself; on Android, swiping it away marks the chat read.
- **Offline open** (`OFFLINE`). Open WebUI opens with a slow network or none, showing the chats you read last, read-only.
- **Kept chats first.** On Open WebUI 0.14.3 a chat opened before shows at once from the copy kept on the device, marked "Updating…", and Open WebUI swaps the server's copy in: no reload, the place you read at kept. An older copy never looks current. On other versions a chat that changed waits for the server.

It works with **any Open WebUI**, whatever models you use. Nothing in your Open WebUI install is patched or rebuilt: a proxy in front of it (a Cloudflare Worker or nginx) serves two small scripts, and push adds one Open WebUI function. Offline open and kept chats first need only the proxy. If you use [OpenClaw](https://github.com/openclaw/openclaw) models through the [OpenClaw Pipe](https://github.com/Eliav2/openclaw-openwebui-integration), see [OpenClaw models](#openclaw-models).

<p align="center">
  <img src="./docs/img/android-notification.png" alt="An Android notification from Open WebUI: the chat's title 'Trip ideas', the start of the reply, and Reply and Mark as read buttons" width="420">
  <img src="./docs/img/offline.png" alt="Open WebUI on a phone with no network: a chat opens from the device with an 'Offline: saved chats, read-only' pill and the message box locked" width="220">
</p>

## Contents

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install): [the minimal install](#minimal-install-offline-and-kept-chats) or [with push notifications](#full-install-with-push-notifications)
- [Features](#features), one section each, with a picture
- [Settings](#settings)
- [How it behaves](#how-it-behaves), [known limits](#known-limits), [turning it off](#turning-it-off)
- [Development](#development)

## How it works

| Part | File | Served as | What it does | Needed for |
|---|---|---|---|---|
| Service worker | [`web/oc-sw.js`](./web/oc-sw.js) | `/oc-sw.js` | Shows the notifications and runs their buttons; keeps the app and the chats read last on the device | everything |
| Page script | [`web/oc-push.js`](./web/oc-push.js) | `/static/loader.js` | Registers the service worker; offers "Enable notifications" and saves each device's subscription; adds the bell and the menu items; the offline and "Updating…" pills | everything |
| Event function | [`openclaw_web_push.py`](./openclaw_web_push.py) | an Open WebUI function | On each `chat.finished` and each `channel.message`, sends a push to each of the user's devices | push only |

Open WebUI loads `/static/loader.js` on every page (the file is empty in a stock install), but it rebuilds `/static` on every start, so both scripts come from the proxy, not from Open WebUI's files. The [Cloudflare Worker](#serve-the-scripts-with-a-cloudflare-worker) and [nginx](#serve-the-scripts-with-nginx) examples serve those two scripts. Cookie sessions also need the Worker route below.

**Push is optional.** Without the VAPID key and the function id the proxy serves the same scripts with push off (SW-only mode): offline open and kept chats first work, and nothing about notifications shows. Checked on a live install with the function on, turned off, and deleted: the service worker registered, a chat opened before came from the kept copy, and with every request to the server blocked the chat still opened, read-only.

## Requirements

- **Open WebUI 0.13.0 to 0.14.3.** The menu items, the bell and the notification's Reply use Open WebUI's own pages and API; `e2e/` checks them against 0.14.3. A different version may draw its menus differently: then our items are left out and the browser console says so once; the rest keeps working.
  The Event function also accepts the event names Open WebUI 0.14.0 gave them, `chat.response_completed` and `channel.message_posted`, so it keeps notifying across that upgrade; the notification's `kind` stays `chat.finished` / `channel.message`.
- **HTTPS.** Browsers allow service workers only on HTTPS (or `localhost`).
- **A proxy at the root of the Open WebUI hostname** where you can serve two paths, `/oc-sw.js` and `/static/loader.js`: the [Cloudflare Worker](#serve-the-scripts-with-a-cloudflare-worker) in this repo, or [nginx](#serve-the-scripts-with-nginx). Open WebUI served under a sub-path (`example.com/openwebui/`) is not supported.
- **Browsers:** Chrome, Edge and Firefox on desktop and Android. On **iPhone and iPad, iOS/iPadOS 16.4 or later, with Open WebUI added to the Home Screen** and opened from there. In a Safari tab the page script does nothing at all: no service worker, so no notifications, no offline open and no kept chats first.
- **For push notifications only:**
  - a VAPID key pair (made once, [step 1](#1-make-a-vapid-key-pair));
  - the event function installed in Open WebUI ([step 2](#2-install-the-function));
  - outbound HTTPS from the Open WebUI container to the push services (`fcm.googleapis.com`, `web.push.apple.com`, `updates.push.services.mozilla.com`).
- **OpenClaw models only:** the Pipe's `PUBLISH_CHAT_FINISHED` on ([OpenClaw models](#openclaw-models)).

## Install

### Minimal install: offline and kept chats

No key, no function. Serve the two scripts with offline open on:

- **Cloudflare Worker:** deploy [`examples/cloudflare-worker`](./examples/cloudflare-worker) ([below](#serve-the-scripts-with-a-cloudflare-worker)) with `OFFLINE` and `CHAT_CACHE` set to `"1"` and without `VAPID_PUBLIC_KEY` and `FUNCTION_ID`.
- **nginx:** copy the two scripts without replacing the push placeholders, and switch offline open on:

  ```bash
  mkdir -p /srv/open-webui-push
  sed -e "s/__OC_OFFLINE__/1/g" -e "s/__OC_CHAT_CACHE__/1/g" web/oc-sw.js > /srv/open-webui-push/oc-sw.js
  cp web/oc-push.js /srv/open-webui-push/oc-push.js
  ```

  then add the two locations from [`examples/nginx.conf`](./examples/nginx.conf).

Open Open WebUI once online on each device: from the next open on, it works offline and opens chats from the device.

### Full install: with push notifications

#### 1. Make a VAPID key pair

The push services check each push against this key pair. Make it once, where Open WebUI can read the private key, for example in its data volume:

```bash
mkdir -p <data volume>/web-push
openssl ecparam -name prime256v1 -genkey -noout -out <data volume>/web-push/vapid_private.pem
openssl ec -in <data volume>/web-push/vapid_private.pem -pubout -outform DER | tail -c 65 | base64 | tr '/+' '_-' | tr -d '=\n'
```

The private key file must be readable by the user Open WebUI runs as inside its container: the official image runs as root, so `openssl`'s owner-only file works there; with another user, `chown` the file to it. The last command prints the public key (87 characters). It is not a secret: the page script gets it. Keep a backup of the private key; a new one makes every device subscribe again. The private key stays in a file, not in a valve: Open WebUI stores valves unencrypted unless `ENABLE_VALVE_ENCRYPTION` is on.

#### 2. Install the function

In **Admin Panel > Functions**, add a function with the content of [`openclaw_web_push.py`](./openclaw_web_push.py), id `openclaw_web_push`, and turn it on. Open WebUI installs its one requirement, `pywebpush`, on the first load (unless `ENABLE_PIP_INSTALL_FRONTMATTER_REQUIREMENTS` is off; then install it into the container yourself). Then set its [valves](#settings): `VAPID_PRIVATE_KEY_FILE` if the key is not at the default path, and `VAPID_SUBJECT`, a `mailto:` address or `https:` URL where the push services can reach you. `VAPID_SUBJECT` is required unless Open WebUI's `WEBUI_URL` is an `https://` URL on a public host; on an `http://` setup, set it. The subject must name a public host: Apple's push service refuses `localhost`, `.local` and bare names (403 `BadJwtToken`) even where Google's and Mozilla's take them. A value that can't work is refused when you save the valves: Open WebUI shows only its generic `Error updating function valves`, and its log says why (`VAPID_SUBJECT must be a mailto: address or an https: URL ...`). With neither, nothing is sent: the page tells each user who turned notifications on why (until it is fixed), and Open WebUI's log says so once, as an error: `web push: nothing can be sent: VAPID_SUBJECT is empty and WEBUI_URL '...' ...`.

<p align="center"><img src="./docs/img/admin-functions.png" alt="Admin Panel > Functions in Open WebUI: the Web Push function (an EVENT function) listed and turned on" width="640"></p>

#### 3. Serve the two scripts

Give the proxy the public key from step 1 and the function's id (`openclaw_web_push`): the [Cloudflare Worker](#serve-the-scripts-with-a-cloudflare-worker)'s `VAPID_PUBLIC_KEY` and `FUNCTION_ID`, or the [nginx](#serve-the-scripts-with-nginx) copy with both placeholders replaced. `OFFLINE` and `CHAT_CACHE` are up to you.

#### 4. Turn it on, on each device

Open Open WebUI and click **Enable notifications** ([below](#enable-notifications)). On iPhone and iPad, add Open WebUI to the Home Screen first and open it from there.

### Serve the scripts with a Cloudflare Worker

[`examples/cloudflare-worker`](./examples/cloudflare-worker) is a Worker for three routes of your Open WebUI hostname: `/oc-sw.js`, which it serves itself, and `/static/loader.js`, which it fetches from Open WebUI and appends the page script to. For cookie sessions add `/oc-push-state` on that same host, behind the same access controls. The Worker checks the requested account against Open WebUI using the same incoming cookie for authentication and settings access. A message sent offline goes through it too once the network is back: the Worker checks that the account signed in is the one that wrote it and sends it with that same cookie, or does not send it. Without this route, cookie-based push settings are unavailable and messages sent offline stay on the device; there is no fallback to unbound writes. The static nginx example alone is not sufficient for cookie sessions. It never runs on `/api`, `/ws` or `/_app`.

Its settings (`vars`):

| Var | Value |
|---|---|
| `OFFLINE` | `"1"`: [offline open](#offline-open) on. Anything else: off. |
| `CHAT_CACHE` | `"1"` (with `OFFLINE` on): [kept chats first](#kept-chats-first) on. |
| `VAPID_PUBLIC_KEY` | The public key from step 1. Leave it out for the minimal install. |
| `FUNCTION_ID` | `openclaw_web_push`, the function's id. Leave it out for the minimal install. |

With wrangler:

```bash
cd examples/cloudflare-worker
cp wrangler.example.jsonc wrangler.jsonc   # your hostname and zone in "routes", and the vars above
npx wrangler deploy
```

The API token needs Workers Scripts: Edit (account) and Workers Routes: Edit (zone).

To try it first without a Cloudflare zone, run it locally in front of Open WebUI (here on port 3000) and open `http://localhost:8788`:

```bash
cd examples/cloudflare-worker
cp wrangler.example.jsonc wrangler.jsonc   # the vars above; the routes do not matter locally
npx wrangler dev --port 8788 --local-upstream localhost:3000
```

Locally every path reaches the Worker, which passes all but its two to Open WebUI. `localhost` is a secure context, so the service worker and push work there; another host needs https. [`e2e/stack.sh`](./e2e/stack.sh) does the same with a throwaway Open WebUI.

Or with Cloudflare's button, which copies this repo into your GitHub account and deploys the Worker from it (the repo's [`wrangler.jsonc`](./wrangler.jsonc): offline open and kept chats first on, push off):

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Eliav2/open-webui-pwa-push)

Then, in the Worker's **Settings > Domains & Routes**, add the three routes `<your Open WebUI host>/oc-push-state`, `<your Open WebUI host>/oc-sw.js` and `<your Open WebUI host>/static/loader.js`, and for push add `VAPID_PUBLIC_KEY` and `FUNCTION_ID` under **Settings > Variables**.

**Behind Cloudflare Access**, add a second Access application with a **Bypass** policy for `/oc-sw.js` and the icons (`/static/favicon.png`, `/static/logo.png`, `/static/apple-touch-icon.png`, `/static/web-app-manifest-*.png`). The browser checks for a new service worker without your Access session, and iOS fetches the Home Screen icon without it. These are static files with no data in them. Do not bypass all of `/static`.

### Serve the scripts with nginx

[`examples/nginx.conf`](./examples/nginx.conf) is a complete `server` block: Open WebUI proxied (with the WebSocket upgrade and buffering off, which its streaming needs), and the two files served from a folder next to nginx. nginx picks the two exact `location =` matches over `location /` wherever they are in the block. Put the files there with the placeholders replaced, for example:

```bash
mkdir -p /srv/open-webui-push
sed -e "s/__OC_OFFLINE__/1/g" -e "s/__OC_CHAT_CACHE__/1/g" web/oc-sw.js > /srv/open-webui-push/oc-sw.js
sed -e "s/__VAPID_PUBLIC_KEY__/<public key>/g" -e "s/__FUNCTION_ID__/openclaw_web_push/g" \
  web/oc-push.js > /srv/open-webui-push/oc-push.js
```

Leave out the second `sed` (copy `oc-push.js` as it is) for the minimal install, and the `__OC_…__` replacements for offline open off. The page script replaces Open WebUI's `loader.js`, which is empty unless you put something in it; if you did, append it to `oc-push.js`.

### The first load after you switch

Open WebUI serves `/static/loader.js` with no `Cache-Control` header, so browsers cache it for a while: on Cloudflare for the zone's Browser Cache TTL (4 hours by default), otherwise for a heuristic time. A device that loaded Open WebUI before you started serving the page script keeps the old, empty file until that runs out: nothing of this runs on it before then. Both examples serve the new file with `Cache-Control: no-cache`, so this happens only once, at the switch, and every later change reaches a device on its next page load. To avoid the wait, serve the page script a day ahead with push off; on Cloudflare a Cache Rule for `/static/loader.js` with Browser TTL "Respect origin" does the same. On one device, clearing the browser's cached files (not its cookies or site data) skips it.

On a device that already has the service worker with offline open on (for example, you go from the minimal install to the full one), the service worker keeps `/static/loader.js` like the rest of the app: it answers from its kept copy at once and fetches the new one for next time. So a changed page script shows from the **second** page load on that device; the Enable notifications offer appears then.

### OpenClaw models

Open WebUI's own `chat.finished` fires when the chat request ends. For OpenClaw that misses the replies the agent starts (cron, `sessions_send`, sub-agent results) and fires too early for a reply that outlives its request. Turn on the Pipe's [`PUBLISH_CHAT_FINISHED`](https://eliav2.github.io/openclaw-openwebui-integration/configuration#publish_chat_finished): the Pipe then publishes its own `chat.finished` once each reply is saved, and the function notifies that one for OpenClaw models (those whose id starts with a prefix in [`PIPE_MODEL_PREFIXES`](#settings), `openclaw_gateway.` by default). Other models need nothing: Open WebUI's own event is right for them.

## Features

### Enable notifications

While the browser has not been asked yet, an **Enable notifications** pill shows at the top of the page. Click it and allow notifications in the browser's prompt. The × closes the pill for that state, not for ever: a device that had notifications and loses them (its push address is gone, or you signed out and in) is asked again, once per loss. If the browser blocks notifications, the pill says so and where to allow them. Whatever you closed, the [bell](#mute-a-chat) in a chat keeps saying **Off**. While you stay signed in and the browser allows them, a lost subscription is made again when the app opens; to turn notifications off on a device, take the browser's permission back or sign out. Each device is saved in its user's own list (the function's `subscriptions` state, see [Where the state is kept](#where-the-state-is-kept)), so two people on one Open WebUI each get their own notifications. With push off (the minimal install) the pill never shows.

<p align="center">
  <img src="./docs/img/enable.png" alt="Open WebUI on a phone with an 'Enable notifications' pill and a × at the top of the page" width="220">
  <img src="./docs/img/android-permission.png" alt="Android's prompt: Allow Open WebUI to send you notifications? Allow or Don't allow" width="320">
</p>

### Notifications

A notification when a reply finishes, on each of your devices, with the chat's title. It opens the chat when tapped.

- **One per chat, stacked.** A newer reply in the same chat joins the notification still showing, as in a messaging app: the title counts the replies (`Trip ideas · 3 new messages`) and, with previews on, the body keeps the latest 5 previews, newest last. Each new reply sounds once.
- **Not while you are looking.** While Open WebUI is open, visible and focused on a device, whatever chat is open, that device shows nothing (its sidebar shows the new reply). In the background, closed or with the screen off, it notifies. iOS always shows it (WebKit revokes a subscription whose pushes show nothing).
- **Title only, unless you turn on the preview.** The push carries the chat's title, its id and its link. With [`PREVIEW_CHARS`](#settings) above 0 the notification shows the start of the reply as plain text (code as "[code]", cut on a word). The preview is on the lock screen of every device you enabled; it passes through the browser's push service (Google, Apple or Mozilla) encrypted end to end. It is off by default.
- **A side chat opens in its panel.** A reply in an Open WebUI 0.13 side chat (`/btw`) opens its parent chat with the side chat's tab selected in the panel (the tab as Open WebUI saves it: a side tab up to 0.13.4, a chat tab naming its parent from 0.13.5, which also rewrites an older view so). On a phone the panel is a sheet that Open WebUI closes on each load: the tap also opens it. A fork or a clone is a chat of its own and opens itself. Mute, Mark as read and Reply act on the side chat.
- **Opened means read.** When a chat is opened on a device, by the notification or any other way, that device closes the chat's notification.
- **Your Open WebUI's icon.** The picture beside the text is your instance's own app icon, so a custom-branded Open WebUI shows its own. The service worker reads it once (the first picture in `/manifest.json`, else `/static/favicon.png`) and keeps it on the device; a new version of the service worker reads it again. Android's small status-bar icon is the browser's own: Android draws it from the picture's transparency only, and an app icon would be a blank square there. The admin valves [`NOTIFICATION_ICON` and `NOTIFICATION_BADGE`](#settings) set others.

<p align="center"><img src="./docs/img/android-notification.png" alt="An Android notification: Trip ideas, a preview of the reply, Reply and Mark as read" width="420"></p>
<p align="center"><sub>With <code>PREVIEW_CHARS</code> on and <code>NOTIFICATION_ACTIONS=reply,read</code>. With the defaults the body says "New reply" and the buttons are Reply and Mute 8 h (Chrome adds its own Unsubscribe).</sub></p>

### Channel messages

A message in an Open WebUI channel (a DM, an @mention, or a message in a group channel you are in) notifies the same devices, from `channel.message`, the event Open WebUI 0.13 publishes for each channel member who is not looking at that channel.

- **Open WebUI must publish it.** It does so only while the admin setting `ui.enable_user_webhooks` is on (the "User Webhooks" toggle in the admin settings, or the `ENABLE_USER_WEBHOOKS` environment variable on a first start; `routers/channels.py` `send_notification` skips the event otherwise, and for a user who has no saved settings, which a user with a saved device has). That setting only shows the webhook field to admins in their own settings: it is the switch for the event. Turn the valve [`CHANNEL_PUSH`](#settings) off and the function sends none, whatever the setting.
- **Who gets one.** Every member except the sender, and only while that user has no Open WebUI page connected: a page joins the socket room of every channel its user is in as soon as it connects (`socket/main.py`), open or not, in front or not, and Open WebUI publishes only for members it finds in no room. A phone with Open WebUI closed, or whose background page lost its connection, is notified; a desktop tab left open is not. A channel you muted in Open WebUI sends nothing, except for a message that @mentions you: both rules are Open WebUI's, applied before it publishes. The function's own chat and folder mutes are for chats and do not apply.
- **Title and tap.** `#channel name` for a group channel, the sender's name for a DM (so a DM's sender shows on the lock screen even with the preview off). The function checks the recipient's membership once more before sending; a check that fails sends nothing. A tap opens `/channels/<id>`. Messages in one channel stack in one notification, as chat replies do; a channel on screen closes its notification.
- **No buttons.** Reply, Mark as read and Mute 8 h act on a chat, so a channel notification has none, and a swipe marks nothing read.
- **No preview by default.** The push carries the channel's name, its id and its link; [`CHANNEL_PREVIEW_CHARS`](#settings) above 0 adds the start of the message as plain text (a mention shown as `@name`). It is its own valve: `PREVIEW_CHARS` is for replies.
- **Not covered:** a reply an OpenClaw model writes in a channel thread (Open WebUI posts it itself and publishes no event), and a message posted through a channel's incoming webhook (`POST /api/v1/channels/webhooks/<id>/<token>`, no event either).

### Reply from the notification

**Reply** opens a text field in the notification (Android Chrome). What you type is sent to the chat as your message, the way Open WebUI 0.13.0's chat page sends one, and the model answers as if you had typed it in the app. While the chat's reply is still running, the message reaches it like one sent from another tab.

<p align="center"><img src="./docs/img/android-reply.png" alt="The notification's Reply field with a typed answer and a send arrow" width="420"></p>

### A reply that could not be sent

If the reply cannot be sent (signed out, the session expired, offline, the chat's model gone), nothing is lost: the chat opens with your text in the message box, once, and a line saying it was not sent. It takes the place of a draft you had left in that chat's box.

<p align="center"><img src="./docs/img/reply-unsent.png" alt="The chat opened on a phone with 'Your reply was not sent. It is in the message box.' and the typed text in the message box" width="220"></p>

### Mark as read, and swipe to read

- **Mark as read** in the notification: the chat's unread dot in Open WebUI's sidebar goes, on every device, without opening the chat. Pick it with [`NOTIFICATION_ACTIONS`](#settings) (`reply,read`). Open WebUI 0.13.0 keeps that dot on the server and sets it through its own Socket.IO event, the one its chat page sends when you open a chat; the service worker sends that event.
- **Swipe to read** (Android): a notification you swipe away marks its chat read the same way, and the shade stays open for the next one; **Clear all** marks every chat in it read. A notification the app closes itself (you opened the chat, a newer reply replaced it) never marks anything. It is your own [`swipe_read` setting](#your-own-settings), on by default.
- **Mark as read in the chat list:** a chat's ⋯ menu in the sidebar gets **Mark as read** after Open WebUI's own "Mark as unread". It needs only the service worker, so it is there in the minimal install too.

<p align="center"><img src="./docs/img/chat-menu.png" alt="A chat's ⋯ menu in Open WebUI's sidebar with Mark as read and Mute notifications after Mark as unread" width="640"></p>

### Mute a chat

In a chat, a bell in Open WebUI's header shows whether the chat notifies. Click it for **Mute for 1 hour**, **Mute for 8 hours**, **Mute always** or **Unmute**; a muted chat's bell is crossed out and its menu says until when. The same menu opens from **Mute notifications** in the chat's ⋯ menu in the sidebar, and **Mute 8 h** can be a notification button ([`NOTIFICATION_ACTIONS`](#settings)). A mute is kept on the server (the function's `mutes` state), so it applies to every device of yours; it is per user, so muting a shared chat mutes it only for you. On a device whose own notifications are off or blocked, the bell has the word **Off** beside it (orange if the browser blocks them) and is not crossed out: tap it to turn them on. If another device of yours is on, the tap opens the menu, with **Enable notifications on this device** first. On cookie-session Open WebUI (0.14.2+), reloading alone never re-enrols a device. Tap the bell on the phone to enable it, and allow notifications if prompted. If blocked, allow notifications in the browser’s site settings first. The sidebar mute item needs an enabled device.

<p align="center">
  <img src="./docs/img/bell.png" alt="The bell's menu in a chat: notifications on, Mute for 1 hour, for 8 hours, always" width="220">
  <img src="./docs/img/muted.png" alt="A muted chat: the bell crossed out, its menu says until when it is muted, with Unmute" width="220">
</p>

### Mute a folder

**Open tabs (stock 0.14.3 only).** With offline open on, after the new service worker controls a reloaded tab, the same mutes gate the stock completion sound, notification and toast for the event chat. Calendar and channel alerts are separate. Only the pinned layout file with matching version, SHA-256 and a single known call site qualifies. The worker keeps the original cached bytes and applies the guard only to the response. On a verification failure the worker logs an error and returns stock code unchanged. A changed layout path, an uncontrolled page, or unavailable mute data can still give stock alerts. Background push checks mutes separately before sending.

In a chat that is in a folder, the bell's menu has a second part for the folder: **Mute folder for 1 hour**, **for 8 hours**, **always**, or **Unmute folder**. A folder's own ⋯ menu has **Mute folder** after Open WebUI's "Mark all as read". A folder's mute covers the chats in it and in every folder inside it, so a folder of automated chats can stay quiet while your own chats notify. Folder mutes are kept like chat mutes (the `folder_mutes` state).

<p align="center">
  <img src="./docs/img/bell-folder.png" alt="The bell's menu in a chat in the Travel folder: the chat's mute choices, then Mute folder for 1 hour, 8 hours, always" width="220">
  <img src="./docs/img/folder-menu.png" alt="The Travel folder's ⋯ menu in the sidebar with Mute folder after Mark all as read" width="640">
</p>

### Offline open

With `OFFLINE` on, the service worker keeps Open WebUI itself and the chats you read last on the device, so the app opens on a slow network, or with none. With no network a pill says "Offline: messages are sent when you're back online", and a message you send then [waits on the device](#sending-offline). The pill needs the device itself to be offline (the browser's `navigator.onLine`). With the device online and your server unreachable (the server, proxy or tunnel down), a kept chat opens the same way but with the "Updating…" pill of [kept chats first](#kept-chats-first), and nothing is sent from it until the server answers. A network that answers nothing at all is given up on after 4.2 s, then the kept copy is used. [Details](#offline-open-request-by-request).

<p align="center"><img src="./docs/img/offline.png" alt="A chat on a phone with no network: Offline: saved chats, read-only, the message box greyed out" width="220"></p>

### Sending offline

With `OFFLINE` on, the message box stays open with no network. A message you send then waits on the device, above the box ("Waiting for the network", with Edit, Copy and Delete), and survives closing the app. Several wait in order. Once the network is back and the chat is open, they go as one message, joined with a blank line (as Open WebUI joins its own queued messages), and the waiting ones disappear once the server has it. The same happens when the device says it is online but nothing gets through and Open WebUI's send fails on the network: the page loads again and that load sends what waits. If that send fails too, there is one more try each time something changes: the network or Open WebUI's connection comes back, the app comes to the front, or the chat is opened. There is no timer, and the line under the message says what it waits for.

- Each waiting message keeps the chat and the point in the chat it was written at. It is never sent anywhere else: if the chat was deleted, its model is gone or the server refuses it, it is not tried again and stays with the reason, to edit, copy or delete.
- Before sending, the chat is read from the server: a message that already got there (from another tab, or before a lost answer, known by the id it was sent with) is not sent again. Two tabs never send it twice.
- Messages waiting in a chat that is not open: a pill says how many wait and where, and opens that chat.
- Messages an earlier version left on the device are never sent by themselves: they show in their chat with Send, Edit, Copy and Delete. Those it kept without an account (Open WebUI 0.14.2 and later) show only to the owner of their chat, and only if no other account wrote in it; otherwise they stay on the device, hidden.
- Not kept offline: a new chat (it has no address yet), a chat not saved on this device, and a message with files. Each says so, and your text stays in the box.
- With `OFFLINE` turned off again, nothing is sent, kept or registered by itself from a device's next open on, at the latest once the app was closed. What still waited stays on the device and shows with Send. Notifications that are on stay on.
- A browser that can't keep anything (private mode, no storage) sends as Open WebUI does, and the offline pill says the send will fail.

### Kept chats first

The service worker asks the server on every chat open, even on slow connections. What shows meanwhile depends on Open WebUI's version.

**Open WebUI 0.14.3.** A chat opened before, whose last reply was finished, shows at once from its kept copy with an "Updating…" pill. Open WebUI then asks the server and swaps the answer in, the way it does for a chat it still has in memory. A reader at the bottom stays at the bottom, one further up stays on the same line.

- **Nothing is sent from the old copy, so a new message always hangs on the newest one.** You can type at once; the box is never locked. A message you send meanwhile waits: the send button shows a ring, your text stays in the box, and it goes out once, when the server's copy is on screen. Change the text, leave the chat or reload, and it is not sent: the text stays as a draft in that chat. A slow download is waited for as long as it keeps coming; if the check fails, or nothing arrives for 5 s, a line says "Not sent" and the text stays. (Spoken in a voice call, it is put into the box then.) If the network goes, the message [waits on the device](#sending-offline) like any other. The buttons under the messages take no click until the server's copy is there.
- **A check that fails keeps the mark.** With the server down the kept copy stays on screen, marked, and the check is made again when the network or Open WebUI's socket is back, when you look at the page again, and every 8 s while you do.
- **Whose chat it is, is checked first.** The kept copy is given only after Open WebUI confirmed the account for that very open. After a sign-out or another sign-in it is never shown.
- **It is tied to that build.** The service worker changes two of Open WebUI's files as it serves them (`CHAT_VIEW` and `CHAT_MESSAGES` in [`oc-sw.js`](./web/oc-sw.js)), only when the version and the files' hashes match. After an Open WebUI upgrade they do not match until those constants are renewed; the console then says "kept chats first NOT applied" and chats open as on other versions.

**Other versions.** The page waits for the server's copy, and while a kept copy is on screen the message box is locked. A kept copy is used in two cases: the server's chat list, asked alongside the chat, says the chat has not changed since the copy was read (a long chat is megabytes, the list is small), or the fetch fails or the server returns a 5xx error. It never uses one because a timer expired.

In both, a copy counts as unchanged only when it ends with a finished reply and was read at least 60 s after the chat's last change, because Open WebUI can still write parts of a reply for a few seconds after it moved the chat's time. A chat that is not on the list's first page waits for its own read. A 401, 403 or 404 is not an offline answer.

With `OFFLINE` on, `CHAT_CACHE` enables the larger private chat cache. The same applies to cookie sessions. With `CHAT_CACHE` off every open waits for the chat's own read. A saved chat can answer a failed read in a signed-in app. This does not replace authentication: a cold offline reload on Open WebUI 0.14.3 can land on the sign-in page before it reads the chat.

### iPhone and iPad

Add Open WebUI to the Home Screen (Safari's Share > Add to Home Screen) and open it from there; iOS/iPadOS 16.4 or later. Then:

- every push shows a notification, also with Open WebUI in front (WebKit's rule);
- no buttons in the notification (no Reply, no Mute): a tap opens the chat; mute with the bell;
- the preview, muted chats and folders, offline open and kept chats first work as on Android.

In a Safari tab nothing of this runs (the page script stops at once there): no notifications, no offline open, no kept chats first.

### Back to a chat after being away

Open WebUI reads the chat on screen again only in two cases: when it opens the chat, and when its socket reconnects while the chat's last reply is unfinished and none of the chat's tasks runs (Open WebUI 0.13.5). Coming back to the app does not trigger a read. A phone put away while another device moved the chat on therefore kept the old messages, often with a finished reply's spinner still turning, until a manual reload. The page script now checks the chat itself when the page comes back to the front after 3 s or more away, when it is restored from the back/forward cache, and on every socket reconnect. It reads the chat from the network and reloads the page into it only when the server is ahead of the screen: the server has messages after the last one on screen, or another device moved the chat to another branch since this tab last read it (a regenerated or edited message; a branch you picked here with < / > is not that, since Open WebUI does not save that choice, and is never reloaded away), or the server's reply has finished while the screen still shows it running. When the screen is ahead (a message sent on this device whose save has not reached the server yet), nothing is reloaded, so that message is never dropped; the next return or reconnect checks again. A reply still running on the server is left to the socket. This reload happens at most once every 30 s, so a reload that does not help cannot loop. It works with push, offline open and kept chats first on or off (ELI-619).

### After a network change

A change of network while Open WebUI loads (Wi-Fi to mobile) can fail one of its files, and Open WebUI then shows "500 Internal Error" for good, or stays half drawn. The page script asks a failed start read once more on the new network, and reloads the app once when the server can be reached again. This works with offline open on or off, and with push off.

With offline open on, a change can leave no connection for a moment (Wi-Fi off, mobile data not up yet): the service worker's two asks, at once, both fail, and Open WebUI went to its `/error` page ("Backend Required"), which never recovers. The page script now holds that read until the next `online` or network change and asks it once more. It waits only when the browser reports no network, or a change came while the read was on its way; a read that failed on a network that is up and did not change (the server is down) fails as before.

## Settings

The function's valves, in **Admin Panel > Functions > Web Push > Valves** (the gear):

| Valve | Default | What it does |
|---|---|---|
| `VAPID_PRIVATE_KEY_FILE` | `$DATA_DIR/web-push/vapid_private.pem` | The private key from step 1, as the container sees it. |
| `VAPID_SUBJECT` | Open WebUI's `WEBUI_URL` if it is `https://` on a public host, else none: nothing is sent | A `mailto:` or `https:` contact for the push services, on a public host (Apple refuses `localhost` and `.local`). Required on an `http://` setup. Refused on save if it can't work (the reason is in Open WebUI's log). |
| `TTL_SECONDS` | `3600` | How long a push service keeps a notification for a device that is offline. |
| `URGENCY` | `normal` | RFC 8030 urgency: `very-low`, `low`, `normal` or `high`. |
| `PIPE_MODEL_PREFIXES` | `openclaw_gateway.` | Models served by the OpenClaw Pipe. For these only the Pipe's own `chat.finished` is sent ([OpenClaw models](#openclaw-models)). |
| `NOTIFICATION_ACTIONS` | `reply,mute` | The notification's buttons, in order, from `reply`, `read`, `mute`. Android Chrome shows two. |
| `PREVIEW_CHARS` | `0` (off) | Up to this many characters of the reply in the notification ([privacy](#notifications)). |
| `CHANNEL_PUSH` | on | Also notify for channel messages ([Channel messages](#channel-messages)). The kill switch: off sends none. Needs Open WebUI's `ui.enable_user_webhooks` on. |
| `CHANNEL_PREVIEW_CHARS` | `0` (off) | Up to this many characters of a channel message in the notification. |
| `NOTIFICATION_ICON` | empty | The picture beside the text: a path on the site (`/static/...`) or an `https:` URL. Empty: Open WebUI's own app icon. |
| `NOTIFICATION_BADGE` | empty | Android's small status-bar icon, drawn from its transparency only (a white shape on a transparent background). A path on the site or an `https:` URL. Empty: the browser's own. |

<p align="center"><img src="./docs/img/admin-valves.png" alt="The Web Push function's valves dialog in Open WebUI's admin panel" width="640"></p>

### Your own settings

`SWIPE_READ` (on by default, an admin valve for every user): off, a swiped notification only hides.

#### Where the state is kept

The function has no user valves. Each user's devices, mutes and the like (`subscriptions`, `mutes`, `folder_mutes`, `gone`, `push_problem`) are one key, `web_push:<function id>`, in the user's own Open WebUI settings, which no Open WebUI page shows. They were user valves up to 0.6.0, and a function with user valves gets a second valves button in the chat composer and an entry in the Controls panel whose save could write stale values over the devices and mutes (ELI-442). Updating needs nothing from you: what 0.6.0 stored is read under the new key, field by field, and every field is carried over by the first write (a mute, a device saved, or a notification that finds a push problem). A failed read of the old values fails that write instead of replacing them.

## How it behaves

- **A new service worker** takes over by itself, on the next page load or when an app left open comes back to the front. Nothing to clear or reinstall.
- **After an Open WebUI update**, Open WebUI removes every service worker. The next time you open it on a device, it registers again with a new subscription, which replaces the old one. Replies that finish before that are not notified on that device.
- **Another user on the same device:** when someone else signs in, the page script drops the old subscription and makes a new one for them. Signing out alone does not.
- **Gone subscriptions:** a device whose push service answers 404 or 410 is removed from the user's list, and the next open replaces a retired endpoint. Signing out revokes the local subscription, clears shown notifications and blocks background renewal. Tap the bell after signing back in to re-enable this device. A subscription less than 10 minutes old is kept instead: Chrome's push service (FCM) refuses a brand-new one for a few seconds.
- **A lost device comes back by itself:** once you have turned notifications on, a device whose push address went missing registers again when Open WebUI is opened, as long as the browser still allows notifications and the same account is signed in. A sign-out, another account, or taking the browser's permission back ends that; then "Enable notifications" shows again. It also shows when that new registration fails.
- **A brand-new device may get its first notification about 30 s late:** that's FCM taking the new subscription; the function sends a notification it refused once more when the subscription is 30 s old.
- **Tap to open:** a tap focuses an open Open WebUI window and opens the chat inside it, as a click in the sidebar does (no reload), or opens a new window when none is open.
- **The log:** what the function did is in Open WebUI's log, each line ending with the chat's id (`web push: sent to fcm.googleapis.com chat_id=…`, `web push: chat is muted, nothing sent chat_id=…`); for a channel the id reads `channel:<id>`.

### Offline open, request by request

Only `GET` requests to your own Open WebUI; everything else goes straight to the network.

| Request | How |
|---|---|
| A page (any route: Open WebUI is one page) | The kept page at once, when it was kept with its Open WebUI version; `/api/version` is asked alongside it. Another version: everything kept is deleted and the page reloads once onto the server's own app. A redirect instead of a version (an expired Cloudflare Access session): the kept page is deleted and the reload shows the login. |
| Open WebUI's hashed files (`/_app/immutable/`) | Kept on first use, then read from the device: their names change with their content. |
| `/static/`, `/assets/`, your settings, models, config, banners, tags, functions, skills, tools | The kept copy at once, refreshed in the background for the next open. |
| The chat list, pinned chats, folders, `/api/version` | Network preferred; a slow request can fall back to cache. |
| Each chat you open | `CHAT_CACHE` on: the kept copy at once, marked, then the server's (Open WebUI 0.14.3), or the kept copy when the server's chat list says the chat has not changed (other versions). Otherwise wait for the network, with a kept copy only on fetch failure or 5xx. |
| Profile pictures | The kept copy at once, refreshed in the background. |

- **Only clean answers are kept:** a `200` from your own site, never a redirect, and a page only if it is Open WebUI's, so a login page or an error page never becomes the app.
- **Private chats:** the worker checks the account through Open WebUI’s uncached session endpoint. Cookie and bearer reads share neither chat data nor pending requests across accounts or login generations. With a bearer token (Open WebUI keeps it in the browser), the token is the credential: the chats saved for it are named by its hash, so with the network down they open in any tab of it, after a reload and after the browser restarted the worker; another token never opens them. The server's answer goes to the page as soon as it is in; the account is asked again after it, and the copy is kept only if it is still the same user's. With a session cookie (which the worker cannot read) the saved chats are named by the user the server said the cookie belongs to, so they are found again after the browser restarted the worker, once that user is verified online. Offline, only a browser client already verified in the current worker session can use a saved chat: a reload while offline or a restarted worker is refused until it can verify online, and the page says the chat needs a connection to open. Signing in, signing out, switching accounts or losing access invalidates the old chat cache. An aborted fetch never falls back to a saved chat.
- **While signing in or out:** private reads are unavailable in every tab until all overlapping sign-in, sign-up and sign-out requests have settled. Verification must start again afterwards.
- **Worker eviction while offline:** even if the tab stays open, the browser may stop and later restart its service worker. With a bearer token the restarted worker opens that token's saved chats. With a session cookie it cannot verify that the login still owns the saved chat: with authentication unreachable, a chat read is refused (503, never the saved text and never another account's), and the page says the chat needs a connection to open. Reconnect and reopen the chat online to verify and save a fresh copy. This differs from an offline document reload redirecting to sign-in.
- **Upgrade:** activation removes private API entries from the old shared shell cache and discards old API caches. Public shell files stay. Open chats online once to repopulate their offline copies.
- **Sizes:** at most 400 app files and 300 API answers per user. A chat bigger than 32 MB is not kept; all the kept chats of a user stay under 128 MB, the one opened longest ago going first.
- **Turning it off** (`OFFLINE` not `"1"`): the next service worker a device loads deletes everything it kept. Chrome sometimes keeps the old one running while the app is open; it is off at the latest once the app is closed.

## Known limits

- **Two mute changes at the same time can lose one.** The bell, the menus and the notification's Mute button each read your state and write it all back as one key. Two writers at once (two devices, two tabs) can put back the other's old value. If a mute did not stick, change it again.
- **Open WebUI 0.13's pages.** The menu items are found by the structure and icons of Open WebUI 0.13's menus, not by their text (they are translated). A later version that draws them differently gets no items, and the console says once which menu it did not recognise. `e2e/` checks this contract against the pinned version. The same holds for the side chat's panel: the navbar's Tabs button (its one button with `aria-expanded` and no menu) and a tab's `chat-panel-<id>` element. A version that draws them differently still opens the parent chat, but not its sheet.
- **Channel pushes wait for the socket to drop.** While any Open WebUI page of yours is connected (a tab left open, a phone's background page until the system cuts its connection), Open WebUI publishes no channel event for you, so there is no push for it. It is Open WebUI's rule, not this function's; `e2e/` checks it.
- **Safari tabs** get nothing ([iPhone and iPad](#iphone-and-ipad)).
- **A push the push service accepted is its to deliver.** If the device's own connection to it is not up yet (seen once on a freshly reset Android Chrome), the notification comes late or not at all; the function is not told and sends nothing again.

## Turning it off

Each part is separate:

- Turn the function off: no notifications are sent. Offline open and kept chats first go on.
- `PREVIEW_CHARS` back to `0`: notifications say "New reply" again.
- `OFFLINE` or `CHAT_CACHE` off: see [offline open](#offline-open-request-by-request).
- Remove the Worker's routes or the nginx locations: pages load the stock `loader.js`. Service workers already registered stay idle until Open WebUI's next update removes them.

## Development

- `tests/` (pytest): the function's payload (never the reply or the message text), which events are sent (chat replies, channel messages), and a real encrypted send to a local push service. `uv run --with-requirements requirements-dev.txt pytest -q tests`
- `web/*.test.js`, `examples/cloudflare-worker/*.test.js` (`node --test`): the service worker, the page script and the Worker, in sandboxes.
- `e2e/`: Google Chrome against the real push service (FCM), the Worker example under `wrangler dev` and a throwaway Open WebUI 0.14.3 (`OWUI_IMAGE` sets another). CI runs it on every pull request (the `e2e` job, a GitHub-hosted runner). It needs Google Chrome (Chromium has no push service), Docker, `bunx` and outbound internet, and an `openclaw_pipe.py` build for the OpenClaw case ([the Pipe repo](https://github.com/Eliav2/openclaw-openwebui-integration)):

  ```bash
  e2e/stack.sh up /tmp/web-push-e2e openclaw_pipe.py
  E2E_RUN=/tmp/web-push-e2e WEB_PUSH_E2E=1 xvfb-run -a uv run --with playwright==1.64.0 --with pytest pytest -q e2e/test_web_push_e2e.py
  e2e/stack.sh down /tmp/web-push-e2e passed   # or failed
  ```

  `down … passed` removes the run's data folder and keeps the logs (`owui.log`, `wrangler.log`); with `failed`, or without a result, the data stays too. The Chrome profiles a run made are removed when it ends; `E2E_KEEP_PROFILES=1` keeps them.

  The tests that need a real push first check that this host reaches Google's push service (`android.clients.google.com`, `mtalk.google.com:5228`, `fcm.googleapis.com`); if not, they fail at once and say which, and the rest still run.

- **Pictures:** `docs/screenshots.py` takes the Open WebUI pictures in `docs/img/` from the same e2e stack, with made-up chats ([`docs/fixtures/`](./docs/fixtures)):

  ```bash
  E2E_RUN=/tmp/web-push-e2e xvfb-run -a uv run --with playwright==1.64.0 --with pytest python docs/screenshots.py
  ```

  The Android pictures (`android-*.png`) are from an Android emulator, with a made-up chat on a test host.
- Rules for changes: [AGENTS.md](./AGENTS.md).

## License

MIT, see [LICENSE](./LICENSE).
