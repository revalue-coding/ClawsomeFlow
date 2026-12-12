"""Single source of truth for scheduler-internal ``FlowRun.inputs`` keys.

These markers ride inside ``run.inputs`` (survives restarts + old-version
round-trips because it is plain JSON) and were historically re-declared in
``controller`` / ``finalize`` / ``engine`` / ``api.runs``. Any drift between
those copies silently breaks the review/complaint hand-off, so every module
must import the constants from here.

* :data:`POST_COMPLAINT_STATUS_KEY` — the terminal :class:`RunStatus` value a
  run should adopt once the user complaint phase finishes.
* :data:`POST_REVIEW_TERMINAL_STATUS_KEY` — the terminal status recorded when
  a run enters ``awaiting_user_review`` after an abort / task failure.
* :data:`PRESERVE_WORKTREE_AGENT_IDS_KEY` — agent ids whose worktrees must
  survive terminal team cleanup (merge-conflict follow-up).
* :data:`REVERTED_MERGE_AGENT_IDS_KEY` — agent ids whose run-diff merges the user
  reverted ("撤销合入"); excluded from the post-run Run-diff module.
* :data:`DEV_PR_FAILED_AGENT_IDS_KEY` — developer-mode runs only: non-OpenClaw
  agent ids whose backend auto-PR (``dev_submit_pr`` task completed → push +
  ``gh pr create``) FAILED. Best-effort PR failures never block the run, but
  the agent is surfaced in the Run detail "待提交PR" module so the user can
  retry manually. Written by the controller's auto-PR hook; cleared for an
  agent when a (manual or automatic) PR succeeds.
* :data:`RUN_PR_RECORDS_KEY` — append-only list of PR records for a run:
  ``{"agent_id", "task_id" (or null), "branch", "target_branch", "repo_root",
  "pr_url", "source" ("auto"|"manual"), "at"}``. Powers the PR entries in the
  Run detail "本次执行的修改" module. On read, the API additionally discovers
  PRs opened out-of-band (e.g. by the agent itself) via ``gh pr list`` and
  merges them in — the module never distinguishes who opened a PR.
* :data:`DEV_PENDING_PR_AGENT_IDS_KEY` — developer-mode runs only: non-OpenClaw
  agent ids that owned at least one no-merge (``devAutoMerge=false``, and not a
  ``dev_submit_pr`` task) task, unioned at finalize with
  :data:`DEV_PR_FAILED_AGENT_IDS_KEY`.
  Their worktrees survive terminal cleanup so the user can inspect / one-click
  PR / discard them from the Run detail "PR" module. Written at finalize time,
  so it doubles as the "this run executed in developer mode" record (a Flow
  later switched to dev mode never grows this marker retroactively).
* :data:`FAILED_AUTO_MERGE_AGENT_IDS_KEY` — easy / developer manual runs: agent
  ids that were supposed to self-merge in-task but did not land on the baseline
  while the worktree still has mergeable content. Worktrees survive terminal
  cleanup for the Run detail "failed auto-merge" module (view diff / merge /
  discard). Written at finalize when entering ``awaiting_user_complaint``.
* :data:`UNATTENDED_KEY` — set at trigger time (value ``"true"``) to mark a run
  as **unattended**: no human in the loop, so the scheduler skips the merge
  review, complaint and human-checkpoint phases and drives straight to a
  terminal status (exactly like a timed-schedule run). Used by MCP-triggered
  runs and ``csflow runs start --unattended``. This is orthogonal to
  ``FlowRun.is_scheduled`` (which stays reserved for *timed* triggers set only
  by ``services/run_schedules.py``); behavioural decisions consult the union of
  the two via :func:`run_is_unattended`, so a run's execution *mode*
  (normal / easy / dev) is untouched — an unattended dev run still runs as dev.
* :data:`DELEGATE_ORIGIN_KEY` — set by ``POST /api/external/delegate`` on every
  run this instance executes on behalf of a remote ClawsomeFlow. Value is a JSON
  string ``{"pairTokenName": ..., "sourceRunId": ..., "sourceTaskId": ...}``. It
  is what authorises ``GET /api/external/delegated-runs/{id}``: the origin polls
  us for the result (protocol v2 is outbound-only in both directions), and a
  pairing credential may only read the runs it delegated itself.
* :data:`EXTERNAL_CALLBACK_KEY` — **legacy** push companion to the above, set
  only when a pre-v2 origin supplied ``callbackUrl``/``callbackToken``. Value is
  a JSON string ``{"url": ..., "token": ...}``; when the run reaches a terminal
  status the storage ``run_update`` hook POSTs the leader report back to that
  URL (see ``app.services.external_tasks.prepare_delegate_callback``).
* :data:`EXTERNAL_CALLBACK_SENT_KEY` — ISO timestamp in-flight/success dedupe
  marker for the delegate callback (stamped when prepare queues the POST;
  cleared on exhausted failure so a later ``run_update`` / upgrade can retry).
* :data:`PAUSE_STATE_KEY` — set while a run sits in ``RunStatus.paused``. Value
  is a JSON object ``{"reason": user|failure|internal_error|drain,
  "detail": str, "failure_inbox_message": str (optional),
  "failure_task_id" / "failure_task_subject" / "failure_agent_id" /
  "failure_signal" / "failure_detail" (optional, when reason=failure),
  "at": iso, "needs_confirmation": bool}`` describing WHY the
  run was parked, so the Run detail page can render a "why paused" banner (and
  the scenario-9 ``internal_error`` confirmation hint). Written by the pause
  finalize branch; cleared on ``继续执行`` (resume) and on 终止执行流 (terminate).
* :data:`FAILURE_GUIDANCE_KEY` — **single-slot staging area** for the extra
  guidance a user types on the failure pause banner ("明确失败原因后可以在此处添加
  对 agent 的额外指导"). Value is a JSON object ``{"task_id": str, "text": str,
  "at": iso}``. Written by ``POST /api/runs/{id}/continue`` (failure pauses
  only), read back by the resumed controller and injected into THAT task's next
  dispatch prompt, then dropped the moment the re-dispatch succeeds — so it is
  never reused by a later dispatch. A second guidance simply overwrites the slot.
* :data:`CHECKPOINT_STATE_KEY` — set alongside :data:`PAUSE_STATE_KEY` while a
  run is parked, snapshotting the controller's in-memory human-checkpoint
  approval state so a resumed controller does NOT re-open an already-approved
  checkpoint (``_checkpoint_passed_tasks`` / ``_checkpoint_approved_summaries``
  are otherwise process-local and would be lost across a pause/resume, making a
  completed+approved upstream re-prompt the user). Value is a JSON object
  ``{"passed": [task_id, ...], "summaries": {task_id: summary|null}}``. Written
  by the pause finalize branch (only when there is approval state to save);
  restored + cleared in ``prepare_resume`` (继续执行). Safe default = absent
  (fresh controller starts with empty approval sets, so old runs load fine).

* :data:`LEADER_FAILURE_KEY` — ``{"reason", "at"?, "base_status"?}``: the
  leader's summary reply started with ``FAILED`` (the whole run failed by its
  judgement). Written once the summary completes; every "finished normally"
  terminal flip goes through :func:`settle_success_status`, which turns
  ``completed*`` into ``failed`` and records the replaced status as
  ``base_status`` (read by :func:`cleanup_terminal_status`). Old versions
  ignore the key.

* :data:`SELECTOR_STATE_KEY` — 选择器 state ``{"decided": {selector_id:
  {"branch", "source", "reason"?, "at"?}}, "waiting": {selector_id: {"why",
  "detail"?, "at"?}}}``. ``decided`` is written ONCE per selector (by the
  controller when the leader picks, or by ``POST /api/runs/{id}/selectors/
  {sid}/choose`` when a person does) BEFORE any task of the chosen branch is
  dispatched, and never changes; every reader that needs "which tasks did this
  run leave out" (controller, finalize, complaint phase, run detail) derives it
  from here via ``app.flow_selectors``. ``waiting`` lists selectors that wait
  for a person. Safe default = absent (no selector decided).

NOTE: the string values are a persisted on-disk contract (existing user DBs
contain them) — never rename the values, only the Python symbols.
"""

from __future__ import annotations

import json
from typing import Any

POST_COMPLAINT_STATUS_KEY = "_csflow_post_complaint_final_status"
POST_REVIEW_TERMINAL_STATUS_KEY = "_csflow_post_review_terminal_status"
PRESERVE_WORKTREE_AGENT_IDS_KEY = "_csflow_preserve_worktree_agent_ids"
REVERTED_MERGE_AGENT_IDS_KEY = "_csflow_reverted_merge_agent_ids"
DEV_PENDING_PR_AGENT_IDS_KEY = "_csflow_dev_pending_pr_agent_ids"
DEV_PR_FAILED_AGENT_IDS_KEY = "_csflow_dev_pr_failed_agent_ids"
RUN_PR_RECORDS_KEY = "_csflow_run_pr_records"
FAILED_AUTO_MERGE_AGENT_IDS_KEY = "_csflow_failed_auto_merge_agent_ids"
UNATTENDED_KEY = "_csflow_unattended"
DELEGATE_ORIGIN_KEY = "_csflow_delegate_origin"
EXTERNAL_CALLBACK_KEY = "_csflow_external_callback"
EXTERNAL_CALLBACK_SENT_KEY = "_csflow_external_callback_sent_at"
PAUSE_STATE_KEY = "_csflow_pause_state"
CHECKPOINT_STATE_KEY = "_csflow_checkpoint_state"
FAILURE_GUIDANCE_KEY = "_csflow_failure_guidance"
LEADER_FAILURE_KEY = "_csflow_leader_failure"
#: 选择器 state: ``{"decided": {selector_id: {branch, source, reason, at}},
#: "waiting": {selector_id: {why, detail, at}}}``. ``decided`` is the ONLY
#: source of which branch a run took (and so of which tasks it excludes); a
#: decision is final for the run. See app/flow_selectors.py.
SELECTOR_STATE_KEY = "_csflow_selector_state"

#: Hard cap on the staged guidance text (prompt hygiene; the box is meant for a
#: short instruction, not a document).
FAILURE_GUIDANCE_MAX_CHARS = 4000

#: Allowed ``reason`` values in the :data:`PAUSE_STATE_KEY` blob.
PAUSE_REASON_USER = "user"                # user pressed 暂停执行
PAUSE_REASON_FAILURE = "failure"          # backend detected a task failure
PAUSE_REASON_INTERNAL_ERROR = "internal_error"  # scheduler exception (scenario 9)
PAUSE_REASON_DRAIN = "drain"              # pre-stop / upgrade drain parked it
PAUSE_REASON_SELECTOR = "selector"        # a 选择器 needs a person to pick its branch


def pause_reason_rank(reason: str) -> int:
    """Authority rank for a pause reason (higher wins).

    ``drain`` is weakest: a user / failure / internal_error pause that races a
    pre-stop drain on the same controller must keep the human-facing reason
    (otherwise a restart after 暂停执行 falsely shows "paused for upgrade").
    """
    r = str(reason or "").strip()
    if r == PAUSE_REASON_DRAIN:
        return 0
    if r in (PAUSE_REASON_USER, PAUSE_REASON_SELECTOR):
        return 2
    if r in (PAUSE_REASON_FAILURE, PAUSE_REASON_INTERNAL_ERROR):
        return 3
    return 1


def pause_reason_outranks(new: str, old: str) -> bool:
    """True when *new* should replace an already-recorded *old* pause reason."""
    return pause_reason_rank(new) > pause_reason_rank(old)


def coalesce_reverted_merge_markers(run: Any, storage: Any) -> None:
    """Union DB ``REVERTED_MERGE_AGENT_IDS_KEY`` into *run.inputs* in place.

    The live :class:`RunController` may hold a stale ``run.inputs`` while the
    API writes 撤销合入 markers (common on abort: user reverts, then finalize
    persists the in-memory blob and would otherwise wipe the marker). Call
    before any ``run_update`` that might overwrite inputs from a long-lived
    controller object. Duck-typed to stay import-cycle-free.
    """
    run_id = getattr(run, "id", None)
    if not run_id or storage is None or not hasattr(storage, "run_get"):
        return
    try:
        db_run = storage.run_get(run_id)
    except Exception:
        return
    if db_run is None:
        return
    local = dict(getattr(run, "inputs", None) or {})
    db_inputs = getattr(db_run, "inputs", None) or {}

    def _as_set(raw: Any) -> set[str]:
        if not isinstance(raw, list):
            return set()
        return {str(a).strip() for a in raw if str(a or "").strip()}

    merged = _as_set(local.get(REVERTED_MERGE_AGENT_IDS_KEY)) | _as_set(
        db_inputs.get(REVERTED_MERGE_AGENT_IDS_KEY),
    )
    # Append-only PR records: union DB + local (dedupe on agent+url) so a
    # controller persist never drops a record written by the API (and the
    # API read-modify-write in append_run_pr_record covers the other direction).
    def _records(raw: Any) -> list[dict]:
        return [dict(r) for r in raw if isinstance(r, dict)] if isinstance(raw, list) else []

    rec_seen: set[tuple[str, str]] = set()
    rec_merged: list[dict] = []
    for r in _records(db_inputs.get(RUN_PR_RECORDS_KEY)) + _records(
        local.get(RUN_PR_RECORDS_KEY)
    ):
        key = (str(r.get("agent_id") or ""), str(r.get("pr_url") or ""))
        if key in rec_seen:
            continue
        rec_seen.add(key)
        rec_merged.append(r)
    if rec_merged:
        local[RUN_PR_RECORDS_KEY] = rec_merged
    if not merged:
        run.inputs = local
        return
    local[REVERTED_MERGE_AGENT_IDS_KEY] = sorted(merged)
    run.inputs = local


def run_is_unattended(run: Any) -> bool:
    """Whether *run* executes without a human in the loop.

    True for both timed-schedule runs (``FlowRun.is_scheduled``) and runs
    explicitly flagged unattended at trigger time (the :data:`UNATTENDED_KEY`
    marker in ``run.inputs`` — MCP / ``--unattended``). Every *behavioural*
    is-this-run-unattended decision in the scheduler (finalize phase selection,
    in-task self-merge, human-checkpoint bypass) must go through this predicate
    rather than reading ``is_scheduled`` directly.

    Duck-typed on purpose (no ``FlowRun`` import) to stay import-cycle-free.
    """
    if bool(getattr(run, "is_scheduled", False)):
        return True
    inputs = getattr(run, "inputs", None) or {}
    return str(inputs.get(UNATTENDED_KEY, "")).strip().lower() == "true"


def read_failed_auto_merge_agent_ids(run: Any) -> set[str]:
    """Agent ids in the failed in-task auto-merge module (easy/dev manual runs)."""
    raw = (getattr(run, "inputs", None) or {}).get(FAILED_AUTO_MERGE_AGENT_IDS_KEY)
    if not isinstance(raw, list):
        return set()
    return {str(a).strip() for a in raw if str(a or "").strip()}


def read_dev_pr_failed_agent_ids(run: Any) -> set[str]:
    """Agent ids whose backend auto-PR failed (developer-mode runs)."""
    raw = (getattr(run, "inputs", None) or {}).get(DEV_PR_FAILED_AGENT_IDS_KEY)
    if not isinstance(raw, list):
        return set()
    return {str(a).strip() for a in raw if str(a or "").strip()}


def write_dev_pr_failed_agent_ids(run: Any, agent_ids: set[str]) -> None:
    """Replace the auto-PR-failed marker in place (drops the key when empty)."""
    inputs = dict(getattr(run, "inputs", None) or {})
    cleaned = sorted({str(a).strip() for a in agent_ids if str(a or "").strip()})
    if cleaned:
        inputs[DEV_PR_FAILED_AGENT_IDS_KEY] = cleaned
    else:
        inputs.pop(DEV_PR_FAILED_AGENT_IDS_KEY, None)
    run.inputs = inputs


def read_run_pr_records(run: Any) -> list[dict[str, Any]]:
    """PR records for the run (append-only; safe default ``[]``)."""
    raw = (getattr(run, "inputs", None) or {}).get(RUN_PR_RECORDS_KEY)
    if not isinstance(raw, list):
        return []
    return [dict(r) for r in raw if isinstance(r, dict)]


def append_run_pr_record(run: Any, storage: Any, record: dict[str, Any]) -> None:
    """Append *record* to the run's PR records and persist immediately.

    Read-modify-write against the DB copy first, so a concurrent controller
    holding a stale ``run.inputs`` does not clobber records written from the
    API side (and vice versa). De-duplicates on ``(agent_id, pr_url)`` — the
    same PR is never recorded twice. Also mutates ``run.inputs`` in place so
    the caller's object stays current.
    """
    url = str(record.get("pr_url") or "").strip()
    agent_id = str(record.get("agent_id") or "").strip()
    if not url or not agent_id:
        return
    existing: list[dict[str, Any]] = []
    if storage is not None and hasattr(storage, "run_get"):
        try:
            db_run = storage.run_get(getattr(run, "id", None))
            if db_run is not None:
                existing = read_run_pr_records(db_run)
        except Exception:
            existing = read_run_pr_records(run)
    else:
        existing = read_run_pr_records(run)
    seen = {
        (str(r.get("agent_id") or ""), str(r.get("pr_url") or "")) for r in existing
    }
    if (agent_id, url) in seen:
        run.inputs = {**dict(getattr(run, "inputs", None) or {}), RUN_PR_RECORDS_KEY: existing}
        return
    blob = {
        "agent_id": agent_id,
        "task_id": (str(record["task_id"]) if record.get("task_id") else None),
        "branch": str(record.get("branch") or ""),
        "target_branch": str(record.get("target_branch") or ""),
        "repo_root": str(record.get("repo_root") or ""),
        "pr_url": url,
        "source": str(record.get("source") or "auto"),
        "at": str(record.get("at") or ""),
    }
    merged = existing + [blob]
    run.inputs = {**dict(getattr(run, "inputs", None) or {}), RUN_PR_RECORDS_KEY: merged}
    if storage is not None and hasattr(storage, "run_update"):
        storage.run_update(run)


def write_pause_state(
    run: Any,
    *,
    reason: str,
    detail: str = "",
    failure_inbox_message: str = "",
    failure_task_id: str = "",
    failure_task_subject: str = "",
    failure_agent_id: str = "",
    failure_signal: str = "",
    failure_detail: str = "",
    needs_confirmation: bool = False,
    at: str | None = None,
) -> None:
    """Stamp the :data:`PAUSE_STATE_KEY` blob onto ``run.inputs`` in place.

    ``at`` should be an ISO-8601 string; callers pass one because the scheduler
    context forbids ``datetime.now`` in some paths — but it is optional and left
    absent when unavailable (UI falls back to ``run.finished_at``).

    Never **downgrades** an already-stamped stronger reason to ``drain`` (or any
    weaker reason): the pause API may eagerly persist ``user`` before finalize,
    and a racing pre-stop drain must not clobber that banner text.
    """
    inputs = dict(getattr(run, "inputs", None) or {})
    existing = inputs.get(PAUSE_STATE_KEY)
    new_reason = str(reason or "")
    if isinstance(existing, dict):
        old_reason = str(existing.get("reason") or "")
        if old_reason and pause_reason_rank(old_reason) > pause_reason_rank(new_reason):
            return
    blob: dict[str, Any] = {"reason": new_reason, "detail": str(detail or "")}
    inbox = str(failure_inbox_message or "").strip()
    if inbox:
        blob["failure_inbox_message"] = inbox
    tid = str(failure_task_id or "").strip()
    if tid:
        blob["failure_task_id"] = tid
    subj = str(failure_task_subject or "").strip()
    if subj:
        blob["failure_task_subject"] = subj
    aid = str(failure_agent_id or "").strip()
    if aid:
        blob["failure_agent_id"] = aid
    sig = str(failure_signal or "").strip()
    if sig:
        blob["failure_signal"] = sig
    fdetail = str(failure_detail or "").strip()
    if fdetail:
        blob["failure_detail"] = fdetail
    if needs_confirmation:
        blob["needs_confirmation"] = True
    if at:
        blob["at"] = str(at)
    inputs[PAUSE_STATE_KEY] = blob
    run.inputs = inputs


def read_delegate_origin(run: Any) -> dict[str, Any] | None:
    """Return the delegation record stamped by ``POST /api/external/delegate``.

    ``None`` when this run was not delegated by a remote ClawsomeFlow. The blob
    is written as a JSON *string* (see :data:`DELEGATE_ORIGIN_KEY`), but a dict
    is accepted too so a hand-edited / future-shape marker still loads. A
    malformed value degrades to ``None`` rather than raising — the marker also
    gates ``GET /api/external/delegated-runs/{id}``, and a run that cannot prove
    its origin must simply look undelegated.
    """
    raw = (getattr(run, "inputs", None) or {}).get(DELEGATE_ORIGIN_KEY)
    if not raw:
        return None
    try:
        info = json.loads(raw) if isinstance(raw, str) else dict(raw)
    except Exception:
        return None
    return info if isinstance(info, dict) else None


def read_pause_state(run: Any) -> dict[str, Any] | None:
    """Return the pause-state blob, or ``None`` when the run is not paused."""
    raw = (getattr(run, "inputs", None) or {}).get(PAUSE_STATE_KEY)
    return dict(raw) if isinstance(raw, dict) else None


def clear_pause_state(run: Any) -> None:
    """Drop the pause-state marker (on resume / terminate). Idempotent."""
    inputs = getattr(run, "inputs", None)
    if isinstance(inputs, dict) and PAUSE_STATE_KEY in inputs:
        merged = dict(inputs)
        merged.pop(PAUSE_STATE_KEY, None)
        run.inputs = merged


def write_leader_failure(run: Any, *, reason: str, at: str | None = None) -> None:
    """Record that the leader judged the whole run failed (summary ``FAILED``)."""
    blob: dict[str, Any] = {"reason": (reason or "").strip()[:2000]}
    if at:
        blob["at"] = at
    merged = dict(getattr(run, "inputs", None) or {})
    merged[LEADER_FAILURE_KEY] = blob
    run.inputs = merged


def read_leader_failure(run: Any) -> dict[str, Any] | None:
    """The leader's failure verdict ``{reason, at?, base_status?}``, or None."""
    raw = (getattr(run, "inputs", None) or {}).get(LEADER_FAILURE_KEY)
    return dict(raw) if isinstance(raw, dict) else None


def settle_success_status(run: Any, status: Any) -> Any:
    """Final status for a run whose orchestration finished normally.

    A ``completed`` / ``completed_with_conflicts`` run the leader judged failed
    ends ``failed``; the status it would otherwise have had is kept in the
    verdict as ``base_status`` so cleanup and the PR module still treat it as
    a normal finish (:func:`cleanup_terminal_status`). Anything else passes
    through unchanged.
    """
    from app.models import RunStatus

    value = getattr(status, "value", status)
    if value not in (RunStatus.completed.value, RunStatus.completed_with_conflicts.value):
        return status
    verdict = read_leader_failure(run)
    if verdict is None:
        return status
    verdict["base_status"] = value
    merged = dict(getattr(run, "inputs", None) or {})
    merged[LEADER_FAILURE_KEY] = verdict
    run.inputs = merged
    return RunStatus.failed


def cleanup_terminal_status(run: Any) -> Any:
    """Status that worktree / team cleanup and the PR module should act on.

    A leader-judged failure is a normal finish as far as the workspace goes:
    keep conflict worktrees, pending-PR worktrees and the team-cleanup policy
    exactly as the underlying ``completed*`` status would.
    """
    from app.models import RunStatus

    status = getattr(run, "status", None)
    if getattr(status, "value", status) != RunStatus.failed.value:
        return status
    base = str((read_leader_failure(run) or {}).get("base_status") or "")
    try:
        return RunStatus(base) if base else status
    except ValueError:
        return status


def write_failure_guidance(
    run: Any, *, task_id: str, text: str, at: str | None = None,
) -> bool:
    """Stage the user's extra guidance for the failed task's next dispatch.

    Single-slot on purpose: a new guidance replaces whatever was staged before,
    and the slot is dropped by :func:`clear_failure_guidance` as soon as the
    target task is re-dispatched, so guidance never leaks into a later dispatch.
    Returns False (and writes nothing) when either the task id or the text is
    empty.
    """
    tid = str(task_id or "").strip()
    body = str(text or "").strip()
    if not tid or not body:
        return False
    inputs = dict(getattr(run, "inputs", None) or {})
    blob: dict[str, Any] = {
        "task_id": tid,
        "text": body[:FAILURE_GUIDANCE_MAX_CHARS],
    }
    if at:
        blob["at"] = str(at)
    inputs[FAILURE_GUIDANCE_KEY] = blob
    run.inputs = inputs
    return True


def read_failure_guidance(run: Any) -> tuple[str, str] | None:
    """Return the staged ``(task_id, text)``, or None when nothing is staged."""
    raw = (getattr(run, "inputs", None) or {}).get(FAILURE_GUIDANCE_KEY)
    if not isinstance(raw, dict):
        return None
    tid = str(raw.get("task_id") or "").strip()
    text = str(raw.get("text") or "").strip()
    if not tid or not text:
        return None
    return tid, text[:FAILURE_GUIDANCE_MAX_CHARS]


def clear_failure_guidance(run: Any) -> None:
    """Empty the guidance staging area (after re-dispatch). Idempotent."""
    inputs = getattr(run, "inputs", None)
    if isinstance(inputs, dict) and FAILURE_GUIDANCE_KEY in inputs:
        merged = dict(inputs)
        merged.pop(FAILURE_GUIDANCE_KEY, None)
        run.inputs = merged


def write_checkpoint_state(
    run: Any,
    *,
    passed: Any,
    summaries: Any,
) -> None:
    """Stamp the :data:`CHECKPOINT_STATE_KEY` snapshot onto ``run.inputs``.

    ``passed`` is an iterable of task ids the user already approved past their
    human checkpoint; ``summaries`` maps task id → approved summary (or None).
    A no-op when there is nothing to snapshot, so a pause of a run that never
    hit a checkpoint stays marker-free.
    """
    passed_ids = sorted({str(t) for t in (passed or []) if str(t or "").strip()})
    summ = {
        str(k): (None if v is None else str(v))
        for k, v in dict(summaries or {}).items()
        if str(k or "").strip()
    }
    if not passed_ids and not summ:
        return
    inputs = dict(getattr(run, "inputs", None) or {})
    inputs[CHECKPOINT_STATE_KEY] = {"passed": passed_ids, "summaries": summ}
    run.inputs = inputs


def read_checkpoint_state(run: Any) -> tuple[set[str], dict[str, str | None]]:
    """Return ``(passed_task_ids, approved_summaries)`` from the marker.

    Safe default ``(set(), {})`` when the marker is absent or malformed.
    """
    raw = (getattr(run, "inputs", None) or {}).get(CHECKPOINT_STATE_KEY)
    if not isinstance(raw, dict):
        return set(), {}
    passed = {str(t) for t in (raw.get("passed") or []) if str(t or "").strip()}
    summaries_raw = raw.get("summaries")
    summaries: dict[str, str | None] = {}
    if isinstance(summaries_raw, dict):
        for k, v in summaries_raw.items():
            if str(k or "").strip():
                summaries[str(k)] = None if v is None else str(v)
    return passed, summaries


def clear_checkpoint_state(run: Any) -> None:
    """Drop the checkpoint-state marker (on resume / terminate). Idempotent."""
    inputs = getattr(run, "inputs", None)
    if isinstance(inputs, dict) and CHECKPOINT_STATE_KEY in inputs:
        merged = dict(inputs)
        merged.pop(CHECKPOINT_STATE_KEY, None)
        run.inputs = merged


def read_selector_state(run: Any) -> dict[str, dict[str, dict[str, str]]]:
    """Return ``{"decided": {...}, "waiting": {...}}`` (safe empty default)."""
    raw = (getattr(run, "inputs", None) or {}).get(SELECTOR_STATE_KEY)
    out: dict[str, dict[str, dict[str, str]]] = {"decided": {}, "waiting": {}}
    if not isinstance(raw, dict):
        return out
    for part in ("decided", "waiting"):
        section = raw.get(part)
        if not isinstance(section, dict):
            continue
        for sid, entry in section.items():
            if not str(sid or "").strip() or not isinstance(entry, dict):
                continue
            clean = {str(k): str(v) for k, v in entry.items() if v is not None}
            if part == "decided" and not clean.get("branch", "").strip():
                continue
            out[part][str(sid)] = clean
    return out


def read_selector_decisions(run: Any) -> dict[str, str]:
    """``{selector_id: branch_id}`` — every decision this run has made."""
    return {sid: e["branch"] for sid, e in read_selector_state(run)["decided"].items()}


def _write_selector_state(run: Any, state: dict[str, dict[str, dict[str, str]]]) -> None:
    inputs = dict(getattr(run, "inputs", None) or {})
    if state["decided"] or state["waiting"]:
        inputs[SELECTOR_STATE_KEY] = {"decided": state["decided"], "waiting": state["waiting"]}
    else:
        inputs.pop(SELECTOR_STATE_KEY, None)
    run.inputs = inputs


def write_selector_decision(
    run: Any,
    *,
    selector_id: str,
    branch_id: str,
    source: str,
    reason: str = "",
    at: str | None = None,
) -> bool:
    """Record the branch a selector took. A decision is final: returns False
    (writing nothing) when the selector already has one. Clears its waiting
    entry."""
    sid = str(selector_id or "").strip()
    bid = str(branch_id or "").strip()
    if not sid or not bid:
        return False
    state = read_selector_state(run)
    if sid in state["decided"]:
        return False
    entry = {"branch": bid, "source": str(source or "")}
    if reason.strip():
        entry["reason"] = reason.strip()[:2000]
    if at:
        entry["at"] = str(at)
    state["decided"][sid] = entry
    state["waiting"].pop(sid, None)
    _write_selector_state(run, state)
    return True


def mark_selector_waiting(run: Any, *, selector_id: str, why: str, detail: str = "", at: str | None = None) -> bool:
    """Note that a selector waits for a person (``why``: ``human`` = it is a
    human-choice selector, ``ai_failed`` = the leader could not decide).
    Returns True when this changed the marker."""
    sid = str(selector_id or "").strip()
    state = read_selector_state(run)
    if not sid or sid in state["decided"]:
        return False
    entry = {"why": str(why or "")}
    if detail.strip():
        entry["detail"] = detail.strip()[:2000]
    before = state["waiting"].get(sid)
    if before is not None and before.get("why") == entry["why"] and before.get("detail", "") == entry.get("detail", ""):
        return False
    if at:
        entry["at"] = str(at)
    state["waiting"][sid] = entry
    _write_selector_state(run, state)
    return True


__all__ = [
    "CHECKPOINT_STATE_KEY",
    "DEV_PENDING_PR_AGENT_IDS_KEY",
    "DEV_PR_FAILED_AGENT_IDS_KEY",
    "RUN_PR_RECORDS_KEY",
    "FAILED_AUTO_MERGE_AGENT_IDS_KEY",
    "DELEGATE_ORIGIN_KEY",
    "EXTERNAL_CALLBACK_KEY",
    "EXTERNAL_CALLBACK_SENT_KEY",
    "FAILURE_GUIDANCE_KEY",
    "FAILURE_GUIDANCE_MAX_CHARS",
    "LEADER_FAILURE_KEY",
    "PAUSE_STATE_KEY",
    "PAUSE_REASON_USER",
    "PAUSE_REASON_FAILURE",
    "PAUSE_REASON_INTERNAL_ERROR",
    "PAUSE_REASON_DRAIN",
    "PAUSE_REASON_SELECTOR",
    "SELECTOR_STATE_KEY",
    "mark_selector_waiting",
    "read_selector_decisions",
    "read_selector_state",
    "write_selector_decision",
    "POST_COMPLAINT_STATUS_KEY",
    "POST_REVIEW_TERMINAL_STATUS_KEY",
    "PRESERVE_WORKTREE_AGENT_IDS_KEY",
    "REVERTED_MERGE_AGENT_IDS_KEY",
    "UNATTENDED_KEY",
    "append_run_pr_record",
    "clear_checkpoint_state",
    "clear_failure_guidance",
    "clear_pause_state",
    "cleanup_terminal_status",
    "coalesce_reverted_merge_markers",
    "pause_reason_outranks",
    "pause_reason_rank",
    "read_checkpoint_state",
    "read_delegate_origin",
    "read_dev_pr_failed_agent_ids",
    "read_failed_auto_merge_agent_ids",
    "read_run_pr_records",
    "read_failure_guidance",
    "read_leader_failure",
    "read_pause_state",
    "run_is_unattended",
    "settle_success_status",
    "write_checkpoint_state",
    "write_dev_pr_failed_agent_ids",
    "write_failure_guidance",
    "write_leader_failure",
    "write_pause_state",
]
