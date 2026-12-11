"""External execution node support (AgentKind.external).

An external node is a Flow agent whose tasks are executed OUTSIDE the local
agent stack: a human (WebUI todo card), an arbitrary developer system
(webhook), or a remote ClawsomeFlow instance (delegate). External nodes never
spawn a local process and own no worktree/branch; they participate in the DAG
purely through ClawTeam task state. The completion contract mirrors what a
regular worker does itself:

1. ``mailbox_send(from_agent=<node>, to=<leader>, "task <id> done: <summary>")``
   so downstream dispatch prompts pick the result up via the existing
   strict ``(from_agent, task_id)`` upstream-output matching, then
2. ``task_update(<clawteam id>, status=completed, force=True)`` so ClawTeam
   unblocks the dependents and the controller mirrors the state next tick.

────────────────────────────────────────────────────────────────────────
Stable wire protocol (``schemaVersion: 2``) — treat as a public contract.
Add optional fields freely; never rename/remove required keys without a
new schemaVersion. Integrators should ignore unknown fields.

**ClawsomeFlow is an OUTBOUND-ONLY client.** Like any ordinary consumer of a
remote service, it never asks the executor to reach back into it — so an
integrator needs no address, port, tunnel or firewall hole on our side, and we
need no configuration about ourselves. A result arrives one of exactly two
ways, both driven by us: the dispatch response carries it, or we poll for it.
(v1's reverse-push ``callbackUrl`` is gone; see "Legacy receipt" at the end.)
────────────────────────────────────────────────────────────────────────

**A. Webhook dispatch** — ClawsomeFlow → your endpoint (POST JSON)::

    {
      "schemaVersion": 2,
      "event": "external_task_dispatch",
      "runId", "taskId", "agentId", "channel": "webhook",
      "subject", "description", "outputRequirement",
      "upstreamOutputs": [{"taskId","subject","fromAgent","summary"}],
      "taskToken": "<one-time token identifying THIS attempt>",
      "reply": { ...self-describing contract, see B... }
    }

**B. How you return the result** — two shapes, your choice per task::

    # B1. Finished already (fast work): answer the dispatch POST itself.
    200 {"status": "success"|"failed", "summary": "<text>"}

    # B2. Long-running: accept it, we will ask you later.
    202 {"status": "accepted",
         "poll": {"url": "https://you/jobs/123"}}   # url optional

    # …then, on our schedule (outbound GET — interval is ours, not yours):
    GET <poll.url, else the dispatch endpoint + ?runId=&taskId=>
    Authorization: Bearer <taskToken>
    → 200 {"status": "running"}                       # keep waiting
    → 200 {"status": "success", "summary": "<text>"}   # done
    → 200 {"status": "failed",  "summary": "<reason>"} # blocked/failed

Answer the dispatch POST within ``_OUTBOUND_TIMEOUT_SEC`` or use B2. A non-2xx
dispatch response = dispatch failure: the run PAUSES, and the user's 继续执行
re-dispatches with a FRESH token. Status vocabulary is matched tolerantly
(``succeeded``/``done``/``error``/``pending``… all understood).

**C. Remote ClawsomeFlow delegate** — origin → peer::

    POST {peer}/api/external/delegate
    Authorization: Bearer <pair-secret>
    {"flowId", "inputs"?, "sourceRunId"?, "sourceTaskId"?}
    → 202 {"id": <remoteRunId>, "status", "teamName"}

    No instructions are sent: the peer runs the Flow on its own goal and task
    descriptions. ``inputs`` may only fill the peer Flow's declared param
    fields — the peer drops any other key, and ignores a legacy origin's
    ``runtimePrompt``.

**D. Delegated run result** — origin polls peer (same B2 rhythm)::

    GET {peer}/api/external/delegated-runs/{remoteRunId}
    Authorization: Bearer <pair-secret>
    → {"status": "running"|"success"|"failed", "summary": "<leader report>"}

So delegation also works with the origin behind NAT — nothing has to reach it.

**Token scheme** (one-time, signed, stateless verify):

    taskToken = "{nonce}.{HMAC-SHA256(internal_token_secret,
                                      'csflow-external:{run_id}:{task_id}:{nonce}')}"

The currently-valid nonce is whatever the latest ``external_task_dispatched``
RunEvent for that (run, task) carries — a retry re-dispatches with a fresh
token, invalidating older ones. It identifies one attempt of one task and is
deliberately independent from the global ``api_token``.

**Legacy receipt (deprecated, still honoured)**: ``POST /api/external/tasks/
{runId}/{taskId}/complete`` with ``Authorization: Bearer <taskToken>`` and the
B1 body. v1 integrations that push their result keep working when they can
reach this instance; nothing in v2 depends on it, and the WebUI human channel
uses its own same-origin endpoint. Likewise a v1 origin that still sends
``callbackUrl``/``callbackToken`` to ``/api/external/delegate`` is served by
:func:`prepare_delegate_callback` (storage ``run_update`` hook + daemon
thread) exactly as before.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import secrets
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from typing import TYPE_CHECKING, Any

from app.config import Config, load_config
from app.logging_setup import get_logger
from app.models import (
    TERMINAL_RUN_STATUSES,
    ExternalChannel,
    FlowAgent,
    RunStatus,
    iso_utc,
)
from app.scheduler.run_metadata import (
    EXTERNAL_CALLBACK_KEY,
    EXTERNAL_CALLBACK_SENT_KEY,
)
from app.services.run_report import extract_leader_report

if TYPE_CHECKING:  # pragma: no cover — typing only
    from app.models import FlowRun, RunEvent
    from app.storage import StorageBackend

logger = get_logger("external_tasks")

# RunEvent types (UI + verification both read these — on-disk contract).
EXTERNAL_TASK_DISPATCHED_EVENT = "external_task_dispatched"
EXTERNAL_TASK_COMPLETED_EVENT = "external_task_completed"
EXTERNAL_DELEGATE_ACCEPTED_EVENT = "external_delegate_accepted"
#: Written right AFTER a successful outbound, carrying what the executor
#: answered: either the finished result (dispatch-response mode) or how to poll
#: it. Keyed by the dispatch nonce, so it is re-derivable after a restart —
#: which is what makes polling survive pause/resume with no extra state.
EXTERNAL_TASK_ACCEPTED_EVENT = "external_task_accepted"
#: What polling a waiting webhook / remote_csflow executor currently shows,
#: emitted only when it changes. A UI signal, never a failure: an external wait
#: has no timeout, so this is how the user tells "the remote is legitimately
#: waiting (e.g. paused)" from "we cannot reach it" before deciding to end it.
EXTERNAL_TASK_POLL_STATUS_EVENT = "external_task_poll_status"

_TICKET_CONTEXT = "csflow-external"
#: Public wire-protocol version stamped on every outbound external package.
#: Bump only when making a breaking change; keep additive changes on the same
#: version (unknown fields must be ignored by receivers).
EXTERNAL_SCHEMA_VERSION = 2
_EVENT_SCAN_LIMIT = 5000
_OUTBOUND_TIMEOUT_SEC = 15.0
#: Ceiling for a human-channel ``dispatch_command`` delivery script. Delivery
#: is a notification-scale action (post to IM / ticket system), NOT agent work
#: — a hung script must fail the dispatch (→ pause) rather than stall the tick.
DISPATCH_COMMAND_TIMEOUT_SEC = 120.0
#: Result polling (outbound GET). Interval is fixed by the scheduler — partners
#: only tell us WHERE to poll (``poll.url``), not how often.
_POLL_TIMEOUT_SEC = 10.0
EXTERNAL_SCHEDULER_POLL_INTERVAL_SEC = 1.0
#: Backoff applied when a poll itself fails (network error / non-2xx). Poll
#: failures are never a task failure (external waits have no timeout); a streak
#: lasting :data:`POLL_ERROR_WARN_AFTER_SEC` is surfaced to the user instead.
_POLL_ERROR_INTERVAL_SEC = 60.0
POLL_ERROR_WARN_AFTER_SEC = 600.0
_CALLBACK_ATTEMPTS = 3
_CALLBACK_RETRY_DELAY_SEC = 5.0

#: Run terminal statuses that map to a "success" delegate callback.
#: Terminal statuses reported to a delegating origin as ``success``. Shared with
#: ``api/external.delegated_run_status`` so push (legacy) and poll agree.
DELEGATE_SUCCESS_STATUSES = frozenset({
    RunStatus.completed,
    RunStatus.completed_with_conflicts,
})


class ExternalTaskError(Exception):
    """Business error surfaced by the /api/external endpoints."""

    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status_code = status_code


# ──────────────────────────────────────────────────────────────────────
# Ticket mint / verify (stateless HMAC, secret = internal_token_secret)
# ──────────────────────────────────────────────────────────────────────


def _secret(config: Config | None = None) -> bytes:
    cfg = config or load_config()
    secret = getattr(cfg, "internal_token_secret", None)
    if not secret:
        # Same fallback contract as app.integrations.internal_token._secret.
        secret = f"csflow:{cfg.default_user}:fallback-secret"
    return secret.encode("utf-8") if isinstance(secret, str) else secret


def _sign(run_id: str, task_id: str, nonce: str, config: Config | None = None) -> str:
    msg = f"{_TICKET_CONTEXT}:{run_id}:{task_id}:{nonce}".encode()
    return hmac.new(_secret(config), msg, sha256).hexdigest()


def mint_ticket(
    run_id: str, task_id: str, nonce: str, *, config: Config | None = None,
) -> str:
    """One-time receipt credential for (run, task, dispatch attempt)."""
    return f"{nonce}.{_sign(run_id, task_id, nonce, config)}"


def verify_ticket(
    token: str, *, run_id: str, task_id: str, config: Config | None = None,
) -> str:
    """Verify *token* and return its nonce. Raises :class:`ExternalTaskError`."""
    raw = (token or "").strip()
    if "." not in raw:
        raise ExternalTaskError(
            "EXTERNAL_TICKET_INVALID", "malformed ticket", status_code=401,
        )
    nonce, sig = raw.rsplit(".", 1)
    expected = _sign(run_id, task_id, nonce, config)
    if not nonce or not hmac.compare_digest(expected, sig):
        raise ExternalTaskError(
            "EXTERNAL_TICKET_INVALID", "bad ticket signature", status_code=401,
        )
    return nonce


# ──────────────────────────────────────────────────────────────────────
# Event bookkeeping helpers
# ──────────────────────────────────────────────────────────────────────


def _scan_events(storage: StorageBackend, run_id: str) -> list[RunEvent]:
    return storage.event_list(run_id=run_id, limit=_EVENT_SCAN_LIMIT)


def latest_dispatch_event(
    storage: StorageBackend, *, run_id: str, task_id: str,
) -> RunEvent | None:
    """Latest ``external_task_dispatched`` event for (run, task), if any."""
    for ev in reversed(_scan_events(storage, run_id)):
        if ev.type == EXTERNAL_TASK_DISPATCHED_EVENT and ev.task_id == task_id:
            return ev
    return None


def latest_accepted_event(
    storage: StorageBackend, *, run_id: str, task_id: str, nonce: str,
) -> RunEvent | None:
    """The ``external_task_accepted`` event of THIS dispatch attempt, if any.

    Carries the executor's answer to the dispatch POST (finished result, or how
    to poll). A stale attempt's event has a different nonce and is ignored.
    """
    for ev in reversed(_scan_events(storage, run_id)):
        if (
            ev.type == EXTERNAL_TASK_ACCEPTED_EVENT
            and ev.task_id == task_id
            and (ev.payload or {}).get("nonce") == nonce
        ):
            return ev
    return None


def find_completion_event(
    storage: StorageBackend, *, run_id: str, task_id: str, nonce: str,
) -> RunEvent | None:
    """Completion event already recorded for this dispatch attempt (idempotency)."""
    for ev in reversed(_scan_events(storage, run_id)):
        if (
            ev.type == EXTERNAL_TASK_COMPLETED_EVENT
            and ev.task_id == task_id
            and (ev.payload or {}).get("nonce") == nonce
        ):
            return ev
    return None


# ──────────────────────────────────────────────────────────────────────
# Dispatch (called by the scheduler's ExternalNodeSession)
# ──────────────────────────────────────────────────────────────────────


def _split_host_port(url: str) -> tuple[str, int] | None:
    """``(host, port)`` of an absolute http(s) URL, or None when unusable."""
    from urllib.parse import urlsplit

    try:
        parts = urlsplit((url or "").strip())
        host = (parts.hostname or "").strip().lower()
        if not host:
            return None
        return host, int(parts.port or (443 if parts.scheme == "https" else 80))
    except Exception:
        return None


def _host_is_loopback(host: str) -> bool:
    """True for a host only reachable from this machine (or an empty host)."""
    import ipaddress

    candidate = (host or "").strip().lower()
    if candidate in ("", "localhost", "localhost.localdomain"):
        return True
    try:
        return ipaddress.ip_address(candidate).is_loopback
    except ValueError:
        return False  # a real hostname — assume it names some other machine


def resolve_external_callback_base_url(config: Config | None = None) -> str:
    """Absolute base URL for LINKS to this instance (not part of the protocol).

    The v2 external protocol is outbound-only, so no executor is ever told an
    address of ours. What remains are two uses where a URL pointing at this
    instance is genuinely needed: the ``runUrl`` in a chat notification a human
    clicks, and rewriting the callback URL a *pre-v2 origin* sent us for a
    delegated run.

    Deliberately NOT derived from the network: the operator declares the
    address (``csflow external callback-url`` / ``Config.external_callback_base_url``)
    and we take it literally; unset means ``http://127.0.0.1:{csflow_port}``.
    ClawsomeFlow does not probe routes or guess which of its addresses is
    reachable — a wrong guess is a silent failure, while a wrong setting is
    something the operator can see and fix (a VPN default route, for one, makes
    any such guess actively wrong).

    The single exception is a *poisoned* value: SSH-tunnel Host pollution
    historically wrote ``http://127.0.0.1:<forwarded-port>`` (not the real
    listen port) into config, which makes even same-host peers get Connection
    refused. Such a value is discarded in favour of the loopback default.
    """
    cfg = config or load_config()
    port = int(getattr(cfg, "csflow_port", 17017) or 17017)
    fallback = f"http://127.0.0.1:{port}"
    configured = (getattr(cfg, "external_callback_base_url", None) or "").strip().rstrip("/")
    if not configured:
        return fallback
    parsed = _split_host_port(configured)
    if parsed is None:
        return fallback
    if _host_is_loopback(parsed[0]) and parsed[1] != port:
        return fallback
    return configured


def sanitize_external_callback_base_url(config: Config | None = None) -> Config:
    """Clear a poisoned loopback callback base from config (upgrade / doctor).

    Returns the (possibly updated) config. Idempotent.
    """
    from app.config import save_config

    cfg = config or load_config()
    configured = (getattr(cfg, "external_callback_base_url", None) or "").strip()
    if not configured:
        return cfg
    resolved = resolve_external_callback_base_url(cfg)
    # If resolution discarded the configured value, persist the cleanup.
    if configured.rstrip("/") != resolved.rstrip("/") and resolved.startswith(
        "http://127.0.0.1:"
    ):
        updated = cfg.model_copy(update={"external_callback_base_url": None})
        save_config(updated)
        return updated
    return cfg


def resolve_reply_base_url(ext: Any, config: Config | None = None) -> str:
    """Base origin for this node's human reply-form links.

    Three-level fallback: the node's own ``reply_base_url`` (typed in the Flow
    editor next to the task — "this step goes to someone on the outside") →
    the instance-wide ``Config.external_callback_base_url`` → the loopback
    default. Loopback means "no shareable link": the reply form still works
    from this machine, but notifications/UI won't advertise it (see
    :func:`reply_base_is_shareable`).
    """
    node_base = str(getattr(ext, "reply_base_url", None) or "").strip().rstrip("/")
    if node_base:
        return node_base
    return resolve_external_callback_base_url(config)


def reply_base_is_shareable(base_url: str) -> bool:
    """True when *base_url* plausibly works for someone who is NOT on this box."""
    parsed = _split_host_port(base_url)
    if parsed is None:
        return False
    return not _host_is_loopback(parsed[0])


def build_reply_url(
    *, base_url: str, run_id: str, task_id: str, ticket: str,
) -> str:
    """Public reply-form URL for one dispatch attempt (ticket carries auth)."""
    from urllib.parse import quote

    return (
        f"{base_url.rstrip('/')}/api/external/reply/"
        f"{quote(run_id, safe='')}/{quote(task_id, safe='')}?t={quote(ticket, safe='')}"
    )


# ── Result vocabulary (tolerant in, strict out) ───────────────────────
# An integrator should not have to read our source to guess the exact word for
# "done". Anything unrecognised counts as "still working" — never a failure,
# so a partner's odd status string can only cost time, never a false failure.
_STATUS_SUCCESS = frozenset({
    "success", "succeeded", "successful", "ok", "completed", "complete", "done",
    "finished",
})
_STATUS_FAILED = frozenset({
    "failed", "failure", "fail", "error", "errored", "rejected", "cancelled",
    "canceled", "aborted",
})


def classify_result_status(body: Any) -> tuple[str, str]:
    """``(outcome, summary)`` where outcome is ``success`` / ``failed`` / ``waiting``.

    Applied to BOTH the dispatch response and every poll response, so the two
    modes share one vocabulary.
    """
    if not isinstance(body, dict):
        return "waiting", ""
    raw = str(body.get("status") or body.get("state") or "").strip().lower()
    summary = str(
        body.get("summary") or body.get("result") or body.get("detail") or "",
    ).strip()
    if raw in _STATUS_SUCCESS:
        return "success", summary
    if raw in _STATUS_FAILED:
        return "failed", summary
    return "waiting", summary


def _poll_spec_from_reply(body: Any) -> dict[str, Any]:
    """Poll instructions from a webhook partner's "accepted" response.

    An empty ``url`` means "poll the dispatch endpoint itself" — so a partner
    can implement a single route (POST to accept, GET to report) and send back
    no poll block at all.
    """
    poll = body.get("poll") if isinstance(body, dict) else None
    url = ""
    if isinstance(poll, dict):
        url = str(poll.get("url") or poll.get("statusUrl") or "").strip()
    elif isinstance(poll, str):
        url = poll.strip()
    if not url and isinstance(body, dict):
        # Common alternative spellings for the same idea.
        url = str(body.get("pollUrl") or body.get("statusUrl") or "").strip()
    return {
        "auth": "task_token",
        "url": url,
    }


def _reply_contract(endpoint_url: str) -> dict[str, Any]:
    """The self-describing "how to answer" block embedded in every dispatch."""
    return {
        "howToRespond": (
            "Either answer THIS request with a terminal result, or accept the "
            "task and let ClawsomeFlow poll you. ClawsomeFlow only makes "
            "outbound calls — it never needs to be reachable from your side."
        ),
        "terminalBodyExample": {
            "status": "success | failed",
            "summary": "<completion summary — links/refs to deliverables; "
                       "on failure: the blocking reason>",
        },
        "acceptedBodyExample": {
            "status": "accepted",
            "poll": {
                "url": "https://your-system/jobs/123  (optional — omit to be "
                       "polled on this same endpoint)",
            },
        },
        "poll": {
            "method": "GET",
            "url": endpoint_url or "<this endpoint>",
            "query": {"runId": "<runId>", "taskId": "<taskId>"},
            "auth": "Authorization: Bearer <taskToken>",
            "waitingBodyExample": {"status": "running"},
        },
    }


async def dispatch_external_task(
    *,
    storage: StorageBackend,
    run_id: str,
    team_name: str,
    agent: FlowAgent,
    task_id: str,
    message: str,
    package: dict[str, Any],
) -> None:
    """Mint the task token, persist the dispatch event, hand the task out.

    Raising here fails the dispatch — the controller resets the task to pending
    and PAUSES the run; the user's 继续执行 re-dispatches with a FRESH nonce
    (invalidating this token).

    The executor's answer decides how the result comes back: a terminal status
    in the response completes the task, anything else means "we will poll you".
    Either way the answer is persisted as an ``external_task_accepted`` event so
    the tick (and a restarted process) knows what to do next.
    """
    ext = agent.external
    if ext is None:  # defensive — the model validator guarantees this
        raise RuntimeError(f"agent {agent.id!r} has no external config")
    cfg = load_config()
    nonce = secrets.token_urlsafe(16)
    ticket = mint_ticket(run_id, task_id, nonce, config=cfg)

    # Human channel: mint the public reply-form link for THIS attempt. Only a
    # shareable (non-loopback) base is advertised — a 127.0.0.1 link is useless
    # to the person the notification reaches, so feedback then stays local
    # (WebUI card / same-origin form).
    reply_url: str | None = None
    if ext.channel == ExternalChannel.human:
        reply_base = resolve_reply_base_url(ext, cfg)
        if reply_base_is_shareable(reply_base):
            reply_url = build_reply_url(
                base_url=reply_base, run_id=run_id, task_id=task_id, ticket=ticket,
            )

    # UI-only bilingual sheets (Run detail card). Never send to webhook/peer.
    package_wire = dict(package)
    message_zh = package_wire.pop("messageZh", None)
    message_en = package_wire.pop("messageEn", None)

    outbound_package: dict[str, Any] = {
        "schemaVersion": EXTERNAL_SCHEMA_VERSION,
        "event": "external_task_dispatch",
        "runId": run_id,
        "taskId": task_id,
        "agentId": agent.id,
        "channel": ext.channel.value,
        # Identifies THIS attempt of THIS task. The executor echoes it back as
        # the poll credential; it is not a URL and not our address.
        "taskToken": ticket,
        "reply": _reply_contract(str(ext.endpoint_url or "")),
        **package_wire,
    }
    if reply_url:
        outbound_package["replyUrl"] = reply_url
    # Webhook partners run on a different host — remind them not to chase
    # foreign absolute paths or echo local paths back in the summary.
    if ext.channel == ExternalChannel.webhook:
        from app.scheduler.prompts import WEBHOOK_REMOTE_NOTES

        outbound_package["notes"] = WEBHOOK_REMOTE_NOTES

    # The dispatch event is BOTH the UI's todo-card source and the ticket
    # validity record (its nonce is the only currently-valid one), so it must
    # persist before any outbound side effect.
    from app.events import publish_run_event

    event_payload: dict[str, Any] = {
        "channel": ext.channel.value,
        "nonce": nonce,
        "assignee": ext.assignee,
        "message": message,
        **package_wire,
    }
    if reply_url:
        # The WebUI copy-reply-link button keys off this field: absent when the
        # resolved base is loopback (nothing shareable to copy).
        event_payload["replyUrl"] = reply_url
    if isinstance(message_zh, str) and message_zh.strip():
        event_payload["messageZh"] = message_zh
    if isinstance(message_en, str) and message_en.strip():
        event_payload["messageEn"] = message_en

    row = publish_run_event(
        storage,
        run_id=run_id,
        event_type=EXTERNAL_TASK_DISPATCHED_EVENT,
        agent_id=agent.id,
        task_id=task_id,
        payload=event_payload,
    )
    if row is None:
        raise RuntimeError(
            "failed to persist external dispatch event (ticket would be unverifiable)"
        )

    if ext.channel == ExternalChannel.human:
        # Custom delivery adapter first: it is the DISPATCH itself (a failed
        # script = failed hand-off → the controller pauses; 继续执行 re-runs
        # it with a fresh ticket). The chat notification below stays
        # best-effort either way.
        if ext.dispatch_command:
            await _run_dispatch_command(
                command=list(ext.dispatch_command),
                package=outbound_package,
                run_id=run_id,
                task_id=task_id,
            )
        # A person answers via the reply link or the Run detail card, so
        # there is no outbound reply to interpret and nothing to poll.
        _notify_flow_channels_async(
            storage, run_id=run_id, package=outbound_package, message=message,
            channels_override=_node_notify_channels(ext),
        )
        return
    if ext.channel == ExternalChannel.webhook:
        reply = await _post_outbound(str(ext.endpoint_url), outbound_package)
        _record_acceptance(
            storage,
            run_id=run_id,
            agent_id=agent.id,
            task_id=task_id,
            nonce=nonce,
            reply=reply,
            poll_spec=_poll_spec_from_reply(reply),
        )
        return
    if ext.channel == ExternalChannel.remote_csflow:
        remote_run_id = await _post_delegate(
            ext=ext, cfg=cfg, outbound_package=outbound_package,
        )
        publish_run_event(
            storage,
            run_id=run_id,
            event_type=EXTERNAL_DELEGATE_ACCEPTED_EVENT,
            agent_id=agent.id,
            task_id=task_id,
            payload={"remoteRunId": remote_run_id, "baseUrl": ext.base_url},
        )
        _record_acceptance(
            storage,
            run_id=run_id,
            agent_id=agent.id,
            task_id=task_id,
            nonce=nonce,
            reply=None,
            poll_spec=_delegate_poll_spec(ext, remote_run_id),
        )
        return
    raise RuntimeError(f"unsupported external channel: {ext.channel!r}")


def _node_notify_channels(ext: Any) -> list[dict[str, Any]] | None:
    """Per-node notification channel override, or None (use Flow channels)."""
    url = str(getattr(ext, "notify_webhook_url", None) or "").strip()
    if not url:
        return None
    fmt = str(getattr(ext, "notify_webhook_format", None) or "").strip().lower()
    return [{"url": url, "format": fmt or None}]


async def _run_dispatch_command(
    *,
    command: list[str],
    package: dict[str, Any],
    run_id: str,
    task_id: str,
) -> None:
    """Run a human-channel custom delivery script (package JSON on stdin).

    The script only DELIVERS the task (post to an IM bot, a ticket system,
    SMS…); the person's answer always comes back through the reply form /
    WebUI. Non-zero exit or timeout raises = dispatch failure (run pauses).
    Timeout/cancellation kill the whole process group — the standard
    subprocess tier convention (no orphaned children).
    """
    import asyncio as _asyncio

    from app.services import subprocess_registry

    argv = [str(part) for part in command if str(part).strip()]
    if not argv:
        raise RuntimeError("dispatch_command is empty")
    payload = json.dumps(package, ensure_ascii=False).encode("utf-8")
    proc = await _asyncio.create_subprocess_exec(
        *argv,
        stdin=_asyncio.subprocess.PIPE,
        stdout=_asyncio.subprocess.PIPE,
        stderr=_asyncio.subprocess.STDOUT,
        start_new_session=True,
    )
    subprocess_registry.register(proc)
    try:
        stdout, _ = await _asyncio.wait_for(
            proc.communicate(payload), timeout=DISPATCH_COMMAND_TIMEOUT_SEC,
        )
    except _asyncio.TimeoutError:
        subprocess_registry.kill_group(proc)
        raise RuntimeError(
            f"dispatch_command timed out after {DISPATCH_COMMAND_TIMEOUT_SEC:.0f}s"
        ) from None
    except _asyncio.CancelledError:
        subprocess_registry.kill_group(proc)
        raise
    finally:
        subprocess_registry.unregister(proc)
    output = (stdout or b"").decode("utf-8", errors="replace")[-500:]
    if proc.returncode != 0:
        raise RuntimeError(
            f"dispatch_command exited with {proc.returncode}: {output}"
        )
    logger.info(
        "external_dispatch_command_ok",
        run_id=run_id, task_id=task_id, command=argv[0],
    )


def _delegate_poll_spec(ext: Any, remote_run_id: str | None) -> dict[str, Any]:
    """Where to ask the peer about a delegated run (empty url = un-pollable).

    A peer that returns no run id is pre-v2: it cannot be polled and (since we
    send no callback) cannot report back either. We still record the attempt so
    the poll step can say WHY the node is stuck instead of silently waiting.
    """
    rid = (remote_run_id or "").strip()
    base = str(getattr(ext, "base_url", "") or "").rstrip("/")
    return {
        "auth": "pair_token",
        "pairTokenRef": (getattr(ext, "pair_token_ref", "") or "").strip(),
        "url": f"{base}/api/external/delegated-runs/{rid}" if (rid and base) else "",
    }


def _record_acceptance(
    storage: StorageBackend,
    *,
    run_id: str,
    agent_id: str,
    task_id: str,
    nonce: str,
    reply: Any,
    poll_spec: dict[str, Any],
) -> None:
    """Persist what the executor answered: finished result, or how to poll.

    Written AFTER the outbound (we cannot know the answer before) and keyed by
    nonce, so the tick applies it exactly once and a restarted process
    re-derives it from the event stream instead of in-memory state.
    """
    from app.events import publish_run_event

    payload: dict[str, Any] = {"nonce": nonce}
    outcome, summary = classify_result_status(reply)
    if outcome in ("success", "failed"):
        # The dispatch response already carried the result. Applying it is left
        # to the tick's poll step so completion always flows through ONE path
        # (and never races the controller's post-dispatch in_progress marking).
        payload["result"] = {"ok": outcome == "success", "summary": summary}
    else:
        payload["poll"] = poll_spec
    publish_run_event(
        storage,
        run_id=run_id,
        event_type=EXTERNAL_TASK_ACCEPTED_EVENT,
        agent_id=agent_id,
        task_id=task_id,
        payload=payload,
    )


async def _post_outbound(url: str, body: dict[str, Any]) -> dict[str, Any]:
    """POST the task package; return the parsed response body (``{}`` if none).

    A non-2xx response is a dispatch failure (raise → task stays pending,
    retried next tick with a fresh token). The BODY is the protocol: it either
    carries the finished result or tells us how to poll.
    """
    import httpx

    async with httpx.AsyncClient(timeout=_OUTBOUND_TIMEOUT_SEC) as client:
        resp = await client.post(url, json=body)
    if not (200 <= resp.status_code < 300):
        raise RuntimeError(
            f"external endpoint returned HTTP {resp.status_code}: {resp.text[:300]}"
        )
    return _json_body(resp)


def _json_body(resp: Any) -> dict[str, Any]:
    """Parsed JSON object from a response, or ``{}`` for anything else.

    An empty / non-JSON / non-object body is legitimate ("accepted, ask me
    later"), so it must never raise.
    """
    try:
        parsed = resp.json()
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


async def _post_delegate(
    *,
    ext: Any,
    cfg: Config,
    outbound_package: dict[str, Any],
) -> str | None:
    """Delegate the task to a remote ClawsomeFlow; returns the remote run id."""
    # Param-field values for the remote Flow (its run-input fields). The
    # scheduler resolves these at dispatch time (union of upstream reports +
    # user overrides + placeholder) and stamps them onto the package as
    # ``inputs``; fall back to the node's static ``external.inputs`` for a
    # purely-static config. The remote delegate endpoint stores them as the
    # run's inputs — exactly like a local "参数字段" form fill.
    computed_inputs = outbound_package.get("inputs")
    if isinstance(computed_inputs, dict) and computed_inputs:
        inputs: dict[str, str] | None = dict(computed_inputs)
    elif getattr(ext, "inputs", None):
        inputs = dict(ext.inputs)
    else:
        inputs = None
    return await delegate_remote_flow(
        base_url=str(ext.base_url),
        flow_id=str(ext.flow_id),
        pair_token_ref=ext.pair_token_ref or "",
        inputs=inputs,
        source_run_id=outbound_package["runId"],
        source_task_id=outbound_package["taskId"],
        cfg=cfg,
    )


async def delegate_remote_flow(
    *,
    base_url: str,
    flow_id: str,
    pair_token_ref: str,
    inputs: dict[str, str] | None,
    source_run_id: str,
    source_task_id: str,
    cfg: Config,
) -> str | None:
    """Start ``flow_id`` on a peer ClawsomeFlow (protocol C); returns its run id.

    Shared by remote_csflow nodes (which then poll the run) and derived flows
    (which only start it). Raises on a missing credential or a non-2xx answer.
    """
    import httpx

    ref = (pair_token_ref or "").strip()
    secret = (getattr(cfg, "external_remote_targets", None) or {}).get(ref)
    if not secret:
        raise RuntimeError(
            f"pair_token_ref {ref!r} not found in config.external_remote_targets"
        )
    url = f"{base_url.rstrip('/')}/api/external/delegate"
    # No instructions travel with a delegation: the remote Flow runs on its own
    # goal and task descriptions, and only its declared param fields are filled.
    # No callback fields either: the origin polls the peer for the delegated
    # run's result, so the origin needs no inbound reachability of its own.
    body: dict[str, Any] = {
        "flowId": flow_id,
        "sourceRunId": source_run_id,
        "sourceTaskId": source_task_id,
    }
    if inputs:
        body["inputs"] = dict(inputs)
    async with httpx.AsyncClient(timeout=_OUTBOUND_TIMEOUT_SEC) as client:
        resp = await client.post(
            url, json=body, headers={"Authorization": f"Bearer {secret}"},
        )
    if not (200 <= resp.status_code < 300):
        raise RuntimeError(
            f"remote delegate returned HTTP {resp.status_code}: {resp.text[:300]}"
        )
    try:
        return str(resp.json().get("id") or "") or None
    except Exception:
        return None


# ──────────────────────────────────────────────────────────────────────
# Result polling (the outbound-only half of the v2 protocol)
# ──────────────────────────────────────────────────────────────────────


def _poll_request(
    *,
    agent: FlowAgent,
    spec: dict[str, Any],
    run_id: str,
    task_id: str,
    nonce: str,
    config: Config,
) -> tuple[str, dict[str, str], dict[str, str]] | None:
    """``(url, params, headers)`` for one poll, or None when un-pollable."""
    ext = agent.external
    url = str(spec.get("url") or "").strip()
    params: dict[str, str] = {}
    headers: dict[str, str] = {}
    if str(spec.get("auth") or "") == "pair_token":
        ref = str(spec.get("pairTokenRef") or "").strip()
        secret = (getattr(config, "external_remote_targets", None) or {}).get(ref)
        if not url or not secret:
            return None
        headers["Authorization"] = f"Bearer {secret}"
        return url, params, headers
    # Webhook: fall back to the dispatch endpoint itself, identifying the task
    # by query params so a partner can serve POST + GET on one route.
    if not url:
        url = str((ext.endpoint_url if ext else "") or "").strip()
        if not url:
            return None
        params = {"runId": run_id, "taskId": task_id}
    headers["Authorization"] = f"Bearer {mint_ticket(run_id, task_id, nonce, config=config)}"
    return url, params, headers


@dataclass
class ExternalPollWatch:
    """What polling one external task has shown so far (kept by the controller).

    Only an in-memory dedupe of :data:`EXTERNAL_TASK_POLL_STATUS_EVENT`: after a
    restart it is re-seeded from the latest such event of the current nonce.
    """

    nonce: str = ""
    remote_status: str = ""
    error_since: float | None = None
    last_error: str = ""
    #: ``(remoteStatus, pollIssue)`` of the last emitted event.
    reported: tuple[str, str] | None = None


def _last_reported_poll_status(
    storage: StorageBackend, *, run_id: str, task_id: str, nonce: str,
) -> tuple[str, str] | None:
    for ev in reversed(_scan_events(storage, run_id)):
        payload = ev.payload or {}
        if (
            ev.type == EXTERNAL_TASK_POLL_STATUS_EVENT
            and ev.task_id == task_id
            and payload.get("nonce") == nonce
        ):
            return (
                str(payload.get("remoteStatus") or ""),
                str(payload.get("pollIssue") or ""),
            )
    return None


def _observe_poll(
    watch: ExternalPollWatch | None,
    *,
    storage: StorageBackend,
    run: FlowRun,
    agent: FlowAgent,
    task_id: str,
    nonce: str,
    remote_status: str | None = None,
    error: str | None = None,
    unpollable: bool = False,
) -> None:
    """Fold one poll outcome into *watch*; emit a status event when it changes.

    ``pollIssue`` is ``unpollable`` (the executor gave us nothing to poll —
    waiting can never end by itself) or ``unreachable`` (polls have kept
    failing for :data:`POLL_ERROR_WARN_AFTER_SEC`); a shorter error streak is
    ordinary network noise and changes nothing visible.
    """
    if watch is None:
        return
    if watch.nonce != nonce:
        watch.nonce = nonce
        watch.remote_status = ""
        watch.error_since = None
        watch.last_error = ""
        watch.reported = _last_reported_poll_status(
            storage, run_id=run.id, task_id=task_id, nonce=nonce,
        )
    now = time.time()
    issue = ""
    if unpollable:
        issue = "unpollable"
        watch.last_error = error or ""
    elif error is not None:
        if watch.error_since is None:
            watch.error_since = now
        watch.last_error = error
        if now - watch.error_since < POLL_ERROR_WARN_AFTER_SEC:
            return
        issue = "unreachable"
    else:
        watch.error_since = None
        watch.last_error = ""
        if remote_status is not None:
            watch.remote_status = remote_status
    state = (watch.remote_status, issue)
    if state == (watch.reported or ("", "")):
        return
    watch.reported = state

    from app.events import publish_run_event

    payload: dict[str, Any] = {
        "nonce": nonce,
        "remoteStatus": watch.remote_status,
        "pollIssue": issue,
        "pollError": watch.last_error[:300] if issue else "",
    }
    if issue == "unreachable" and watch.error_since is not None:
        payload["pollErrorSince"] = iso_utc(
            datetime.fromtimestamp(watch.error_since, tz=timezone.utc),
        )
    publish_run_event(
        storage,
        run_id=run.id,
        event_type=EXTERNAL_TASK_POLL_STATUS_EVENT,
        agent_id=agent.id,
        task_id=task_id,
        payload=payload,
    )


def _reported_remote_status(body: dict[str, Any]) -> str:
    """The executor's own word for its state (a peer's ``runStatus``, e.g.
    ``paused``; else a partner's raw ``status``) — shown, never interpreted."""
    raw = body.get("runStatus") or body.get("status") or body.get("state") or ""
    return str(raw).strip()[:64]


async def poll_external_task(
    *,
    storage: StorageBackend,
    run: FlowRun,
    agent: FlowAgent,
    task_id: str,
    http_allowed: bool = True,
    watch: ExternalPollWatch | None = None,
) -> tuple[str, float]:
    """Ask a waiting executor whether it is done. Returns ``(outcome, interval)``.

    Outcome is ``recorded`` (result applied — the tick will mirror the ClawTeam
    flip next round), ``waiting``, or ``unavailable`` (nothing to poll: the
    executor never told us how, e.g. a pre-v2 peer). ``interval`` is how long to
    wait before the next poll.

    Called from the scheduler tick, so it inherits pause's hard-cancel for free.
    A poll error is transient: back off, never fail the task. External waits
    have no timeout, so what the poll shows is reported through *watch* (see
    :func:`_observe_poll`) and the user decides whether to end the wait.
    """
    disp = latest_dispatch_event(storage, run_id=run.id, task_id=task_id)
    if disp is None:
        return "unavailable", _POLL_ERROR_INTERVAL_SEC
    nonce = str((disp.payload or {}).get("nonce") or "")
    if not nonce:
        return "unavailable", _POLL_ERROR_INTERVAL_SEC
    if find_completion_event(
        storage, run_id=run.id, task_id=task_id, nonce=nonce,
    ) is not None:
        return "waiting", EXTERNAL_SCHEDULER_POLL_INTERVAL_SEC  # already recorded
    accepted = latest_accepted_event(
        storage, run_id=run.id, task_id=task_id, nonce=nonce,
    )
    payload = (accepted.payload or {}) if accepted is not None else {}

    # The dispatch response already carried the result — apply it now.
    result = payload.get("result")
    if isinstance(result, dict):
        await _apply_polled_result(
            storage=storage, run=run, task_id=task_id, nonce=nonce,
            ok=bool(result.get("ok")), summary=str(result.get("summary") or ""),
            source="external_dispatch_reply",
        )
        return "recorded", EXTERNAL_SCHEDULER_POLL_INTERVAL_SEC

    spec = payload.get("poll")
    if not isinstance(spec, dict):
        return "unavailable", _POLL_ERROR_INTERVAL_SEC
    interval = EXTERNAL_SCHEDULER_POLL_INTERVAL_SEC
    if not http_allowed:
        return "waiting", interval

    target = _poll_request(
        agent=agent, spec=spec, run_id=run.id, task_id=task_id,
        nonce=nonce, config=load_config(),
    )
    if target is None:
        logger.warning(
            "external_poll_unavailable",
            run_id=run.id, task_id=task_id, nonce=nonce,
            detail="executor did not provide a pollable status URL",
        )
        _observe_poll(
            watch, storage=storage, run=run, agent=agent, task_id=task_id,
            nonce=nonce, unpollable=True,
            error="executor did not provide a pollable status URL",
        )
        return "unavailable", _POLL_ERROR_INTERVAL_SEC
    url, params, headers = target

    import httpx

    try:
        async with httpx.AsyncClient(timeout=_POLL_TIMEOUT_SEC) as client:
            resp = await client.get(url, params=params or None, headers=headers)
        if not (200 <= resp.status_code < 300):
            raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:200]}")
        body = _json_body(resp)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning(
            "external_poll_failed",
            run_id=run.id, task_id=task_id, nonce=nonce, url=url, error=str(exc),
        )
        _observe_poll(
            watch, storage=storage, run=run, agent=agent, task_id=task_id,
            nonce=nonce, error=str(exc) or type(exc).__name__,
        )
        return "waiting", _POLL_ERROR_INTERVAL_SEC

    outcome, summary = classify_result_status(body)
    if outcome == "waiting":
        _observe_poll(
            watch, storage=storage, run=run, agent=agent, task_id=task_id,
            nonce=nonce, remote_status=_reported_remote_status(body),
        )
        return "waiting", interval
    await _apply_polled_result(
        storage=storage, run=run, task_id=task_id, nonce=nonce,
        ok=(outcome == "success"), summary=summary, source="external_poll",
    )
    return "recorded", interval


async def _apply_polled_result(
    *,
    storage: StorageBackend,
    run: FlowRun,
    task_id: str,
    nonce: str,
    ok: bool,
    summary: str,
    source: str,
) -> None:
    """Funnel a polled result through the ONE completion choke point.

    Same call the legacy receipt endpoint makes, so dependency unblocking,
    upstream-output matching, nonce idempotency and the external-failure
    detector all behave identically no matter how the result arrived.
    """
    try:
        await complete_external_task(
            storage=storage, run=run, task_id=task_id, nonce=nonce,
            ok=ok, summary=summary, source=source,
        )
    except ExternalTaskError as exc:
        # Stale/duplicate/no-dispatch — the nonce guard already logged it.
        logger.info(
            "external_poll_result_rejected",
            run_id=run.id, task_id=task_id, nonce=nonce, code=exc.code,
        )


#: Cap the task-briefing block in the human-dispatch notification. Same order
#: of magnitude as run_notify._CONTENT_MAX_CHARS; chat platforms truncate
#: further per their own limits.
_NOTIFY_CONTENT_MAX_CHARS = 3000


def build_external_dispatch_notification(
    run: FlowRun,
    *,
    package: dict[str, Any],
    message: str,
    flow_name: str | None = None,
    lang: str | None = None,
) -> dict[str, Any]:
    """Webhook payload announcing "an external task was dispatched".

    This is NOT a run-terminal notification — the ``run_external_task`` event
    tells the recipient (typically the assignee's chat) that a task now waits
    on an external executor. ``content`` is a compact task brief (zh/en), not
    the full English protocol sheet.
    """
    from app.scheduler.prompts import build_external_notify_brief
    from app.services.run_notify import resolve_notify_language

    base = resolve_external_callback_base_url()
    status = run.status.value if hasattr(run.status, "value") else str(run.status)
    # Prefer structured package fields; fall back to message only when empty.
    resolved_lang = lang or resolve_notify_language(
        {
            "flowName": flow_name,
            "taskSubject": package.get("subject") or "",
            "content": message or "",
        },
    )
    brief = build_external_notify_brief(package, lang=resolved_lang)
    if not brief:
        brief = (message or "").strip()
    return {
        "event": "run_external_task",
        "runId": run.id,
        "flowId": run.flow_id,
        "flowName": flow_name,
        "teamName": run.team_name,
        "status": status,
        "taskId": package.get("taskId") or "",
        "taskSubject": package.get("subject") or "",
        "channel": package.get("channel") or "",
        "assignee": package.get("assignee") or "",
        "runUrl": f"{base.rstrip('/')}/runs/{run.id}",
        "replyUrl": str(package.get("replyUrl") or ""),
        "content": brief[:_NOTIFY_CONTENT_MAX_CHARS],
    }


def _notify_flow_channels_async(
    storage: StorageBackend,
    *,
    run_id: str,
    package: dict[str, Any],
    message: str,
    channels_override: list[dict[str, Any]] | None = None,
) -> None:
    """Best-effort: push the human todo card to the Flow's notify webhooks.

    Reuses the per-Flow ``csflow.notify_webhooks`` channels so a Feishu/
    Telegram/... bot pings the human that a task is waiting; a node-level
    ``notify_webhook_url`` (``channels_override``) replaces the Flow list for
    that node. Never raises, never blocks the scheduler (daemon thread)."""
    try:
        from app.services.run_notify import flow_channels_for_run, post_webhook

        run = storage.run_get(run_id)
        if run is None:
            return
        channels = channels_override or flow_channels_for_run(run)
        if not channels:
            return
        flow_name: str | None = None
        try:
            flow = storage.flow_get(run.flow_id)
            if flow is not None:
                flow_name = flow.name
        except Exception:  # pragma: no cover — enrichment only
            pass
        payload = build_external_dispatch_notification(
            run, package=package, message=message, flow_name=flow_name,
        )

        def _send() -> None:
            for ch in channels:
                url = str(ch.get("url") or "").strip()
                if not url:
                    continue
                ok, detail = post_webhook(url, payload, fmt=ch.get("format"))
                (logger.info if ok else logger.warning)(
                    "external_task_notify_sent" if ok else "external_task_notify_failed",
                    run_id=run_id, detail=detail,
                )

        threading.Thread(
            target=_send, name="csflow-external-notify", daemon=True,
        ).start()
    except Exception as exc:  # pragma: no cover — defensive
        logger.warning("external_task_notify_skipped", error=str(exc))


# ──────────────────────────────────────────────────────────────────────
# Completion (receipt) — shared by /api/external and the WebUI human path
# ──────────────────────────────────────────────────────────────────────


async def complete_external_task(
    *,
    storage: StorageBackend,
    run: FlowRun,
    task_id: str,
    nonce: str,
    ok: bool,
    summary: str,
    source: str,
    attachments: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Record an external task result and push it into ClawTeam.

    Success path mirrors what a regular worker does itself (inbox send with
    the strict ``task <id> done:`` prefix, then ``task_update completed``).
    Failure path records ONLY the ``external_task_completed(ok=false, nonce)``
    event — matched to the current dispatch nonce by
    ``RunController._external_failure_receipt`` — and deliberately does NOT
    send a ``FAILED:`` leader-inbox message (see the else branch below).
    The existing failure detector applies the agent's ``on_failure`` policy
    (retry re-dispatches with a fresh nonce). Idempotent per nonce.

    *attachments* (already saved via ``services/external_attachments``) are
    recorded structurally on the completion event AND appended to the summary
    as a local-path block, so downstream agent prompts receive the file paths
    through the ordinary upstream-output passthrough.
    """
    # Telemetry: stamp the MOMENT a receipt lands, so the logs can later confirm
    # receipts arrive promptly + exactly when. structlog adds the wall-clock ``ts``
    # to every line; we also carry the dispatch→receipt elapsed (parsed from the
    # dispatch event ts) for at-a-glance latency, and log the stale/duplicate/
    # no-dispatch branches so a receipt is NEVER silently swallowed.
    received_at = datetime.now(timezone.utc)
    dispatch_ev = latest_dispatch_event(storage, run_id=run.id, task_id=task_id)
    elapsed_since_dispatch: float | None = None
    if dispatch_ev is not None and dispatch_ev.ts:
        try:
            dt = datetime.fromisoformat(str(dispatch_ev.ts))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            elapsed_since_dispatch = (received_at - dt).total_seconds()
        except Exception:  # pragma: no cover - defensive ts parse
            elapsed_since_dispatch = None
    logger.info(
        "external_receipt_received",
        run_id=run.id, task_id=task_id, nonce=nonce, ok=ok, source=source,
        received_at=received_at.isoformat(),
        dispatched_at=str(dispatch_ev.ts) if dispatch_ev is not None else None,
        elapsed_since_dispatch_sec=elapsed_since_dispatch,
    )
    if dispatch_ev is None:
        logger.warning(
            "external_receipt_no_dispatch",
            run_id=run.id, task_id=task_id, nonce=nonce, source=source,
        )
        raise ExternalTaskError(
            "EXTERNAL_TASK_NOT_DISPATCHED",
            f"task {task_id!r} has no outstanding external dispatch",
            status_code=409,
        )
    payload = dispatch_ev.payload or {}
    current_nonce = str(payload.get("nonce") or "")
    if not current_nonce or nonce != current_nonce:
        logger.warning(
            "external_receipt_stale",
            run_id=run.id, task_id=task_id, source=source,
            received_nonce=nonce, current_nonce=current_nonce,
            elapsed_since_dispatch_sec=elapsed_since_dispatch,
        )
        raise ExternalTaskError(
            "EXTERNAL_TICKET_STALE",
            "ticket does not match the latest dispatch attempt "
            "(the task was re-dispatched; use the newest ticket)",
            status_code=409,
        )
    already = find_completion_event(
        storage, run_id=run.id, task_id=task_id, nonce=nonce,
    )
    if already is not None:
        logger.info(
            "external_receipt_duplicate",
            run_id=run.id, task_id=task_id, nonce=nonce, source=source,
        )
        return {"status": "already_recorded", "taskId": task_id}

    agent_id = dispatch_ev.agent_id or str(payload.get("agentId") or "")
    leader_id = str(payload.get("leaderAgentId") or "")
    ct_task_id = str(payload.get("clawteamTaskId") or "") or task_id
    summary_text = (summary or "").strip()
    attachment_records = [dict(a) for a in (attachments or [])]
    if attachment_records:
        from app.services.external_attachments import format_attachments_block
        from app.services.run_notify import resolve_notify_language

        block = format_attachments_block(
            attachment_records,
            lang=resolve_notify_language({"content": summary_text}),
        )
        summary_text = f"{summary_text}\n\n{block}".strip() if summary_text else block

    from app.integrations.clawteam_mcp import get_mcp_client

    mcp = await get_mcp_client(user=run.user)
    if ok:
        if not summary_text:
            summary_text = "(external task completed without a summary)"
        if leader_id and agent_id != leader_id:
            # Same message shape a worker sends itself — downstream prompts
            # match it strictly by (from_agent, task_id).
            await mcp.mailbox_send(
                team_name=run.team_name,
                from_agent=agent_id,
                to=leader_id,
                content=f"task {task_id} done: {summary_text}",
            )
        await mcp.task_update(
            team_name=run.team_name,
            task_id=ct_task_id,
            status="completed",
            caller=agent_id or "csflow-external",
            force=True,
        )
    else:
        if not summary_text:
            summary_text = ""
        # External failures are detected by NONCE identity, not the leader inbox:
        # the ``external_task_completed(ok=false, nonce)`` event below is the sole
        # signal (matched to the current dispatch nonce by
        # RunController._external_failure_receipt). We deliberately do NOT
        # send a ``FAILED:`` leader-inbox message — an LLM-authored inbox string has
        # no identity, which is what forced the resume string-suppression + caused
        # the "identical-text refailure suppressed" edge. Bypassing the inbox keeps
        # the leader inbox for ``task <id> done:`` reports only (peeked live for
        # downstream passthrough).

    from app.events import publish_run_event

    completion_payload: dict[str, Any] = {
        "nonce": nonce,
        "ok": ok,
        "summary": summary_text[:4000],
        "source": source,
    }
    if attachment_records:
        completion_payload["attachments"] = [
            {
                "name": str(a.get("name") or ""),
                "size": int(a.get("size") or 0),
            }
            for a in attachment_records
        ]
    publish_run_event(
        storage,
        run_id=run.id,
        event_type=EXTERNAL_TASK_COMPLETED_EVENT,
        agent_id=agent_id,
        task_id=task_id,
        payload=completion_payload,
    )
    logger.info(
        "external_receipt_recorded",
        run_id=run.id, task_id=task_id, nonce=nonce, ok=ok, source=source,
        elapsed_since_dispatch_sec=elapsed_since_dispatch,
        handling_sec=(datetime.now(timezone.utc) - received_at).total_seconds(),
    )
    return {"status": "recorded", "taskId": task_id, "ok": ok}


# ──────────────────────────────────────────────────────────────────────
# Delegate callback (this instance executed a Flow FOR a remote instance)
# ──────────────────────────────────────────────────────────────────────


def prepare_delegate_callback(run: FlowRun) -> dict[str, Any] | None:
    """Called inside the storage ``run_update`` commit (single choke point).

    When *run* carries the delegate marker and just reached a terminal
    status, stamp the in-flight dedupe marker into ``run.inputs`` (same
    commit) and return the prepared callback. On HTTP success the marker
    stays; on exhausted failures :func:`send_delegate_callback` clears it
    so a later ``run_update`` (or upgrade retry) can try again.
    """
    try:
        if run.status not in TERMINAL_RUN_STATUSES:
            return None
        inputs = dict(run.inputs or {})
        raw = inputs.get(EXTERNAL_CALLBACK_KEY)
        if not raw or EXTERNAL_CALLBACK_SENT_KEY in inputs:
            return None
        info = json.loads(raw) if isinstance(raw, str) else dict(raw)
        url = str(info.get("url") or "").strip()
        token = str(info.get("token") or "").strip()
        if not url or not token:
            return None
        # Rewrite poisoned loopback callback URLs (SSH-tunnel Host) to the
        # real listen port before POSTing — same-host peers otherwise fail.
        url = _rewrite_poisoned_callback_url(url)
        if url != str(info.get("url") or "").strip():
            info["url"] = url
            inputs[EXTERNAL_CALLBACK_KEY] = json.dumps(info)
        inputs[EXTERNAL_CALLBACK_SENT_KEY] = iso_utc(datetime.now(timezone.utc))
        run.inputs = inputs
        status = run.status.value if hasattr(run.status, "value") else str(run.status)
        return {
            "url": url,
            "token": token,
            "run_id": run.id,
            "ok": run.status in DELEGATE_SUCCESS_STATUSES,
            "run_status": status,
        }
    except Exception as exc:  # pragma: no cover — defensive
        logger.warning("delegate_callback_prepare_failed", error=str(exc))
        return None


def _rewrite_poisoned_callback_url(url: str) -> str:
    """If *url* is loopback on a non-listen port, retarget to csflow_port."""
    from urllib.parse import urlsplit, urlunsplit

    cfg = load_config()
    port = int(getattr(cfg, "csflow_port", 17017) or 17017)
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        cfg_port = parts.port or (443 if parts.scheme == "https" else 80)
        if host in ("127.0.0.1", "localhost", "::1") and int(cfg_port) != port:
            netloc = f"127.0.0.1:{port}"
            return urlunsplit((parts.scheme or "http", netloc, parts.path,
                               parts.query, parts.fragment))
    except Exception:
        return url
    return url


def _clear_delegate_callback_sent(run_id: str) -> None:
    """Clear the in-flight dedupe marker after exhausted callback failures.

    Uses ``skip_side_effects`` so clearing SENT cannot re-enter prepare/send
    (which would busy-loop on a persistently unreachable callback URL).
    """
    try:
        from app.storage import get_storage

        storage = get_storage()
        run = storage.run_get(run_id)
        if run is None:
            return
        inputs = dict(run.inputs or {})
        if EXTERNAL_CALLBACK_SENT_KEY not in inputs:
            return
        inputs.pop(EXTERNAL_CALLBACK_SENT_KEY, None)
        run.inputs = inputs
        storage.run_update(run, skip_side_effects=True)
    except Exception as exc:  # pragma: no cover — defensive
        logger.warning("delegate_callback_clear_sent_failed", error=str(exc))


def retry_poisoned_delegate_callbacks(
    storage: StorageBackend | None = None,
    *,
    limit_per_status: int = 100,
) -> int:
    """Re-fire delegate callbacks whose URL was a poisoned SSH-tunnel loopback.

    Historical bug: ``prepare_delegate_callback`` stamped SENT before HTTP
    success, and callback bases like ``http://127.0.0.1:<forwarded-port>``
    refused connections. Clears SENT, rewrites the URL to ``csflow_port``,
    and touches ``run_update`` so prepare+send run again. Idempotent for
    already-correct URLs with SENT set. Returns how many runs were touched.
    """
    from app.storage import get_storage

    store = storage or get_storage()
    touched = 0
    for status in TERMINAL_RUN_STATUSES:
        status_val = status.value if hasattr(status, "value") else str(status)
        try:
            runs, _total = store.run_list(
                status=status_val, limit=limit_per_status, offset=0,
            )
        except Exception as exc:  # pragma: no cover — defensive
            logger.warning(
                "delegate_callback_retry_list_failed",
                status=status_val, error=str(exc),
            )
            continue
        for run in runs:
            inputs = dict(run.inputs or {})
            raw = inputs.get(EXTERNAL_CALLBACK_KEY)
            if not raw:
                continue
            try:
                info = json.loads(raw) if isinstance(raw, str) else dict(raw)
            except Exception:
                continue
            url = str(info.get("url") or "").strip()
            if not url:
                continue
            rewritten = _rewrite_poisoned_callback_url(url)
            if rewritten == url:
                continue
            info["url"] = rewritten
            inputs[EXTERNAL_CALLBACK_KEY] = json.dumps(info)
            inputs.pop(EXTERNAL_CALLBACK_SENT_KEY, None)
            run.inputs = inputs
            try:
                store.run_update(run)
                touched += 1
                logger.info(
                    "delegate_callback_retry_scheduled",
                    run_id=run.id, url=rewritten,
                )
            except Exception as exc:  # pragma: no cover — defensive
                logger.warning(
                    "delegate_callback_retry_failed",
                    run_id=run.id, error=str(exc),
                )
    return touched


def send_delegate_callback(prepared: dict[str, Any]) -> threading.Thread:
    """POST the delegated run's result back to the origin instance.

    Runs on a daemon thread with a few retries; the origin's completion
    endpoint is idempotent per ticket so duplicates are harmless. On
    exhausted failure the in-flight SENT marker is cleared so a later
    ``run_update`` / upgrade retry can try again.
    """

    def _send() -> None:
        summary = ""
        try:
            from app.storage import get_storage

            events = get_storage().event_list(
                run_id=prepared["run_id"], limit=500,
            )
            summary = extract_leader_report(events) or ""
        except Exception as exc:  # pragma: no cover — defensive
            logger.warning("delegate_callback_report_failed", error=str(exc))
        if not summary:
            summary = f"delegated run finished with status {prepared['run_status']}"
        body = {
            "schemaVersion": EXTERNAL_SCHEMA_VERSION,
            "token": prepared["token"],
            "status": "success" if prepared["ok"] else "failed",
            "summary": summary,
            "delegatedRunId": prepared["run_id"],
            "delegatedRunStatus": prepared["run_status"],
        }
        import httpx

        for attempt in range(1, _CALLBACK_ATTEMPTS + 1):
            try:
                resp = httpx.post(
                    prepared["url"], json=body, timeout=_OUTBOUND_TIMEOUT_SEC,
                )
                if 200 <= resp.status_code < 300:
                    logger.info(
                        "delegate_callback_sent",
                        run_id=prepared["run_id"], attempt=attempt,
                        ok=prepared["ok"], url=prepared["url"],
                        run_status=prepared["run_status"],
                    )
                    return
                detail = f"HTTP {resp.status_code}: {resp.text[:200]}"
            except Exception as exc:
                detail = str(exc)
            logger.warning(
                "delegate_callback_attempt_failed",
                run_id=prepared["run_id"], attempt=attempt, detail=detail,
            )
            if attempt < _CALLBACK_ATTEMPTS:
                time.sleep(_CALLBACK_RETRY_DELAY_SEC)
        # All attempts failed — allow a later retry.
        _clear_delegate_callback_sent(prepared["run_id"])

    thread = threading.Thread(
        target=_send, name="csflow-delegate-callback", daemon=True,
    )
    thread.start()
    return thread


__all__ = [
    "EXTERNAL_DELEGATE_ACCEPTED_EVENT",
    "EXTERNAL_TASK_ACCEPTED_EVENT",
    "EXTERNAL_TASK_COMPLETED_EVENT",
    "EXTERNAL_TASK_DISPATCHED_EVENT",
    "DISPATCH_COMMAND_TIMEOUT_SEC",
    "ExternalTaskError",
    "build_reply_url",
    "classify_result_status",
    "complete_external_task",
    "delegate_remote_flow",
    "dispatch_external_task",
    "reply_base_is_shareable",
    "resolve_reply_base_url",
    "find_completion_event",
    "latest_accepted_event",
    "latest_dispatch_event",
    "mint_ticket",
    "poll_external_task",
    "prepare_delegate_callback",
    "resolve_external_callback_base_url",
    "retry_poisoned_delegate_callbacks",
    "sanitize_external_callback_base_url",
    "send_delegate_callback",
    "verify_ticket",
]
