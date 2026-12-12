"""ClawsomeFlow data models.

Layer split (deliberate, see DEV.md §6):

* **Top-level entities** (``Flow`` / ``FlowRun`` / ``RunEvent`` / ``OpenclawAgent``)
  are :class:`SQLModel` tables — persisted via the storage backend.
* **Nested value objects** (``FlowAgent`` / ``FlowTask`` / ``FlowSpec`` /
  ``PendingMerge``) are plain :class:`pydantic.BaseModel` — embedded in the
  ``Flow.spec`` JSON column; never have their own table.

Naming convention:
* Python field names are ``snake_case``.
* JSON serialisation aliases are ``camelCase`` (front-end friendly), set via
  ``model_config = {"populate_by_name": True, "alias_generator": ...}`` on
  models exposed to the API.

All enums inherit ``(str, Enum)`` so they JSON-serialise as their value (matches
ClawTeam convention).
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from enum import Enum
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_serializer,
    field_validator,
    model_validator,
)
from sqlmodel import JSON, Column, SQLModel
from sqlmodel import Field as SQLField

# ──────────────────────────────────────────────────────────────────────
# Helpers
# ──────────────────────────────────────────────────────────────────────

# Default merge / spawn target for non-OpenClaw agents when unset in the spec.
# New repos are initialized on this branch (``git init -b main``). When a repo
# already exists, ``resolve_target_branch`` picks an actual local branch.
DEFAULT_TARGET_BRANCH = "main"


def _now() -> datetime:
    """UTC timestamp; consistent with the rest of the codebase."""
    return datetime.now(timezone.utc)


def iso_utc(dt: datetime) -> str:
    """Serialize a datetime as ISO-8601 with explicit UTC offset.

    Why: SQLite drops tzinfo on roundtrip, so DB-loaded datetimes come back
    naive. A bare ``isoformat()`` then yields a string with no tz marker,
    which JS ``new Date()`` interprets as local time — displaying UTC values
    as if they were local. Always emit ``+00:00`` so the frontend's
    ``toLocaleString()`` converts correctly.
    """
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _new_id(prefix: str = "") -> str:
    """Generate a short UUID4 hex id, optionally prefixed (e.g. 'flow-abcdef12')."""
    sid = uuid.uuid4().hex[:12]
    return f"{prefix}-{sid}" if prefix else sid


# Camel ↔ snake helper for API-facing models.
def _to_camel(s: str) -> str:
    head, *tail = s.split("_")
    return head + "".join(w.capitalize() for w in tail)


# ──────────────────────────────────────────────────────────────────────
# Task description ↔ output-summary-requirement codec
# ──────────────────────────────────────────────────────────────────────
#
# The Web UI splits a task's prompt body into two boxes:
#
#   1. "Task detailed description"  — what the worker must do
#   2. "Output summary requirement" — what shape the worker's reply
#                                     (inbox to leader) must take, so
#                                     downstream consumers can rely on it
#
# We deliberately keep ONE persisted column (``FlowTask.description``) for
# backward compatibility and so the dispatch prompt stays readable to the
# worker LLM. The two parts are joined by a stable marker line that's
# unlikely to appear in user text and that renders cleanly in markdown.
#
# Round-trip: split_description(merge_description(a, b)) == (a, b).

OUTPUT_SUMMARY_MARKER = "## Output Summary Requirement"
# Backward-compat marker used by older persisted tasks.
_LEGACY_OUTPUT_SUMMARY_MARKER = "## \u8f93\u51fa\u6458\u8981\u8981\u6c42"
_OUTPUT_SUMMARY_MARKERS = {
    OUTPUT_SUMMARY_MARKER,
    _LEGACY_OUTPUT_SUMMARY_MARKER,
}


def merge_description(body: str, requirement: str | None) -> str:
    """Concatenate the two UI fields into the canonical persisted form.

    ``body`` is the user's "task detailed description"; ``requirement`` is the
    user's "output summary requirement" (may be ``None`` / empty). Returned
    text is what gets
    stored on ``FlowTask.description`` and rendered into the dispatch prompt.
    """
    body = (body or "").rstrip()
    req = (requirement or "").strip()
    if not req:
        return body
    if not body:
        return f"{OUTPUT_SUMMARY_MARKER}\n{req}"
    return f"{body}\n\n{OUTPUT_SUMMARY_MARKER}\n{req}"


def split_description(text: str) -> tuple[str, str | None]:
    """Inverse of :func:`merge_description`.

    Returns ``(body, requirement_or_None)``. If the marker line is absent
    the entire text is the body and the requirement is ``None``.
    Multiple marker lines: only the first is honoured (defensive — a
    reasonable user never writes the marker themselves).
    """
    if not text:
        return "", None
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.strip() in _OUTPUT_SUMMARY_MARKERS:
            body = "\n".join(lines[:i]).rstrip()
            req = "\n".join(lines[i + 1:]).strip()
            return body, (req or None)
    return text, None


# ──────────────────────────────────────────────────────────────────────
# Enums
# ──────────────────────────────────────────────────────────────────────


class AgentKind(str, Enum):
    """Supported agent runtime kinds (must match ClawTeam NativeCliAdapter coverage)."""

    claude = "claude"
    codex = "codex"
    cursor = "cursor"
    openclaw = "openclaw"
    kimi = "kimi"
    nanobot = "nanobot"
    # Google Antigravity CLI (binary ``agy``) — the successor of Gemini CLI.
    antigravity = "antigravity"
    qwen = "qwen"
    opencode = "opencode"
    pi = "pi"
    qoder = "qoder"
    codebuddy = "codebuddy"
    hermes = "hermes"
    custom = "custom"
    # External execution node: a human, a remote ClawsomeFlow instance, or an
    # arbitrary developer system reached over HTTP. Never spawns a local
    # process, never owns a worktree/branch — the task result comes back via
    # the /api/external receipt endpoint (or the same-origin WebUI for the
    # "human" channel). See ExternalNodeConfig.
    external = "external"

    @classmethod
    def _missing_(cls, value: object) -> AgentKind | None:
        # Persisted Flow specs / API callers may still carry a retired kind;
        # map it onto its successor so they keep loading and running.
        if isinstance(value, str):
            successor = _RETIRED_AGENT_KINDS.get(value.strip().lower())
            if successor is not None:
                return cls(successor)
        return None


# Retired kind value → successor value. Gemini CLI stopped serving consumer
# accounts on 2026-06-18 and was replaced by Antigravity CLI.
_RETIRED_AGENT_KINDS: dict[str, str] = {"gemini": "antigravity"}


# Agents that don't have a long-lived TUI session (special-cased in scheduler).
NON_TUI_KINDS: frozenset[AgentKind] = frozenset({AgentKind.openclaw, AgentKind.external})


class ExternalChannel(str, Enum):
    """How an ``AgentKind.external`` node is reached and how it reports back."""

    human = "human"                  # todo card in the local WebUI
    webhook = "webhook"              # outbound POST of the task package; inbound callback
    remote_csflow = "remote_csflow"  # delegate a Flow on a remote ClawsomeFlow instance


class MergeStrategy(str, Enum):
    """How a worker's worktree is merged back to its main repo."""

    manual = "manual"            # TUI default; user decides via UI
    auto = "auto"                # Legacy alias — treated like manual at finalize
    skip = "skip"                # Don't merge; don't cleanup
    agent_self = "agent_self"    # OpenClaw default; agent merges in each task's completion steps


class OnFailure(str, Enum):
    retry = "retry"
    skip = "skip"
    abort = "abort"


class RunStatus(str, Enum):
    pending = "pending"
    compiling = "compiling"
    running = "running"
    # Every currently in-flight task is owned by an external execution node
    # (human / webhook / remote ClawsomeFlow) — the run is blocked on results
    # from outside the local agent stack. Behaviourally identical to
    # ``running`` (same live RunController loop keeps polling); this status
    # exists so lists/detail views can say "waiting for external results"
    # instead of a misleading "running". Flips back to ``running`` as soon as
    # a local task is dispatched or the external results arrive.
    awaiting_external = "awaiting_external"
    awaiting_user_checkpoint = "awaiting_user_checkpoint"
    # A run the user (or the backend, on a detected failure / internal error /
    # pre-stop drain) has parked mid-flight. Non-terminal + restart-survivable:
    # the driving RunController is torn down but worktrees + the ClawTeam team
    # are PRESERVED on disk, so ``继续执行`` rebuilds a controller and re-drives
    # the DAG from where it left off (completed tasks stay completed;
    # interrupted / failed tasks were reset to ``pending`` at pause time and
    # re-dispatch into their existing worktree). The backend NEVER terminates a
    # run on its own — every backend-side stop lands here, and only the user may
    # promote a paused run to the terminal ``aborted`` via 终止执行流.
    paused = "paused"
    awaiting_user_review = "awaiting_user_review"
    awaiting_user_complaint = "awaiting_user_complaint"
    complaint_processing = "complaint_processing"
    complaint_failed = "complaint_failed"
    completed = "completed"
    completed_with_conflicts = "completed_with_conflicts"
    failed = "failed"
    aborted = "aborted"
    # A run that was non-terminal in the DB but whose driving process is gone
    # (killed without a graceful drain). The startup orphan sweep reconciles
    # these to a terminal record WITHOUT running any termination/cleanup flow.
    orphaned = "orphaned"


# ── RunStatus taxonomy (single source of truth) ─────────────────────────
# Imported by storage / scheduler / api layers instead of re-declaring local
# terminal-status sets, so the classification stays consistent everywhere.

#: Terminal statuses — a run here is finished and needs no driving process.
TERMINAL_RUN_STATUSES: frozenset[RunStatus] = frozenset({
    RunStatus.completed,
    RunStatus.completed_with_conflicts,
    RunStatus.complaint_failed,
    RunStatus.failed,
    RunStatus.aborted,
    RunStatus.orphaned,
})

#: Non-terminal states that survive a restart losslessly — they hold NO
#: in-process state (data lives in the DB + on-disk worktrees), so the merge
#: review / complaint APIs keep working after a restart. The startup orphan
#: sweep and the pre-stop drain both SKIP these.
#:
#: ``paused`` is here too: its driving controller is gone, but the ClawTeam
#: team + per-agent worktrees are preserved on disk and the DAG progress lives
#: in ClawTeam, so ``继续执行`` reconstructs a controller and resumes. The
#: sweep/drain must leave a paused run alone (no orphaning, no re-pausing).
PRESERVED_NONTERMINAL_RUN_STATUSES: frozenset[RunStatus] = frozenset({
    RunStatus.paused,
    RunStatus.awaiting_user_review,
    RunStatus.awaiting_user_complaint,
})

#: Non-terminal states that REQUIRE a live driving process (RunController loop
#: or complaint task). On shutdown these are gracefully aborted; any that
#: outlive their process (crash) are swept to ``orphaned`` at next startup.
ACTIVE_DRIVING_RUN_STATUSES: frozenset[RunStatus] = frozenset({
    RunStatus.pending,
    RunStatus.compiling,
    RunStatus.running,
    RunStatus.awaiting_external,
    RunStatus.awaiting_user_checkpoint,
    RunStatus.complaint_processing,
})


class OpenclawRequestStatus(str, Enum):
    """Lifecycle of a legacy async OpenClaw agent request.

    Flow:
        pending → dispatched → succeeded
                            ↘ failed
                            ↘ timed_out
    """

    pending = "pending"        # row created
    dispatched = "dispatched"  # request dispatched to async worker
    succeeded = "succeeded"    # agent created successfully
    failed = "failed"          # explicit failure
    timed_out = "timed_out"    # exceeded request TTL with no callback


class AgentStoreAcquisitionMode(str, Enum):
    """How a user obtained a Store listing entitlement."""

    join = "join"          # free listing
    purchase = "purchase"  # paid listing


class AgentStoreOrderStatus(str, Enum):
    """Lifecycle of a Store order."""

    pending = "pending"
    succeeded = "succeeded"
    failed = "failed"


class TaskDecomposeStatus(str, Enum):
    """Lifecycle of an async "AI decompose this Flow goal into tasks" request.

    Same shape as :class:`OpenclawRequestStatus` — we keep the two enums
    distinct so adding decompose-specific transitions later (e.g.
    ``rejected_by_user``) doesn't muddy the NL-create flow.
    """

    pending = "pending"
    dispatched = "dispatched"
    succeeded = "succeeded"
    failed = "failed"
    timed_out = "timed_out"


# ──────────────────────────────────────────────────────────────────────
# Nested value objects (live inside Flow.spec)
# ──────────────────────────────────────────────────────────────────────


class _ApiBase(BaseModel):
    """Base for API-facing nested models (camelCase aliases)."""

    model_config = ConfigDict(
        populate_by_name=True,
        alias_generator=_to_camel,
        use_enum_values=False,  # keep enum members for type checks; serializer dumps .value
    )


class ExternalNodeConfig(_ApiBase):
    """Channel configuration for an ``AgentKind.external`` Flow agent.

    Exactly one of three channels:

    * ``human`` — the task shows up as a todo card in the local WebUI; a person
      submits the result there (same-origin, no ticket needed). ``assignee``
      is a free-form display hint only.
    * ``webhook`` — the scheduler POSTs the task package (``schemaVersion: 2``)
      to ``endpoint_url`` with a one-time ``taskToken``. The executor returns the
      result in that response or accepts the task and exposes a status URL the
      scheduler polls (outbound-only; legacy push to
      ``POST /api/external/tasks/.../complete`` is still honoured).
    * ``remote_csflow`` — the scheduler POSTs a delegation request to
      ``{base_url}/api/external/delegate`` on the remote instance, which runs
      ``flow_id`` unattended; the origin learns the leader report by polling
      ``GET {base_url}/api/external/delegated-runs/{runId}`` with the pair
      secret (nothing needs to reach the origin). ``pair_token_ref`` names an
      entry in the local ``Config.external_remote_targets`` table (outbound
      secrets registered via ``csflow external add-remote``; the secret itself
      never lives in the Flow spec). The peer’s inbound table is
      ``external_pair_tokens``.
    """

    channel: ExternalChannel
    # webhook channel
    endpoint_url: str | None = None
    # remote_csflow channel
    base_url: str | None = None
    flow_id: str | None = None
    pair_token_ref: str | None = None
    # remote_csflow only: static run-input params for the remote Flow (its
    # param fields / `csflow.runtime.param_fields`). These are the user's
    # OWN overrides (typed in the editor); at dispatch time the scheduler
    # merges the union of upstream-provided param values under them (user
    # wins). Sent as the delegate request's ``inputs`` and become the remote
    # run's ``run.inputs``; the rendered task sheet always travels separately
    # as ``runtimePrompt``. Optional with a safe default → old specs load
    # unchanged.
    inputs: dict[str, str] | None = None
    # remote_csflow only: per-remote-field passthrough bindings into THIS
    # Flow's declared run-param fields (``csflow.runtime.param_fields``).
    # Mapping is ``remote field name -> current Flow param field name``. At
    # dispatch time the scheduler resolves each target from ``run.inputs`` and
    # sends that value to the peer. Kept separate from ``inputs`` so a chosen
    # field label can never be confused with a literal user-typed string.
    # Safe default None → old specs load unchanged.
    input_param_refs: dict[str, str] | None = None
    # remote_csflow only: the declared param-field NAMES of the remote Flow
    # (captured from its "remote call info" blob at configure time). The
    # scheduler uses them to (a) tell upstream executors which fields to
    # report and (b) know which keys to union/fill before delegating. Names
    # only — never secrets. Safe default None → old specs load unchanged.
    remote_param_fields: list[str] | None = None
    # remote_csflow only: peer Flow display name + overall goal (description),
    # captured from "remote call info" so upstream param-report prompts can
    # name each downstream target. Safe default None → old specs load.
    remote_flow_name: str | None = None
    remote_flow_description: str | None = None
    # human channel (display hint only)
    assignee: str | None = None
    # human channel: the externally-reachable origin of THIS ClawsomeFlow
    # instance (e.g. ``http://x.x.x.x:17017``) used to mint the reply-form
    # link for this node's dispatches. Optional; when unset the global
    # ``Config.external_callback_base_url`` applies and, if that is loopback
    # too, no shareable reply link is produced (feedback stays local: WebUI).
    # Safe default None → old specs load unchanged.
    reply_base_url: str | None = None
    # human channel: per-node dispatch-notification webhook override. When
    # set, the "task waits on a human" notification goes to THIS channel
    # instead of the Flow-level ``csflow.notify_webhooks`` list. ``format``
    # follows run_notify.WEBHOOK_FORMATS (None = auto-detect by host).
    # Safe defaults None → old specs load unchanged.
    notify_webhook_url: str | None = None
    notify_webhook_format: str | None = None
    # human channel: custom delivery adapter. The dispatch package JSON
    # (including ``replyUrl`` when available) is piped to this command's
    # stdin; a non-zero exit / timeout is a dispatch failure (run pauses,
    # 继续执行 re-dispatches with a fresh ticket). The script only DELIVERS —
    # feedback always comes back through the reply form / WebUI.
    # Safe default None → old specs load unchanged.
    dispatch_command: list[str] | None = None

    @model_validator(mode="after")
    def _check_channel_fields(self) -> ExternalNodeConfig:
        reply_base = (self.reply_base_url or "").strip()
        if reply_base and not reply_base.startswith(("http://", "https://")):
            raise ValueError(
                "external 'reply_base_url' must be an absolute http(s) URL "
                "(e.g. http://x.x.x.x:17017)"
            )
        if self.dispatch_command is not None:
            cleaned = [str(part) for part in self.dispatch_command if str(part).strip()]
            if not cleaned:
                raise ValueError(
                    "external 'dispatch_command' must contain a non-empty executable"
                )
        if self.channel == ExternalChannel.webhook:
            if not (self.endpoint_url or "").strip():
                raise ValueError("external webhook channel requires 'endpoint_url'")
        elif self.channel == ExternalChannel.remote_csflow:
            if not (self.base_url or "").strip():
                raise ValueError("external remote_csflow channel requires 'base_url'")
            if not (self.flow_id or "").strip():
                raise ValueError("external remote_csflow channel requires 'flow_id'")
            if not (self.pair_token_ref or "").strip():
                raise ValueError(
                    "external remote_csflow channel requires 'pair_token_ref'"
                )
        return self


class DerivedFlow(_ApiBase):
    """A remote Flow a task starts once it completes ("派生流程").

    Start-only: when the task completes the scheduler delegates ``flow_id`` to
    the peer exactly like a ``remote_csflow`` node does
    (``POST {base_url}/api/external/delegate``), records the remote run id and
    never waits for or reads the result — the task's own run goes on
    regardless. Same wiring as a remote node: ``pair_token_ref`` names an entry
    in ``Config.external_remote_targets`` (the secret never lives in the spec)
    and the param fields resolve like a remote node's (run-param binding >
    typed value > the task's own report > placeholder).
    """

    #: Unique within the task; also the second token of the task's
    #: ``csflow-remote-params: <task> <id>`` param report.
    id: str
    # Empty together when a design names the Flow but has no reachable address
    # or pairing yet. A runnable Flow fills all three.
    base_url: str = ""
    flow_id: str = ""
    pair_token_ref: str = ""
    remote_flow_name: str | None = None
    remote_flow_description: str | None = None
    remote_param_fields: list[str] | None = None
    inputs: dict[str, str] | None = None
    input_param_refs: dict[str, str] | None = None

    @model_validator(mode="after")
    def _check_fields(self) -> DerivedFlow:
        if not self.id or not all(c.isalnum() or c in "-_" for c in self.id):
            raise ValueError(
                "derived flow id must be non-empty and contain only [A-Za-z0-9_-]"
            )
        base = self.base_url.strip()
        flow_id = self.flow_id.strip()
        ref = self.pair_token_ref.strip()
        if not any((base, flow_id, ref)):
            return self
        if not base.startswith(("http://", "https://")):
            raise ValueError(
                f"derived flow {self.id!r}: 'base_url' must be an absolute http(s) URL"
            )
        if not flow_id:
            raise ValueError(f"derived flow {self.id!r} requires 'flow_id'")
        if not ref:
            raise ValueError(f"derived flow {self.id!r} requires 'pair_token_ref'")
        return self


class FlowAgent(_ApiBase):
    """One agent within a Flow (= a long-lived session, see plan §7).

    Strict invariants (enforced by :class:`Flow.validate_consistent`):

    * ``id`` is unique within the Flow.
    * For ``kind=openclaw``: ``id`` MUST equal the OpenClaw agent id (=
      :class:`OpenclawAgent.id`); ``repo`` is null and auto-resolved from
      OpenClaw's main workspace.
    * For non-OpenClaw kinds: ``repo`` is required and must be a valid git repo
      (validated at :class:`Flow` save time).
    * Exactly one ``is_leader=True`` agent per Flow.
    * ``merge_strategy`` must be compatible with ``kind`` (see
      :func:`_validate_merge_strategy`).
    """

    id: str
    kind: AgentKind
    profile: str | None = None
    command: list[str] | None = None  # only when kind == AgentKind.custom
    # kind=custom only: id of a registered CustomAgent. When set, the scheduler
    # re-resolves ``command``/``resume_command`` from the registry at run time;
    # the inline ``command`` is a save-time snapshot kept for rollback safety
    # (an older backend that doesn't know this field still runs the snapshot).
    custom_agent_ref: str | None = None
    # kind=custom only: native "continue last session" argv used on crash
    # resume. Empty/None → fall back to ``command`` (re-run from scratch in the
    # existing worktree).
    resume_command: list[str] | None = None
    repo: str | None = None  # required for non-OpenClaw; auto for openclaw
    target_branch: str | None = None  # required for non-OpenClaw; default main
    is_leader: bool = False
    merge_strategy: MergeStrategy | None = None  # default resolved by `default_merge_strategy`
    on_failure: OnFailure = OnFailure.retry
    max_retries: int = 2
    dispose_after_done: bool = True
    # Temporary (ad-hoc) agent created inline while authoring a Flow, as opposed
    # to a persistent/managed agent. Temporary agents are NOT registered in the
    # managed/Hermes/OpenClaw stores: at run time they get no ClawTeam profile
    # and no per-agent identity binding (no ``-p`` / config-home env injection).
    # Additive with a safe default → old specs load unchanged. OpenClaw cannot
    # be temporary (it always references a persistent OpenClaw agent).
    is_temporary: bool = False
    # Channel config for kind=external (required for that kind, forbidden
    # otherwise). Safe default None → old specs load unchanged.
    external: ExternalNodeConfig | None = None

    @field_validator("id")
    @classmethod
    def _id_charset(cls, v: str) -> str:
        # Reject anything that wouldn't survive as a ClawTeam agent_name.
        if not v or not all(c.isalnum() or c in "-_" for c in v):
            raise ValueError(
                "agent id must be non-empty and contain only [A-Za-z0-9_-]"
            )
        return v

    @field_validator("target_branch")
    @classmethod
    def _target_branch_charset(cls, v: str | None) -> str | None:
        if v is None:
            return None
        text = v.strip()
        if not text:
            return ""
        if any(ch.isspace() for ch in text):
            raise ValueError("target_branch must not contain whitespace")
        return text

    @model_validator(mode="after")
    def _resolve_defaults(self) -> FlowAgent:
        # Default merge_strategy depends on kind.
        if self.merge_strategy is None:
            if self.kind == AgentKind.openclaw:
                self.merge_strategy = MergeStrategy.agent_self
            elif self.kind == AgentKind.external:
                self.merge_strategy = MergeStrategy.skip
            else:
                self.merge_strategy = MergeStrategy.manual
        # Compatibility check (TUI cannot use agent_self; OpenClaw cannot use manual/auto).
        _validate_merge_strategy(self.kind, self.merge_strategy)
        # External execution nodes: no local process, no worktree, no branch.
        if self.kind == AgentKind.external:
            if self.external is None:
                raise ValueError(
                    f"agent {self.id!r}: kind=external requires an 'external' "
                    "channel configuration"
                )
            if self.is_leader:
                raise ValueError(
                    f"agent {self.id!r}: kind=external cannot be the leader"
                )
            for fld in ("repo", "target_branch", "profile"):
                if getattr(self, fld) not in (None, ""):
                    raise ValueError(
                        f"agent {self.id!r}: kind=external must NOT set {fld!r} "
                        "(external nodes own no worktree/branch)"
                    )
            if self.command:
                raise ValueError(
                    f"agent {self.id!r}: kind=external must NOT set 'command'"
                )
            if self.custom_agent_ref or self.resume_command:
                raise ValueError(
                    f"agent {self.id!r}: kind=external must NOT set "
                    "'custom_agent_ref' / 'resume_command'"
                )
            if self.is_temporary:
                raise ValueError(
                    f"agent {self.id!r}: kind=external cannot be a temporary agent"
                )
        elif self.external is not None:
            raise ValueError(
                f"agent {self.id!r}: 'external' config is only allowed when "
                "kind=external"
            )
        # OpenClaw always references a persistent OpenClaw agent — it can never
        # be a temporary/ad-hoc agent.
        if self.is_temporary and self.kind == AgentKind.openclaw:
            raise ValueError(
                f"agent {self.id!r}: kind=openclaw cannot be a temporary agent"
            )
        # OpenClaw uses its own main workspace; reject explicit repo.
        if self.kind == AgentKind.openclaw and self.repo not in (None, ""):
            raise ValueError(
                f"agent {self.id!r}: kind=openclaw must NOT set 'repo' "
                "(auto-derived from ~/.clawsomeflow/agents/{id}/workspace/)"
            )
        if self.kind == AgentKind.openclaw and self.target_branch not in (None, ""):
            raise ValueError(
                f"agent {self.id!r}: kind=openclaw must NOT set 'target_branch'"
            )
        if (
            self.kind not in (AgentKind.openclaw, AgentKind.external)
            and self.target_branch is None
        ):
            self.target_branch = DEFAULT_TARGET_BRANCH
        # Custom kind requires a command.
        if self.kind == AgentKind.custom and not self.command:
            raise ValueError(
                f"agent {self.id!r}: kind=custom requires a non-empty 'command'"
            )
        # custom_agent_ref / resume_command are custom-only knobs.
        if self.kind != AgentKind.custom and (
            self.custom_agent_ref or self.resume_command
        ):
            raise ValueError(
                f"agent {self.id!r}: 'custom_agent_ref' / 'resume_command' are "
                "only allowed when kind=custom"
            )
        return self


def _validate_merge_strategy(kind: AgentKind, strategy: MergeStrategy) -> None:
    """Reject incompatible merge_strategy / kind combinations."""
    if kind == AgentKind.external:
        if strategy != MergeStrategy.skip:
            raise ValueError(
                f"External agent cannot use merge_strategy={strategy.value!r} "
                "(external nodes own no worktree — only 'skip')"
            )
        return
    if kind == AgentKind.openclaw:
        if strategy in (MergeStrategy.manual, MergeStrategy.auto):
            raise ValueError(
                f"OpenClaw agent cannot use merge_strategy={strategy.value!r} "
                "(only 'agent_self' or 'skip')"
            )
    else:
        if strategy == MergeStrategy.agent_self:
            raise ValueError(
                f"Non-OpenClaw agent (kind={kind.value!r}) cannot use "
                "merge_strategy='agent_self' (reserved for OpenClaw)"
            )


class FlowTask(_ApiBase):
    """One task node in the Flow DAG.

    The ``description`` field is the **canonical** persisted form. The
    UI helper ``output_summary_requirement`` is folded INTO ``description``
    on parse via :func:`merge_description` (separated by the
    :data:`OUTPUT_SUMMARY_MARKER` line). On serialisation we split it
    back out so the front-end can render two distinct text boxes.

    See DEV.md §6.1 "Task description codec".
    """

    id: str
    owner_agent_id: str
    subject: str
    description: str = ""
    output_summary_requirement: str | None = None
    depends_on: list[str] = Field(default_factory=list)
    is_leader_summary: bool = False
    requires_human_checkpoint: bool = False
    # Developer-mode ("开发者模式") per-task auto-merge switch. Only consulted
    # when the Flow is in developer mode (see app/flow_modes.py); ignored
    # otherwise. Default True (auto-merge enabled). OpenClaw tasks are forced to
    # self-merge regardless of this value. Allowed on the leader summary task.
    dev_auto_merge: bool = True
    # Developer-mode per-task "submit PR" switch. Only consulted when the Flow
    # is in developer mode; ignored otherwise. Default False. Fully
    # INDEPENDENT of ``dev_auto_merge`` (no mutual exclusion): both on = the
    # task self-merges into the LOCAL baseline AND the backend pushes the
    # branch + opens a PR against the REMOTE baseline ("local integration +
    # remote review PR"; an empty remote delta is a noop, not a failure).
    # When active, after the task completes the backend pushes the worktree
    # branch and opens a PR against the baseline branch (best-effort — a PR
    # failure never blocks the run and lands the agent in the "pending PR"
    # module instead). Ignored for OpenClaw owners (they always self-merge).
    # Allowed on the leader summary task.
    dev_submit_pr: bool = False
    # User-listed situations in which the executor must treat this task as
    # failed / not executable. Rendered into the dispatch's On Failure section
    # (local agents) or the result-submission section (webhook), so reporting
    # one pauses the Flow. On the leader summary task they mean "the whole Flow
    # failed": the leader still finishes and replies ``FAILED — …``, and the
    # run ends ``failed`` instead of pausing. Human / remote-Flow nodes carry
    # none (FlowSpec clears it).
    failure_criteria: list[str] = Field(default_factory=list)
    # Remote Flows started (never awaited) once this task completes.
    derived_flows: list[DerivedFlow] = Field(default_factory=list)
    # Not enforced: no Flow task is timed (only the user ends a long run). Kept
    # so specs written by older versions — and those versions on rollback —
    # still round-trip the value.
    timeout_seconds: int = 14400

    @field_validator("failure_criteria")
    @classmethod
    def _failure_criteria_clean(cls, v: list[str]) -> list[str]:
        return [item.strip() for item in v if item and item.strip()]

    @field_validator("id")
    @classmethod
    def _id_charset(cls, v: str) -> str:
        if not v or not all(c.isalnum() or c in "-_" for c in v):
            raise ValueError("task id must be non-empty and contain only [A-Za-z0-9_-]")
        return v

    @field_validator("timeout_seconds")
    @classmethod
    def _timeout_positive(cls, v: int) -> int:
        # 0 = "no timeout". External-node tasks are always forced to 0
        # (FlowSpec._external_tasks_never_time_out).
        if v < 0:
            raise ValueError("timeout_seconds must be >= 0 (0 = no timeout)")
        return v

    @model_validator(mode="after")
    def _normalise_description(self) -> FlowTask:
        """Fold the helper field into description (canonical persisted form).

        Idempotent: re-validating an already-merged FlowTask is safe:
        if ``output_summary_requirement`` is empty we pass through; if
        it's set we merge ONCE and clear the helper. The split form is
        re-derived on serialisation by the field_serializers below so
        callers (REST / WebSocket) get back two clean fields.
        """
        if self.output_summary_requirement:
            merged = merge_description(self.description, self.output_summary_requirement)
            object.__setattr__(self, "description", merged)
            object.__setattr__(self, "output_summary_requirement", None)
        if self.is_leader_summary and self.requires_human_checkpoint:
            raise ValueError(
                "leader summary task cannot enable requires_human_checkpoint"
            )
        derived_ids = [d.id for d in self.derived_flows]
        if len(derived_ids) != len(set(derived_ids)):
            raise ValueError(f"task {self.id!r}: derived flow ids must be unique")
        return self

    # Pydantic v2 invokes field_serializers even during nested serialisation
    # (FlowSpec → list[FlowTask]), unlike a ``model_dump`` override. We use
    # them to re-split the canonical merged ``description`` back into the
    # two UI-friendly fields without ever storing the helper separately.

    @field_serializer("description")
    def _ser_description(self, value: str) -> str:
        body, _ = split_description(value)
        return body

    @field_serializer("output_summary_requirement")
    def _ser_output_summary(self, _value: str | None) -> str | None:
        _body, req = split_description(self.description)
        return req


def _check_plain_id(kind: str, value: str) -> str:
    if not value or not all(c.isalnum() or c in "-_" for c in value):
        raise ValueError(f"{kind} id must be non-empty and contain only [A-Za-z0-9_-]")
    return value


class SelectorMode(str, Enum):
    """How a selector picks its branch: the leader judges (headless), or a person chooses."""

    ai = "ai"
    human = "human"


class SelectorBranch(_ApiBase):
    """One packed branch of a :class:`FlowSelector`.

    Its tasks are ordinary :class:`FlowTask` rows of ``FlowSpec.tasks``; the
    branch only groups them and names the one whose report is the branch's
    output. Cross-references are checked at save time
    (``validators.flow._check_selectors`` / ``flow_selectors``), never here,
    so a stored spec always loads.
    """

    id: str
    name: str = ""
    # What makes this the right branch (natural language). Required when the
    # selector's mode is ``ai`` (the leader judges by it).
    condition: str = ""
    task_ids: list[str] = Field(default_factory=list)
    output_task_id: str = ""

    @field_validator("id")
    @classmethod
    def _id_charset(cls, v: str) -> str:
        return _check_plain_id("selector branch", v)


class FlowSelector(_ApiBase):
    """选择器: once every task of ``depends_on`` completed, exactly ONE branch
    runs; the tasks of every other branch are treated as if they did not exist
    (see ``app/flow_selectors.py`` and DEV.md). Tasks downstream of the
    selector depend on the output task of EVERY branch.
    """

    id: str
    name: str = ""
    mode: SelectorMode = SelectorMode.ai
    depends_on: list[str] = Field(default_factory=list)
    branches: list[SelectorBranch] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _id_charset(cls, v: str) -> str:
        return _check_plain_id("selector", v)


class FlowSpec(_ApiBase):
    """Full spec of a Flow: agents + tasks + variables (+ selectors)."""

    agents: list[FlowAgent]
    tasks: list[FlowTask]
    variables: dict[str, str] = Field(default_factory=dict)
    # Additive with a safe default → old specs load unchanged. An older backend
    # ignores the field (and would then run every branch).
    selectors: list[FlowSelector] = Field(default_factory=list)

    @model_validator(mode="after")
    def _external_tasks_never_time_out(self) -> FlowSpec:
        # An external executor's wait is legitimately unbounded: a person, or a
        # remote Flow that is itself paused / waiting on its own human steps
        # (nested waits make any fixed parent timer wrong). Only the user ends
        # such a wait, so the value is forced to 0 — the editor offers no
        # timeout field, so anything here came from a generated default.
        external_ids = {a.id for a in self.agents if a.kind == AgentKind.external}
        for task in self.tasks:
            if task.owner_agent_id in external_ids:
                task.timeout_seconds = 0
        return self

    @model_validator(mode="after")
    def _remote_flow_tasks_carry_no_brief(self) -> FlowSpec:
        # A remote Flow runs on its own goal and task descriptions. Text written
        # on the delegating node would be instructions injected into somebody
        # else's Flow, so a remote_csflow task never carries a description or
        # an output-summary requirement — whatever an older spec / import holds.
        remote_ids = {
            a.id
            for a in self.agents
            if a.kind == AgentKind.external
            and a.external is not None
            and a.external.channel == ExternalChannel.remote_csflow
        }
        for task in self.tasks:
            if task.owner_agent_id in remote_ids:
                task.description = ""
                task.output_summary_requirement = None
        return self

    @model_validator(mode="after")
    def _failure_criteria_need_an_agent_executor(self) -> FlowSpec:
        # A person or a remote Flow is not given failure criteria: the person
        # decides for themselves, and a remote Flow takes no instructions.
        no_criteria_ids = {
            a.id
            for a in self.agents
            if a.kind == AgentKind.external
            and a.external is not None
            and a.external.channel in (ExternalChannel.human, ExternalChannel.remote_csflow)
        }
        for task in self.tasks:
            if task.owner_agent_id in no_criteria_ids:
                task.failure_criteria = []
        return self

    @model_validator(mode="after")
    def _derived_flow_ids_do_not_shadow_tasks(self) -> FlowSpec:
        # A param report is addressed ``csflow-remote-params: <task> <target>``,
        # where the target is a downstream task id OR a derived flow id.
        task_ids = {t.id for t in self.tasks}
        for task in self.tasks:
            for derived in task.derived_flows:
                if derived.id in task_ids:
                    raise ValueError(
                        f"task {task.id!r}: derived flow id {derived.id!r} "
                        "collides with a task id"
                    )
        return self


class PendingMerge(_ApiBase):
    """Per-agent merge waiting for user review (manual mode)."""

    agent_id: str
    branch: str
    target_branch: str = DEFAULT_TARGET_BRANCH
    #: Main repository directory merges land in (not the branch name).
    repo_root: str = ""
    diff_summary: dict[str, Any] = Field(default_factory=dict)
    leader_suggestion: str = ""


# ──────────────────────────────────────────────────────────────────────
# Top-level persisted entities (SQLModel tables)
# ──────────────────────────────────────────────────────────────────────


class _SQLBase(SQLModel):
    """Base for top-level SQLModel tables (snake_case columns)."""

    pass


class Flow(_SQLBase, table=True):
    """A Flow definition (DAG of agents + tasks).

    Persistence layout: top-level fields → SQL columns; ``spec`` is stored as
    a JSON blob (sqlite TEXT). The Flow JSON file under
    ``~/.clawsomeflow/.flows/{id}.json`` is treated as a backup / portability
    copy; the SQL row is the source of truth.
    """

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("flow"))
    name: str = SQLField(index=True)
    description: str = ""
    version: int = SQLField(default=1)  # optimistic locking; bumped on every PUT
    cleanup_team_on_finish: bool = True
    spec: dict[str, Any] = SQLField(sa_column=Column(JSON, nullable=False), default_factory=dict)
    owner_user: str = SQLField(index=True)
    created_at: datetime = SQLField(default_factory=_now, nullable=False)
    updated_at: datetime = SQLField(default_factory=_now, nullable=False)

    def parsed_spec(self) -> FlowSpec:
        """Parse and validate the raw ``spec`` JSON into a :class:`FlowSpec`."""
        return FlowSpec.model_validate(self.spec)

    def with_spec(self, spec: FlowSpec) -> Flow:
        """Return *self* with ``spec`` set from a validated :class:`FlowSpec`."""
        self.spec = spec.model_dump(mode="json", by_alias=False)
        return self


class FlowRun(_SQLBase, table=True):
    """A single execution instance of a Flow."""

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("run"))
    flow_id: str = SQLField(index=True, foreign_key="flow.id")
    flow_version: int
    team_name: str = SQLField(index=True, unique=True)  # csflow-{run_id_short}
    status: RunStatus = SQLField(default=RunStatus.pending, index=True)
    inputs: dict[str, Any] = SQLField(sa_column=Column(JSON), default_factory=dict)
    user: str = SQLField(index=True)
    started_at: datetime = SQLField(default_factory=_now, nullable=False)
    finished_at: datetime | None = None
    pending_merges: list[dict[str, Any]] | None = SQLField(
        sa_column=Column(JSON, nullable=True), default=None
    )
    # True when this Run was triggered by a timed schedule. Scheduled runs
    # self-merge in-task and skip the user merge-review + complaint phases
    # (see scheduler/finalize.py + scheduler/prompts.py). Safe default keeps
    # legacy rows / upgrade-only DBs valid (missing column → False).
    is_scheduled: bool = SQLField(default=False)


class FlowRunSchedule(_SQLBase, table=True):
    """User-defined timed workflow trigger configuration."""

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("sched"))
    user: str = SQLField(index=True)
    name: str = ""
    # ``parallel`` -> trigger all configured Flows together.
    # ``serial`` -> wait each triggered Run reaches terminal before next.
    run_mode: str = SQLField(default="serial")
    # ``once`` -> auto-delete after one execution.
    # ``recurring`` -> keep and shift ``next_run_at`` by ``interval_days``.
    execute_mode: str = SQLField(default="once")
    interval_days: int | None = None
    next_run_at: datetime = SQLField(index=True)
    items: list[dict[str, Any]] = SQLField(sa_column=Column(JSON), default_factory=list)
    created_at: datetime = SQLField(default_factory=_now, nullable=False)
    updated_at: datetime = SQLField(default_factory=_now, nullable=False)


class RunEvent(_SQLBase, table=True):
    """Append-only Run event log (drives the WebSocket stream)."""

    id: int | None = SQLField(default=None, primary_key=True)
    run_id: str = SQLField(index=True, foreign_key="flowrun.id")
    ts: datetime = SQLField(default_factory=_now, nullable=False, index=True)
    type: str = SQLField(index=True)  # see API.md "events" list
    agent_id: str | None = None
    task_id: str | None = None
    payload: dict[str, Any] = SQLField(sa_column=Column(JSON), default_factory=dict)


class FlowRunScheduleExecution(_SQLBase, table=True):
    """One execution attempt record of a timed Flow schedule."""

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("schedx"))
    schedule_id: str = SQLField(index=True)
    schedule_name: str = ""
    user: str = SQLField(index=True)
    run_mode: str = SQLField(default="serial")
    execute_mode: str = SQLField(default="once")
    status: str = SQLField(default="running", index=True)
    total_items: int = 0
    succeeded_items: int = 0
    failed_items: int = 0
    skipped_items: int = 0
    run_ids: list[str] = SQLField(sa_column=Column(JSON), default_factory=list)
    item_results: list[dict[str, Any]] = SQLField(sa_column=Column(JSON), default_factory=list)
    started_at: datetime = SQLField(default_factory=_now, nullable=False, index=True)
    finished_at: datetime | None = None


class OpenclawAgent(_SQLBase, table=True):
    """A user OpenClaw agent governed by ClawsomeFlow.

    ``id`` here is BOTH the OpenClaw agent id AND the :class:`FlowAgent.id`
    used when this agent participates in a Flow. There's exactly one
    canonical id per OpenClaw agent.
    """

    id: str = SQLField(primary_key=True)  # = openclaw agent id (no auto prefix)
    name: str
    description: str = ""
    team_id: str = SQLField(default="", index=True)
    workspace_path: str  # = ~/.clawsomeflow/agents/{id}/workspace/
    openclaw_config_snapshot: dict[str, Any] = SQLField(
        sa_column=Column(JSON), default_factory=dict
    )
    created_by_user: str = SQLField(index=True)
    nl_prompt: str = ""
    created_at: datetime = SQLField(default_factory=_now, nullable=False)


class OpenclawTeam(_SQLBase, table=True):
    """Internal team grouping for user-managed OpenClaw agents.

    Despite the ``Openclaw`` prefix this is a ClawsomeFlow-only grouping
    concept shared across agent platforms (OpenClaw + Hermes). A unified
    cross-platform board is future work.
    """

    id: str = SQLField(primary_key=True)  # generated as ``csfow-group-xx``
    name: str
    created_by_user: str = SQLField(index=True)
    created_at: datetime = SQLField(default_factory=_now, nullable=False)


class HermesAgent(_SQLBase, table=True):
    """A user Hermes agent governed by ClawsomeFlow.

    ``id`` here is BOTH the Hermes **profile name** (``hermes -p <id>``) AND
    the :class:`FlowAgent.id` used when this agent participates in a Flow.
    There's exactly one canonical id per Hermes agent. Hermes owns its own
    state under ``~/.hermes/profiles/{id}/`` (the ``profile_root``); we only
    drive it through the ``hermes`` CLI and never write into that home for our
    own bookkeeping. ``team_id`` references :class:`OpenclawTeam.id` (the
    shared grouping).
    """

    id: str = SQLField(primary_key=True)  # = hermes profile name (no auto prefix)
    name: str
    description: str = ""
    team_id: str = SQLField(default="", index=True)
    profile_root: str  # = ~/.hermes/profiles/{id}
    created_by_user: str = SQLField(index=True)
    nl_prompt: str = ""
    created_at: datetime = SQLField(default_factory=_now, nullable=False)


class CustomAgent(_SQLBase, table=True):
    """A user-registered custom CLI agent (我的团队 → 自定义Agent).

    A CustomAgent is a *product-layer registry row*: it names an arbitrary
    agentic CLI that satisfies the ClawsomeFlow/ClawTeam TUI contract
    (interactive composer in tmux, accepts pasted multi-line prompt + Enter,
    can run shell commands, fully auto-approving). The scheduler drives it via
    the existing ``AgentKind.custom`` + :class:`TmuxLiveSession` path — no new
    scheduling branch. ``id`` doubles as the :class:`FlowAgent.custom_agent_ref`
    used when this agent participates in a Flow.

    All ``*_command`` columns store argv lists (shlex-parsed at the API layer).
    Optional columns use the empty list / empty string as "unset".
    """

    id: str = SQLField(primary_key=True)  # slug derived from name; [A-Za-z0-9_-]
    name: str
    description: str = ""
    # Interactive TUI spawn argv (must carry its own auto-approve flags; we
    # never inject permission flags for custom agents).
    spawn_command: list[str] = SQLField(sa_column=Column(JSON), default_factory=list)
    # Native "continue last session" argv for crash resume; [] → spawn_command.
    resume_command: list[str] = SQLField(sa_column=Column(JSON), default_factory=list)
    # One-shot headless argv (chat + headless fills); "{message}" placeholder,
    # or the message is appended as the final argument. [] → chat disabled.
    headless_command: list[str] = SQLField(sa_column=Column(JSON), default_factory=list)
    # Headless "continue previous headless session" argv; [] → headless_command
    # (each chat turn independent).
    headless_resume_command: list[str] = SQLField(
        sa_column=Column(JSON), default_factory=list
    )
    # Stable text (substring or regex) shown by the TUI once its composer is
    # ready; "" → the generic prompt patterns in scheduler.sessions.tmux_ready.
    ready_pattern: str = ""
    # Default cwd for the chat dialog; "" → user home.
    chat_workdir: str = ""
    created_by_user: str = SQLField(index=True)
    created_at: datetime = SQLField(default_factory=_now, nullable=False)


class AgentStoreOwnership(_SQLBase, table=True):
    """One user entitlement for one Agent Store listing."""

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("storeown"))
    owner_user: str = SQLField(index=True)
    listing_id: str = SQLField(index=True)
    listing_type: str = SQLField(index=True)  # "single" | "team"
    title: str = ""
    acquired_via: AgentStoreAcquisitionMode = SQLField(
        default=AgentStoreAcquisitionMode.join,
        index=True,
    )
    source_repo: str = ""          # "{owner}/{repo}@{ref}"
    source_manifest_path: str = ""  # listing manifest path inside repo
    listing_snapshot: dict[str, Any] = SQLField(
        sa_column=Column(JSON),
        default_factory=dict,
    )
    acquired_at: datetime = SQLField(default_factory=_now, nullable=False)


class AgentStoreOrder(_SQLBase, table=True):
    """Order record for paid Store listings (payment integration placeholder)."""

    id: str = SQLField(primary_key=True, default_factory=lambda: _new_id("storeord"))
    owner_user: str = SQLField(index=True)
    listing_id: str = SQLField(index=True)
    status: AgentStoreOrderStatus = SQLField(default=AgentStoreOrderStatus.pending, index=True)
    currency: str = "USD"
    amount: float = 0.0
    is_mock: bool = False
    payment_provider: str | None = None
    external_payment_id: str | None = None
    created_at: datetime = SQLField(default_factory=_now, nullable=False)
    updated_at: datetime = SQLField(default_factory=_now, nullable=False)


class TaskDecomposeRequest(_SQLBase, table=True):
    """Tracks an async "AI decompose Flow goal into tasks" request.

    Created when a user clicks "🤖 AI Decompose" in the Flow editor.
    Updated for an OpenClaw leader via ``POST /api/internal/task-decompose/
    commit`` (the dispatch prompt instructs it to curl the result back); for a
    non-OpenClaw leader the server parses the one-shot CLI's stdout directly.

    The request targets one leader agent selected in Flow editor. OpenClaw
    leaders use the decomposer skill path; non-OpenClaw leaders receive an
    explicit callback protocol prompt.

    Result fields hold the **proposed** spec; the front-end then renders
    it into the Flow editor for the user to review / edit. We don't
    write a Flow row from this — the user must hit Save.
    """

    request_id: str = SQLField(primary_key=True, default_factory=lambda: _new_id(""))
    user: str = SQLField(index=True)
    goal: str = ""                              # user prose ("I want a flow that…")
    leader_agent_id: str                        # selected leader id in editor
    existing_agents: list[dict[str, Any]] = SQLField(
        sa_column=Column(JSON), default_factory=list,
    )                                           # hint: agents already in editor
    existing_tasks: list[dict[str, Any]] = SQLField(
        sa_column=Column(JSON), default_factory=list,
    )                                           # hint: tasks already in editor
    status: TaskDecomposeStatus = SQLField(
        default=TaskDecomposeStatus.pending, index=True,
    )
    result_agents: list[dict[str, Any]] | None = SQLField(
        sa_column=Column(JSON, nullable=True), default=None,
    )
    result_tasks: list[dict[str, Any]] | None = SQLField(
        sa_column=Column(JSON, nullable=True), default=None,
    )
    error_code: str | None = None
    error_message: str | None = None
    created_at: datetime = SQLField(default_factory=_now, nullable=False)
    updated_at: datetime = SQLField(default_factory=_now, nullable=False)
    expires_at: datetime                        # = created_at + token TTL


class ChatMessageRow(_SQLBase, table=True):
    """One persisted single-agent direct-chat message (OpenClaw + Hermes WebUI).

    History used to live only in an in-memory cache, so it vanished on every
    service restart. It is now persisted here so the transcript survives
    restarts and a ``重置对话`` (reset) can keep the prior conversation.

    ``conversation_key`` is intentionally **revision-free** (the base
    ``naming.*_user_chat_session_id``), decoupled from the runtime session id:
    an OpenClaw reset rotates the ``--session-id`` (revision suffix) but the
    transcript stays under the same conversation key, so old messages keep
    showing with a ``session_divider`` row marking the boundary.
    """

    id: int | None = SQLField(default=None, primary_key=True)  # autoincrement
    conversation_key: str = SQLField(index=True)
    role: str = ""  # user | assistant | system
    kind: str = SQLField(default="")  # "" = normal message, "session_divider"
    content: str = ""
    attachments: list[dict[str, Any]] = SQLField(
        sa_column=Column(JSON, nullable=False), default_factory=list
    )
    ts: int = SQLField(default=0)  # epoch ms when the message was recorded
    created_at: datetime = SQLField(default_factory=_now, nullable=False)


class OpenclawAgentRequest(_SQLBase, table=True):
    """Legacy table for historical async OpenClaw creation requests."""

    request_id: str = SQLField(primary_key=True, default_factory=lambda: _new_id(""))
    user: str = SQLField(index=True)
    nl_prompt: str  # raw user prompt (for audit / retry)
    status: OpenclawRequestStatus = SQLField(
        default=OpenclawRequestStatus.pending, index=True,
    )
    requested_agent_id: str | None = None  # set on commit when known
    error_code: str | None = None
    error_message: str | None = None
    created_at: datetime = SQLField(default_factory=_now, nullable=False)
    updated_at: datetime = SQLField(default_factory=_now, nullable=False)
    expires_at: datetime  # = created_at + token TTL; rows past this go to timed_out


__all__ = [
    # enums
    "AgentKind",
    "MergeStrategy",
    "OnFailure",
    "RunStatus",
    "OpenclawRequestStatus",
    "AgentStoreAcquisitionMode",
    "AgentStoreOrderStatus",
    "TaskDecomposeStatus",
    "ExternalChannel",
    "NON_TUI_KINDS",
    # nested
    "ExternalNodeConfig",
    "DerivedFlow",
    "FlowAgent",
    "FlowTask",
    "FlowSpec",
    "PendingMerge",
    # tables
    "Flow",
    "FlowRun",
    "FlowRunSchedule",
    "RunEvent",
    "OpenclawAgent",
    "OpenclawTeam",
    "HermesAgent",
    "AgentStoreOwnership",
    "AgentStoreOrder",
    "OpenclawAgentRequest",
    "TaskDecomposeRequest",
    "ChatMessageRow",
    # helpers
    "_new_id",  # re-exported for tests
]
