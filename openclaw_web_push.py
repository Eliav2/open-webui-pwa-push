"""
title: Web Push notifications
author: Eliav2
author_url: https://github.com/Eliav2/open-webui-pwa-push
version: 0.8.1
requirements: pywebpush==2.0.3
description: Event function. Sends a Web Push notification to each of the user's subscribed devices when a reply finishes (the chat's title and link) and when a channel message arrives (the channel's name or the sender, and its link); the start of the text only when PREVIEW_CHARS / CHANNEL_PREVIEW_CHARS is on. Muted chats and chats in muted folders send nothing; Open WebUI's own channel mute holds channel messages.
"""
# Docs: README.md. The page script (web/oc-push.js) keeps
# each device's subscription in this function's state, in the user's Open WebUI
# settings (STATE_KEY_PREFIX); the service worker (web/oc-sw.js) shows the notification.
import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import time

from urllib.parse import quote, urlsplit

from pydantic import BaseModel, Field, field_validator

log = logging.getLogger("openclaw_web_push")

# Open WebUI's event names are a closed catalog (events.py `event_name`), so the
# OpenClaw Pipe marks its own `chat.finished` by `source`.
PIPE_SOURCE = "openclaw-pipe"
CHAT_EVENT = "chat.finished"
# Open WebUI 0.13 publishes this once per channel member who is not looking at the channel, only while its
# `ui.enable_user_webhooks` setting is on (routers/channels.py send_notification). `data.user_id` is the
# recipient, `data.sender_id` the author; the per-channel mute is applied there, a mention beating it.
CHANNEL_EVENT = "channel.message"
# Open WebUI 0.14.0 renamed both (its events catalog). The function accepts either spelling and, for the
# payload's `kind`, which the service worker and installed devices know, always names them the old way.
RENAMED_EVENTS = {"chat.response_completed": CHAT_EVENT, "channel.message_posted": CHANNEL_EVENT}
# A channel's id in the log and in the push topic, apart from a chat's.
CHANNEL_ID_PREFIX = "channel:"
CHANNEL_DEFAULT_TITLE = "New message"   # a DM whose sender is unknown
# Push services take at most 4096 bytes per message after encryption.
MAX_PAYLOAD_BYTES = 3000
MAX_TITLE_CHARS = 120
MAX_IMAGE_URL_CHARS = 500   # NOTIFICATION_ICON / _BADGE: room left in the push for the rest
# The VAPID subject push services take (RFC 8292 section 2.1); py_vapid drops any other,
# and every send then fails with "Missing 'sub' from claims".
SUBJECT_SCHEMES = ("mailto:", "https://")
# Apple's push service (web.push.apple.com) refuses the whole token, 403 BadJwtToken, when the
# subject names no public host: localhost, *.localhost, *.local or a bare name. FCM takes them.
LOCAL_HOST = "localhost"
LOCAL_HOST_SUFFIXES = (".localhost", ".local")
LABEL_DOT = "."   # a bare name (no dot) is no public host
# Open WebUI 0.13's chat_view_state contract (models/chat_views.py PanelTab.kind): a side chat
# (/btw) sits in its parent's saved view as a tab of this kind, naming the side chat in chatId.
SIDE_TAB_KIND = "side"
# Open WebUI 0.13.5 saves it as a chat tab naming its parent (parentChatId), and rewrites a view saved
# with a side tab that way when it reads it (Tabs/tabs.ts normalizeChatTab).
CHAT_TAB_KIND = "chat"
# The parent's URL names the side chat in this query parameter: oc-push.js opens the panel on its tab.
SIDE_PARAM = "oc-side"
# Written into the user's own state (push_problem) when nothing can be sent; the page shows it.
NO_SUBJECT = ("Notifications can't be sent yet: the admin must set VAPID_SUBJECT in the Web Push "
              "function's valves (a mailto: address or an https: URL on a public host), since WEBUI_URL is not one.")
# A push service that never answers: the send is given up. A safety net for a
# hung connection, never expected to expire.
PUSH_REQUEST_TIMEOUT_S = 10
# The push service says the subscription is gone (RFC 8030 section 7.3): drop it.
GONE_STATUSES = (404, 410)
# A gone endpoint is also remembered, by fingerprint, in the user's `gone` valve: the browser may
# still hold that subscription (a push service can retire a token the browser never hears about),
# and the page then replaces it instead of saving the dead one again on every load.
# The most recent ones: a user has a few devices, each replacing its subscription now and then
# (a new profile, Open WebUI's update path), so 20 covers every one the page could still hold.
GONE_KEEP = 20
# Except a young subscription: FCM answers 404/410 for a token Chrome has just registered, then
# takes it. Measured in this repo's e2e (fresh profiles): 410 at +1, +2 and +4.5 s after the page
# saved it, the last after a push to it had gone through; procrastimate#255 saw up to ~25 s;
# reTerminal-eink-signage#11 keeps subscriptions younger than 10 min for the same reason. Dropping
# one would leave that device without notifications until its page saves it again: it is kept,
# and only a 404/410 once it is this old drops it.
YOUNG_SUBSCRIPTION_S = 600
# A notification refused that way is sent once more when the subscription is this old: past every
# offset above (FCM gives no signal that it has taken the token, only time), so the user's first
# notification after turning them on comes about this late instead of never. One resend per
# notification, no ladder: a second refusal is logged and the next notification tries again.
NEW_TOKEN_SETTLE_S = 30
MS = 1000                 # the page's `at`: Date.now(), milliseconds
FINGERPRINT_CHARS = 32    # hex digits of the endpoint's SHA-256 (web/oc-push.js computes the same)
# The notification's buttons the service worker knows (web/oc-sw.js):
# reply in the shade, mark the chat read, mute it for 8 hours.
KNOWN_ACTIONS = ("reply", "read", "mute")
# Mute writes this function's state, so it needs the function's id.
NEEDS_FUNCTION_ID = ("mute",)
# What the page script, the service worker and this function write for each user (subscriptions, mutes,
# folder_mutes, gone, push_problem, and swipe_read from 0.6.0): a key in the user's Open WebUI settings, which no
# Open WebUI page shows. They were user valves, and a function with user valves gets a valves button in the
# composer and a Controls panel entry whose save can write stale values back (ELI-442). Open WebUI 0.13's
# settings update replaces only the top-level keys it is sent, so each writer sends this one key.
STATE_KEY_PREFIX = "web_push:"
DEFAULT_KEY_FILE = os.path.join(os.environ.get("DATA_DIR", "/app/backend/data"), "web-push", "vapid_private.pem")


# What a preview leaves out of the reply, and what it unwraps.
_BLOCKS = re.compile(r"<details\b.*?</details>", re.S | re.I)
_FENCES = re.compile(r"```.*?(```|$)", re.S)
_IMAGES = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_MEDIA = re.compile(r"^\s*MEDIA:\S*\s*$", re.M)
_LINKS = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_TAGS = re.compile(r"<[^>]+>")
_LINE_MARKS = re.compile(r"^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)", re.M)
_INLINE_MARKS = re.compile(r"(\*\*|__|~~|`)")
# Open WebUI's mention markup (utils/channels.py): <@U:user-id|Label>, <@M:model-id|Label>.
_MENTION = re.compile(r"<@[A-Z]:[^|>]+(?:\|([^>]+))?>")


def snippet(text: str, limit: int) -> str:
    """The start of a reply as one line of plain text, at most `limit` characters
    (cut on a word, with an ellipsis): tool and status blocks, images and media
    lines left out, a code block as "[code]", markdown and HTML unwrapped."""
    t = _BLOCKS.sub(" ", str(text or ""))
    t = _FENCES.sub(" [code] ", t)
    t = _MEDIA.sub(" ", _IMAGES.sub(" ", t))
    t = _LINKS.sub(r"\1", t)
    t = _TAGS.sub(" ", t)
    t = _INLINE_MARKS.sub("", _LINE_MARKS.sub("", t)).replace("|", " ")
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"\s+([:.,;!?])", r"\1", t)
    if t.replace("[code]", "").strip() == "":
        return ""
    if len(t) <= limit:
        return t
    cut = t[:limit - 1]
    return (cut.rsplit(" ", 1)[0] if " " in cut else cut).rstrip(" ,;:") + "…"


def mentions_as_text(text: str) -> str:
    """Open WebUI's mention markup as "@Label" (nothing for one without a label)."""
    return _MENTION.sub(lambda m: "@" + m.group(1) if m.group(1) else "", str(text or ""))


def is_on(raw, default: bool) -> bool:
    """A stored boolean valve: Open WebUI keeps it as JSON (true/false), an older or hand
    edit may be a string; unset or unreadable is the default."""
    if isinstance(raw, bool):
        return raw
    text = str(raw or "").strip().lower()
    return {"true": True, "1": True, "on": True, "false": False, "0": False, "off": False}.get(text, default)


def parse_actions(raw: str) -> list:
    """NOTIFICATION_ACTIONS as a list: known names, in order, each once."""
    out = []
    for name in (x.strip() for x in str(raw or "").split(",")):
        if name in KNOWN_ACTIONS and name not in out:
            out.append(name)
    return out


def image_url(value: str) -> str:
    """A NOTIFICATION_ICON / NOTIFICATION_BADGE valve as the push carries it: a path on this
    site or an https: URL; anything else (a data: URL is too big for a push) is dropped."""
    value = (value or "").strip()
    ok = (value.startswith("/") and not value.startswith("//")) or value.startswith("https://")
    return value[:MAX_IMAGE_URL_CHARS] if ok and len(value) <= MAX_IMAGE_URL_CHARS else ""


def build_payload(event: dict, preview_chars: int = 0, fn: str = "", actions: list | None = None,
                  swipe_read: bool = True, icon: str = "", badge: str = "", open_chat: str = "") -> dict:
    """What the device gets: the chat's title and where to open it (`open_chat`, a side
    chat's parent, else the chat itself), the id of this function (the service worker's
    Mute writes its state), and, only with `preview_chars`, the start of the reply.
    `data.message` holds the whole reply (Open WebUI 0.13.0 and the Pipe); it is never sent whole."""
    data = event.get("data") or {}
    chat_id = str(data.get("chat_id") or "")
    title = str(data.get("title") or event.get("message") or "Reply finished")[:MAX_TITLE_CHARS]
    payload = {"v": 2, "kind": event_kind(event), "source": event.get("source"), "chat_id": chat_id,
               "message_id": data.get("message_id"), "title": title,
               "url": (f"/c/{open_chat}?{SIDE_PARAM}={chat_id}" if open_chat else f"/c/{chat_id}") if chat_id else "/"}
    if fn:
        payload["fn"] = fn
    if not swipe_read:
        payload["swipe_read"] = False
    for key, value in (("icon", image_url(icon)), ("badge", image_url(badge))):
        if value:
            payload[key] = value
    names = parse_actions(Event.Valves.model_fields["NOTIFICATION_ACTIONS"].default) if actions is None else actions
    names = [a for a in names if fn or a not in NEEDS_FUNCTION_ID]
    if chat_id and names:
        payload["actions"] = names
    if preview_chars > 0:
        body = snippet(data.get("message") or "", preview_chars)
        if body:
            payload["body"] = body
    return payload


def build_channel_payload(event: dict, preview_chars: int = 0, fn: str = "", sender_name: str = "",
                          actions: list | None = None, icon: str = "", badge: str = "") -> dict:
    """What the device gets for a channel message: the channel's name (`#name`), or the sender's name
    for a DM (a DM has no name), where to open it, and, only with `preview_chars`, the start of the text.
    No `chat_id`: reply, read and mute act on a chat, so it carries no buttons (`actions` is accepted
    only so the two builders take the same call)."""
    data = event.get("data") or {}
    channel_id = str(data.get("channel_id") or "")
    name = str(data.get("title") or "")
    title = (f"#{name}" if name else sender_name or CHANNEL_DEFAULT_TITLE)[:MAX_TITLE_CHARS]
    payload = {"v": 2, "kind": event_kind(event), "source": event.get("source"), "channel_id": channel_id,
               "message_id": data.get("message_id"), "title": title,
               "url": "/channels/" + quote(channel_id, safe="")}
    if fn:
        payload["fn"] = fn
    for key, value in (("icon", image_url(icon)), ("badge", image_url(badge))):
        if value:
            payload[key] = value
    if preview_chars > 0:
        body = snippet(mentions_as_text(data.get("content") or ""), preview_chars)
        if body:
            payload["body"] = body
    return payload


def encode_payload(payload: dict) -> str:
    """JSON within MAX_PAYLOAD_BYTES: the preview is shortened first, then the title."""
    def dump(p):
        return json.dumps(p, separators=(",", ":"), ensure_ascii=False)
    body = dump(payload)
    while len(body.encode()) > MAX_PAYLOAD_BYTES and payload.get("body"):
        over = len(body.encode()) - MAX_PAYLOAD_BYTES
        # Each character is 1 to 4 bytes: drop at least what is over, in characters.
        keep = max(0, len(payload["body"]) - 1 - over // 2 - 1)
        payload = {**payload, "body": snippet(payload["body"].rstrip("…"), keep) if keep > 20 else ""}
        if not payload["body"]:
            payload.pop("body")
        body = dump(payload)
    if len(body.encode()) > MAX_PAYLOAD_BYTES:
        body = dump({**payload, "title": payload["title"][:40]})
    return body


def active_mutes(raw, now: float | None = None) -> dict:
    """A mutes state field, {id: until} in epoch seconds with 0 for always, as
    the entries still in effect. Anything unreadable mutes nothing."""
    try:
        mutes = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    if not isinstance(mutes, dict):
        return {}
    now = time.time() if now is None else now
    return {k: v for k, v in mutes.items()
            if not isinstance(v, bool) and isinstance(v, (int, float)) and (v == 0 or v > now)}


def is_muted(raw, chat_id: str, now: float | None = None) -> bool:
    """`mutes` state field: {chat_id: until}."""
    return chat_id in active_mutes(raw, now)


def muted_folder(raw, folder_id, parent_by_id: dict, now: float | None = None):
    """`folder_mutes` state field: {folder_id: until}. The muted folder that
    holds `folder_id` (itself or a folder above it), or None."""
    mutes = active_mutes(raw, now)
    seen = set()
    while mutes and folder_id and folder_id not in seen:
        if folder_id in mutes:
            return folder_id
        seen.add(folder_id)
        folder_id = parent_by_id.get(folder_id)
    return None


def topic_for(chat_id: str) -> str:
    """RFC 8030 Topic (at most 32 base64url characters): a newer push for the
    same chat replaces one the push service still holds."""
    return base64.urlsafe_b64encode(hashlib.sha256(chat_id.encode()).digest()[:24]).decode().rstrip("=")


def channel_topic(channel_id: str) -> str:
    """The Topic of a channel's push: its own space, so a chat that has the same id never replaces it."""
    return topic_for(CHANNEL_ID_PREFIX + channel_id)


def subject_problem(v: str) -> str:
    """Why `v` can't be the VAPID subject; "" when it can."""
    if not v.startswith(SUBJECT_SCHEMES):
        return "must be a mailto: address or an https: URL"
    host = v.split("?")[0].split("@")[-1] if v.startswith("mailto:") else (urlsplit(v).hostname or "")
    host = host.lower().rstrip(LABEL_DOT)
    if host == LOCAL_HOST or host.endswith(LOCAL_HOST_SUFFIXES) or LABEL_DOT not in host:
        return "must name a public host (Apple refuses localhost, .local and bare names)"
    return ""


def state_key(fid: str) -> str:
    return STATE_KEY_PREFIX + fid


def merge_state(settings, legacy, fid: str) -> dict:
    """The function's state for one user: its key in the user's settings over what 0.6.0 kept in its user
    valves, field by field, so a device that has not written since the update still counts."""
    own = (settings or {}).get(state_key(fid))
    return {**(legacy if isinstance(legacy, dict) else {}), **(own if isinstance(own, dict) else {})}


def settings_dict(user) -> dict:
    raw = getattr(user, "settings", None) if user else None
    if raw is None:
        return {}
    return raw.model_dump() if hasattr(raw, "model_dump") else dict(raw)


def parse_subscriptions(raw) -> list:
    try:
        subs = json.loads(raw or "[]") if isinstance(raw, str) else (raw or [])
    except ValueError:
        return []
    return [s for s in subs if isinstance(s, dict) and s.get("endpoint") and (s.get("keys") or {}).get("p256dh")]


def _side_tab_of(tab: dict, chat_id: str, parent: str) -> bool:
    """Whether a tab of the parent's saved view is the side chat's: a side tab (0.13.0) or a chat tab
    naming the parent (0.13.5). A chat tab naming no parent (a fork opened beside it) is not."""
    if tab.get("chatId") != chat_id:
        return False
    return tab.get("kind") == SIDE_TAB_KIND or (tab.get("kind") == CHAT_TAB_KIND and tab.get("parentChatId") == parent)


def event_kind(event: dict) -> str:
    """The event's name as `CHAT_EVENT` / `CHANNEL_EVENT`, whichever Open WebUI spelled it."""
    name = event.get("event")
    return RENAMED_EVENTS.get(name, name)


def should_send(event: dict, pipe_prefixes: list, channel_push: bool = True) -> bool:
    """`chat.finished` and, while `channel_push` is on (valve CHANNEL_PUSH), `channel.message` (0.14.0 names
    them `chat.response_completed` and `channel.message_posted`; both are accepted). For an
    OpenClaw model, only the Pipe's own `chat.finished`: Open WebUI's fires when the chat request
    ends, which for a reply the Pipe handed over is before the reply does, and the Pipe publishes
    every reply once it is saved (valve PUBLISH_CHAT_FINISHED)."""
    if event_kind(event) == CHANNEL_EVENT:
        return channel_push
    if event_kind(event) != CHAT_EVENT:
        return False
    model_id = str((event.get("data") or {}).get("model_id") or "")
    if any(model_id.startswith(p) for p in pipe_prefixes):
        return event.get("source") == PIPE_SOURCE
    return True


class Event:
    class Valves(BaseModel):
        VAPID_PRIVATE_KEY_FILE: str = Field(
            default=DEFAULT_KEY_FILE,
            description="Path, inside the Open WebUI container, of the VAPID private key (PEM). "
                        "Kept in a file because valves are stored unencrypted by default.")
        VAPID_SUBJECT: str = Field(
            default="",
            description="Contact the push services may use: a mailto: address or an https: URL. Empty: "
                        "Open WebUI's WEBUI_URL, which must then be https (otherwise nothing is sent).")
        TTL_SECONDS: int = Field(
            default=3600, ge=0,
            description="How long a push service keeps a notification for a device that is offline.")
        URGENCY: str = Field(
            default="normal",
            description="RFC 8030 Urgency: very-low, low, normal or high.")
        PIPE_MODEL_PREFIXES: str = Field(
            default="openclaw_gateway.",
            description="Comma list of model id prefixes whose replies come from the OpenClaw Pipe "
                        "(its function id plus a dot). For these, only the Pipe's own "
                        "'chat.finished' is sent. Turn on the Pipe's PUBLISH_CHAT_FINISHED.")
        NOTIFICATION_ACTIONS: str = Field(
            default="reply,mute",
            description="The notification's buttons, in order: reply (a text field in the "
                        "notification, sent as your message), read (marks the chat read), mute "
                        "(this chat, 8 hours). Android Chrome shows the first two; iOS shows none.")
        NOTIFICATION_ICON: str = Field(
            default="",
            description="The picture beside the notification's text: a path on this site "
                        "(/static/...) or an https: URL. Empty: Open WebUI's own app icon.")
        NOTIFICATION_BADGE: str = Field(
            default="",
            description="Android's small icon (status bar): drawn from the picture's transparency "
                        "only, so a white shape on a transparent background. A path on this site "
                        "or an https: URL. Empty: the browser's own.")
        PREVIEW_CHARS: int = Field(
            default=0, ge=0, le=2000,
            description="Show the start of the reply (plain text, at most this many characters) "
                        "in the notification. 0: off, the body says 'New reply'. The text shows on "
                        "the lock screen and in the notification shade of every subscribed device.")

        CHANNEL_PUSH: bool = Field(
            default=True,
            description="Also notify for a channel message: a DM, an @mention, a message in a group "
                        "channel you are in. Open WebUI's own per-channel mute applies (a mention still "
                        "comes through). The kill switch: off sends none. Needs Open WebUI's admin "
                        "setting ui.enable_user_webhooks on, which is what makes it publish channel events.")
        CHANNEL_PREVIEW_CHARS: int = Field(
            default=0, ge=0, le=2000,
            description="Show the start of a channel message (plain text, at most this many characters) "
                        "in the notification. 0: off, the body says 'New message'. The text shows on "
                        "the lock screen of every subscribed device.")
        SWIPE_READ: bool = Field(
            default=True,
            description="A notification swiped away marks its chat read (Android Chrome; 'Clear all' marks "
                        "every chat in it read). Off: a swipe only hides it, for every user.")

        @field_validator("VAPID_SUBJECT")
        @classmethod
        def _usable_subject(cls, v: str) -> str:
            """Refused when the admin saves it (Open WebUI shows the error): push services take only these."""
            v = (v or "").strip()
            if v and (problem := subject_problem(v)):
                raise ValueError(f"VAPID_SUBJECT {problem} (for example mailto:admin@example.com), not {v!r}")
            return v

    def __init__(self):
        self.valves = self.Valves()
        self._subject_logged = False   # the missing subject's error, once per load of the function
        self._pending = set()          # notifications to send again (_resend)

    async def event(self, event: dict, __id__: str = "", **kwargs):
        prefixes = [p.strip() for p in self.valves.PIPE_MODEL_PREFIXES.split(",") if p.strip()]
        if not should_send(event, prefixes, self.valves.CHANNEL_PUSH):
            return
        data = event.get("data") or {}
        user_id = data.get("user_id") or (event.get("actor") or {}).get("id")
        if not user_id:
            return
        channel = event_kind(event) == CHANNEL_EVENT
        if channel and (not data.get("channel_id") or user_id == data.get("sender_id")):
            return
        if channel and not await self._is_member(str(data["channel_id"]), user_id):
            return
        from open_webui.models.functions import Functions

        fid = __id__ or "openclaw_web_push"
        state = await self._state(Functions, fid, user_id)
        subs = parse_subscriptions(state.get("subscriptions"))
        if not subs:
            return
        chat_id = CHANNEL_ID_PREFIX + str(data.get("channel_id")) if channel else str(data.get("chat_id") or "")
        chat = None
        if not channel:   # a channel's mute is Open WebUI's: it does not publish for a muted member
            # Before anything is encrypted or sent: a muted chat sends nothing, to any device.
            if is_muted(state.get("mutes"), chat_id):
                log.info("web push: chat is muted, nothing sent chat_id=%s", chat_id)
                return
            chat = await self._chat(chat_id)
            folder = await self._muted_folder(state.get("folder_mutes"), chat, user_id)
            if folder:
                log.info("web push: folder %s is muted, nothing sent chat_id=%s", folder[:8], chat_id)
                return
        key = self._private_key()
        if key is None:
            return
        subject = await self._subject()
        # Said where the user sees it (the page shows push_problem), and cleared once it can send.
        problem = "" if subject else NO_SUBJECT
        if (state.get("push_problem") or "") != problem:
            await self._write_state(Functions, fid, user_id, {"push_problem": problem})
        if not subject:
            log.info("web push: no VAPID subject, nothing sent chat_id=%s", chat_id)
            return
        if channel:
            body = encode_payload(build_channel_payload(
                event, self.valves.CHANNEL_PREVIEW_CHARS, fid, await self._dm_sender(data),
                icon=self.valves.NOTIFICATION_ICON, badge=self.valves.NOTIFICATION_BADGE))
            topic = channel_topic(str(data["channel_id"]))
        else:
            body = encode_payload(build_payload(event, self.valves.PREVIEW_CHARS, fid,
                                                parse_actions(self.valves.NOTIFICATION_ACTIONS),
                                                swipe_read=self.valves.SWIPE_READ and is_on(state.get("swipe_read"), True),
                                                icon=self.valves.NOTIFICATION_ICON, badge=self.valves.NOTIFICATION_BADGE,
                                                open_chat=await self._side_chat_parent(chat, user_id)))
            topic = topic_for(chat_id)
        early = []
        gone = await asyncio.to_thread(self.send_all, subs, body, topic, key, subject, chat_id, early)
        if gone:
            await self._drop(Functions, fid, user_id, gone)
        if early:
            task = asyncio.create_task(self._resend(early, body, topic, key, subject, chat_id))
            self._pending.add(task)   # held until done: the loop keeps only weak references
            task.add_done_callback(self._pending.discard)

    @staticmethod
    async def _is_member(channel_id: str, user_id: str) -> bool:
        """Defence in depth: Open WebUI publishes a channel message per member, and a push names the channel
        (or the sender) on a lock screen, so the function checks once more. A check that cannot be made
        sends nothing."""
        from open_webui.models.channels import Channels

        try:
            member = await Channels.get_member_by_channel_and_user_id(channel_id, user_id)
        except Exception as ex:
            log.warning("web push: cannot read the channel membership, nothing sent chat_id=%s%s: %r",
                        CHANNEL_ID_PREFIX, channel_id, ex)
            return False
        if member is None:
            log.info("web push: recipient is not a member, nothing sent chat_id=%s%s", CHANNEL_ID_PREFIX, channel_id)
        return member is not None

    @staticmethod
    async def _dm_sender(data: dict) -> str:
        """The sender's name for a DM, which has no name of its own (`title` is empty); "" otherwise."""
        if data.get("title"):
            return ""
        from open_webui.models.users import Users

        sender = await Users.get_user_by_id(str(data.get("sender_id") or ""))
        return str(getattr(sender, "name", "") or "")

    @staticmethod
    async def _state(Functions, fid: str, user_id: str) -> dict:
        """The user's state: their settings' key for this function over the 0.6.0 user valves. A failed read
        raises: the caller sends nothing rather than act on, or write over, a state it could not read."""
        from open_webui.models.users import Users

        legacy = await Functions.get_user_valves_by_id_and_user_id(fid, user_id)
        return merge_state(settings_dict(await Users.get_user_by_id(user_id)), legacy, fid)

    async def _write_state(self, Functions, fid: str, user_id: str, change: dict) -> None:
        """Read the state again, change these fields, write it under its key. The first write copies every
        field of the 0.6.0 user valves along (the migration); nothing else in the user's settings is sent."""
        from open_webui.models.users import Users

        state = await self._state(Functions, fid, user_id)
        await Users.update_user_settings_by_id(user_id, {state_key(fid): {**state, **change}})

    async def _resend(self, subs: list, body: str, topic: str, key: bytes, subject: str, chat_id: str) -> None:
        """Once, when the youngest of these just-saved subscriptions is NEW_TOKEN_SETTLE_S old. A second
        refusal is only logged (send_all without `early`): the next notification tries again."""
        youngest = max((s.get("at") or 0) / MS for s in subs)
        await asyncio.sleep(max(0.0, youngest + NEW_TOKEN_SETTLE_S - time.time()))
        log.info("web push: sending again to %d just-saved subscription(s) chat_id=%s", len(subs), chat_id)
        await asyncio.to_thread(self.send_all, subs, body, topic, key, subject, chat_id)

    @staticmethod
    async def _chat(chat_id: str):
        if not chat_id:
            return None
        from open_webui.models.chats import Chats

        return await Chats.get_chat_by_id(chat_id)

    @staticmethod
    async def _side_chat_parent(chat, user_id: str) -> str:
        """The parent of an Open WebUI 0.13 side chat (/btw), or "". A side chat is a chat of its own
        whose JSON names the parent (`originalChatId`) and which sits as a side tab in the user's saved
        view of the parent; opening the parent shows it in the panel. A fork or a clone also names
        an `originalChatId`, but no side tab of its parent holds it, so it opens itself."""
        parent = str(((chat and chat.chat) or {}).get("originalChatId") or "")
        if not parent:
            return ""
        from open_webui.internal.db import get_async_db
        from open_webui.models.chat_views import ChatViewStates

        async with get_async_db() as db:
            view = await ChatViewStates.get(user_id, parent, db) or {}
        tabs = (view.get("panels") or {}).get("tabs") or []
        return parent if any(_side_tab_of(t, chat.id, parent) for t in tabs) else ""

    @staticmethod
    async def _muted_folder(raw, chat, user_id: str):
        """The muted folder that holds the chat, or None. Reads the user's
        folders only while a folder mute is in effect."""
        if not chat or not active_mutes(raw):
            return None
        from open_webui.models.folders import Folders

        if not chat.folder_id:
            return None
        parents = {f.id: f.parent_id for f in await Folders.get_folders_by_user_id(user_id)}
        return muted_folder(raw, chat.folder_id, parents)

    def _private_key(self):
        path = self.valves.VAPID_PRIVATE_KEY_FILE
        try:
            with open(path, "rb") as f:
                return f.read()
        except OSError as ex:
            log.error("web push: cannot read the VAPID key %s: %s", path, ex)
            return None

    async def _subject(self) -> str:
        """VAPID_SUBJECT (the valve refuses any other), else Open WebUI's WEBUI_URL when it is an https URL
        on a public host. Neither: "", and nothing can be sent."""
        if self.valves.VAPID_SUBJECT:
            return self.valves.VAPID_SUBJECT
        try:
            from open_webui.models.config import Config
            url = (await Config.get("webui.url") or "").rstrip("/")
        except Exception:
            url = ""
        problem = subject_problem(url)
        if not problem:
            return url
        if not self._subject_logged:
            self._subject_logged = True
            log.error("web push: nothing can be sent: VAPID_SUBJECT is empty and WEBUI_URL %r %s. "
                      "Set VAPID_SUBJECT (a mailto: address or an https: URL on a public host) in the "
                      "function's valves.", url, problem)
        return ""

    def send_all(self, subs: list, body: str, topic: str, key: bytes, subject: str, chat_id: str,
                 early: list | None = None) -> set:
        """Send `body` to each subscription; returns the endpoints the push
        service says are gone. `key`: the VAPID private key, PEM. Each line
        ends with `chat_id=<id>`, which central logs index (ELI-368). `early`:
        collects the just-saved subscriptions that were refused (sent again later)."""
        from py_vapid import Vapid
        from pywebpush import WebPushException, webpush

        try:
            vapid = Vapid.from_pem(key)
        except Exception as ex:
            log.error("web push: the VAPID key file is not a PEM private key: %r", ex)
            return set()
        gone = set()
        for sub in subs:
            info = {"endpoint": sub["endpoint"], "keys": sub["keys"]}
            try:
                webpush(subscription_info=info, data=body, vapid_private_key=vapid,
                        vapid_claims={"sub": subject}, ttl=self.valves.TTL_SECONDS,
                        headers={"Urgency": self.valves.URGENCY, "Topic": topic},
                        content_encoding="aes128gcm", timeout=PUSH_REQUEST_TIMEOUT_S)
                log.info("web push: sent to %s chat_id=%s", _host(sub), chat_id)
            except WebPushException as ex:
                status = getattr(ex.response, "status_code", None)
                age = time.time() - (sub.get("at") or 0) / MS
                if status in GONE_STATUSES and age < YOUNG_SUBSCRIPTION_S:
                    log.warning("web push: %s answered %s for a subscription saved %d s ago: kept (a new token "
                                "is not taken everywhere at once)%s chat_id=%s", _host(sub), status, age,
                                ", sent again later" if early is not None else "", chat_id)
                    if early is not None:
                        early.append(sub)
                elif status in GONE_STATUSES:
                    gone.add(sub["endpoint"])
                    log.info("web push: subscription gone (%s), dropping %s chat_id=%s", status, _host(sub), chat_id)
                else:
                    log.warning("web push: %s answered %s: %s chat_id=%s", _host(sub), status, str(ex)[:200], chat_id)
            except Exception as ex:
                log.warning("web push: sending to %s failed: %r chat_id=%s", _host(sub), ex, chat_id)
        return gone

    async def _drop(self, Functions, fid: str, user_id: str, gone: set) -> None:
        # Read again: a device may have saved its subscription meanwhile.
        state = await self._state(Functions, fid, user_id)
        subs = parse_subscriptions(state.get("subscriptions"))
        keep = [s for s in subs if s["endpoint"] not in gone]
        prints = parse_list(state.get("gone"))
        new = [fingerprint(e) for e in sorted(gone) if fingerprint(e) not in prints]
        if len(keep) != len(subs) or new:
            await self._write_state(Functions, fid, user_id, {
                "subscriptions": json.dumps(keep), "gone": json.dumps((prints + new)[-GONE_KEEP:])})


def fingerprint(endpoint: str) -> str:
    """The endpoint as the page compares it, without storing the token itself once more."""
    return hashlib.sha256(endpoint.encode()).hexdigest()[:FINGERPRINT_CHARS]


def parse_list(raw) -> list:
    try:
        v = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return [x for x in v if isinstance(x, str)] if isinstance(v, list) else []


def _host(sub: dict) -> str:
    return str(sub.get("endpoint", "")).split("/")[2:3][0] if "//" in str(sub.get("endpoint", "")) else "?"
