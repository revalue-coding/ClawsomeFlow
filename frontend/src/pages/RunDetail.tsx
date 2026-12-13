/**
 * Run Detail — live view of one Run.
 *
 * Sections (top-to-bottom):
 *   1. Header: status pill + flow link + abort button
 *   2. Pending merges UI (only when status=awaiting_user_review)
 *   3. Dark task board (left: running/completed tasks; right: dependency graph)
 *   4. Live event stream (WebSocket /ws/{run_id} + REST backfill)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { SilentLink } from "@/components/SilentLink";
import { useTranslation } from "react-i18next";

import {
  ApiError,
  PendingMerge,
  PendingMergeDiff,
  PendingPrAgent,
  RunAgentDiff,
  RunDetail as RunDetailT,
  RunDiffAgent,
  RunPrGroup,
  RunSummary,
  RunTaskTerminal,
  RunTaskTerminalPane,
  RunTerminalKey,
  api,
} from "@/lib/api";
import {
  Card,
  CardTitle,
  ErrorBox,
  Loading,
  Modal,
  StatusPill,
} from "@/components/ui";
import { useDialog } from "@/components/dialog";
import {
  DAG_HSCROLL_COL_THRESHOLD,
  layoutDagLayered,
} from "@/lib/dagLayeredLayout";
import { pickExternalTaskSheet } from "@/lib/externalTaskSheet";
import { DEFAULT_TARGET_BRANCH, getDevMode } from "@/lib/flowRuntime";
import { excludedTaskIds, withEntryDependencies } from "@/lib/flowSelectors";
import { useSessionBackedState } from "@/lib/sessionState";
import { RunWsEvent, eventViewToWs, openRunStream } from "@/lib/ws";

const TERMINAL = new Set([
  "completed",
  "completed_with_conflicts",
  "complaint_failed",
  "failed",
  "aborted",
  "orphaned",
]);
// States where the user may 暂停执行 (pause) or 终止执行流 (terminate). The
// controls open only once breakpoint recovery is guaranteed (compile done →
// running) and stay visible+enabled continuously until the merge-review phase —
// deliberately NOT shown during pending/compiling. Kept in sync with the
// backend `_PAUSE_ALLOWED` guard.
const PAUSE_ALLOWED = new Set([
  "running",
  "awaiting_external",
  "awaiting_user_checkpoint",
]);
const LEADER_REPLY_VISIBLE = new Set([
  "awaiting_user_review",
  "awaiting_user_complaint",
  "complaint_processing",
  ...TERMINAL,
]);
// "本次执行的修改" — all flow modes (easy / normal / dev): from
// awaiting_user_complaint (worktrees alive, cleanup deferred) through terminal.
// "待提交 PR" uses the same render window; the backend returns an empty list
// unless the run executed in developer mode.
const RUN_DIFF_VISIBLE = new Set([
  "awaiting_user_complaint",
  "complaint_processing",
  ...TERMINAL,
]);
const POST_RUN_MODULES_VISIBLE = RUN_DIFF_VISIBLE;

const EVENT_PAGE_SIZE = 10;

function normalizeRunInputs(inputs: Record<string, unknown> | null | undefined): Array<[string, string]> {
  if (!inputs) return [];
  const rows: Array<[string, string]> = [];
  for (const key of Object.keys(inputs).sort()) {
    const name = key.trim();
    if (!name) continue;
    const raw = inputs[key];
    let value = "";
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
      value = String(raw);
    } else if (raw == null) {
      value = "";
    } else {
      try {
        value = JSON.stringify(raw);
      } catch {
        value = String(raw);
      }
    }
    if (!value.trim()) continue;
    rows.push([name, value]);
  }
  return rows;
}

type TaskRuntimeState = "pending" | "dispatched" | "completed";
type CheckpointBoardState = "none" | "pending" | "rerun_requested" | "approved";

type TaskBoardNode = {
  id: string;
  subject: string;
  ownerAgentId: string;
  dependsOn: string[];
  isLeaderSummary: boolean;
  hasCheckpoint: boolean;
  checkpointState: CheckpointBoardState;
  state: TaskRuntimeState;
  /** Minutes from successful dispatch to completion; set only when completed. */
  durationMinutes: number | null;
  order: number;
  level: number;
  x: number;
  y: number;
  isExternal: boolean;
};

type TaskBoardEdge = {
  from: string;
  to: string;
  highlight: boolean;
  animate: boolean;
  /** Latest inbox hand-off summary from the upstream (``from``) task, if any. */
  inboxMessage: string | null;
};

type TaskBoardModel = {
  visibleNodes: TaskBoardNode[];
  listNodes: TaskBoardNode[];
  edges: TaskBoardEdge[];
  nodeById: Map<string, TaskBoardNode>;
  width: number;
  height: number;
  /** Layered-layout base radius; hard-capped so sparse boards stay calm. */
  baseRadius: number;
  colCount: number;
  /** ViewBox width of a ≤5-column fit; wider boards scroll at this scale. */
  fitWidth: number;
};

type MergeFailureKind = "conflict" | "environment_error" | "unknown";

type MergeFailureItem = {
  eventId: number;
  eventType: string;
  agentId: string;
  sourceBranch: string;
  targetBranch: string;
  repoRoot: string | null;
  failureKind: MergeFailureKind;
  reason: string;
};

type CheckpointDecision = "pending" | "approved" | "rerun_requested";

type CheckpointItem = {
  taskId: string;
  subject: string;
  ownerAgentId: string;
  /** Owner agent kind ("external" adapts the checkpoint actions: one-click
   *  re-dispatch, no feedback input, no diff button). */
  ownerKind: string;
  /** External channel (human / webhook / remote_csflow) when ownerKind
   *  is "external"; empty otherwise. */
  externalChannel: string;
  summary: string | null;
  decision: CheckpointDecision;
  rerunCount: number;
  lastFeedback: string | null;
  hasUnreadUpdate: boolean;
};

type ActiveCheckpoint = {
  downstreamTaskId: string;
  downstreamSubject: string;
  downstreamOwnerAgentId: string;
  allApproved: boolean;
  items: CheckpointItem[];
};

type BoardTab = "list" | "terminal";

type TerminalListTask = {
  taskId: string;
  subject: string;
  ownerAgentId: string;
};

const BOARD_PANEL_HEIGHT = "h-[480px]";

/** Legacy backend placeholder when an external failure had no summary. */
const EXTERNAL_FAILURE_EMPTY_DETAIL =
  "external executor reported failure without a reason";

function sanitizePauseFailureDetail(raw: string | undefined | null): string {
  const s = String(raw ?? "").trim();
  if (!s || s === EXTERNAL_FAILURE_EMPTY_DETAIL) return "";
  return s;
}

const EMPTY_TASK_BOARD: TaskBoardModel = {
  visibleNodes: [],
  listNodes: [],
  edges: [],
  nodeById: new Map(),
  width: 720,
  height: 320,
  baseRadius: 8,
  colCount: 0,
  fitWidth: 720,
};

export function RunDetail() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const { confirm, alert } = useDialog();
  const alertedSessionStartFails = useRef(new Set<number>());
  const [run, setRun] = useState<RunDetailT | null>(null);
  const [flowName, setFlowName] = useState<string>("");
  // Bumped by PendingPrCard after a direct merge so RunDiffCard reloads and
  // the freshly merged content appears in "本次执行的修改" immediately.
  const [runDiffRefresh, setRunDiffRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<RunWsEvent[]>([]);
  const [wsStatus, setWsStatus] = useState<
    "connecting" | "open" | "closed" | "error"
  >("connecting");
  const [aborting, setAborting] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [continuing, setContinuing] = useState(false);
  // Extra guidance for the failed node, submitted together with 继续执行. Staged
  // server-side for that one re-dispatch only, so this box starts empty again
  // after every resume.
  const [failureGuidance, setFailureGuidance] = useState("");
  // Branch picked on the pause banner per waiting selector (sent before 继续执行).
  const [selectorPicks, setSelectorPicks] = useState<Record<string, string>>({});
  const [complaintText, setComplaintText] = useState("");
  const [complaintSubmitting, setComplaintSubmitting] = useState(false);
  const [complaintActionCommitted, setComplaintActionCommitted] = useState(false);
  const [complaintNotice, setComplaintNotice] = useState<string | null>(null);
  const [checkpointSnapshot, setCheckpointSnapshot] = useState<Record<string, unknown> | null>(null);
  const [checkpointActingTaskIds, setCheckpointActingTaskIds] = useState<string[]>([]);
  const [rerunModalTaskId, setRerunModalTaskId] = useSessionBackedState<string | null>(
    `run-detail:${id ?? "unknown"}:rerun-modal-task-id`,
    null,
    { isClosed: (value) => value === null },
  );
  const [rerunFeedback, setRerunFeedback] = useSessionBackedState(
    `run-detail:${id ?? "unknown"}:rerun-feedback`,
    "",
    { isClosed: (value) => value.trim().length === 0 },
  );
  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  const [boardTab, setBoardTab] = useState<BoardTab>("list");
  // Replay timeline (terminal runs only): scrub the board through event
  // history. ``replayIndex`` is an index into the id-sorted event list;
  // the board is rebuilt from the event prefix [0..replayIndex].
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayIndex, setReplayIndex] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [terminalItems, setTerminalItems] = useState<RunTaskTerminal[]>([]);
  const [terminalPanesLoading, setTerminalPanesLoading] = useState(false);
  const [terminalLoadedOwners, setTerminalLoadedOwners] = useState<string[]>([]);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [selectedTerminalTaskId, setSelectedTerminalTaskId] = useState<string | null>(null);

  // Load run + initial event backfill.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await api.getRun(id);
        if (cancelled) return;
        setRun(r);
        // Fetch checkpoint whenever the run is active — status may be
        // awaiting_external / running while a checkpoint is also open; cards
        // must coexist from independent data sources.
        if (!TERMINAL.has(r.status)) {
          try {
            const cp = await api.getRunCheckpoint(id);
            if (!cancelled) setCheckpointSnapshot(cp ?? null);
          } catch {
            if (!cancelled) setCheckpointSnapshot(null);
          }
        } else if (!cancelled) {
          setCheckpointSnapshot(null);
        }
        try {
          const f = await api.getFlow(r.flowId);
          if (!cancelled) setFlowName(f.name || r.flowId);
        } catch {
          if (!cancelled) setFlowName(r.flowId);
        }
        const ev = await api.listRunEvents(id, 0, 200);
        if (!cancelled) setEvents(ev.items.map(eventViewToWs));
      } catch (e) {
        if (!cancelled)
          setError(e instanceof ApiError ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Poll detail every 0.5s so the status pill / paused freeze / pending_merges
  // reflect backend state within ~0.5s. A detected failure always pauses the run,
  // but run.status flips only in the backend teardown and is observed ONLY via
  // this poll (WS carries events, not status) — a tight interval keeps the window
  // between "failure detected" and "UI shows paused" short enough that a stray
  // click is a non-issue (and a redundant pause is discarded server-side anyway).
  // Self-scheduling (setTimeout, not setInterval) so a slow request never lets
  // polls overlap/pile up at this cadence. Cheap: loopback + SQLite, single-user.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let handle: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const r = await api.getRun(id);
        if (cancelled) return;
        setRun(r);
        if (!TERMINAL.has(r.status)) {
          try {
            const cp = await api.getRunCheckpoint(id);
            if (!cancelled) setCheckpointSnapshot(cp ?? null);
          } catch {
            if (!cancelled) setCheckpointSnapshot(null);
          }
        } else {
          setCheckpointSnapshot(null);
        }
      } catch {
        /* ignore transient */
      } finally {
        if (!cancelled) handle = setTimeout(poll, 500);
      }
    };
    handle = setTimeout(poll, 500);
    return () => {
      cancelled = true;
      if (handle) clearTimeout(handle);
    };
  }, [id]);

  // Keep the pause/continue buttons locked until the run status *actually*
  // settles (item 1). `pausing` clears only once the run reaches "paused"
  // (the resume control appears); `continuing` clears only once it leaves
  // "paused" (recovery finished). Status is driven by the 5s poll + POST
  // response, so this covers async pause/resume that the POST doesn't reflect
  // yet. The terminate button reads the same two flags, so both lock together.
  const runStatus = run?.status;
  useEffect(() => {
    if (pausing && runStatus === "paused") setPausing(false);
    if (continuing && runStatus && runStatus !== "paused") setContinuing(false);
  }, [runStatus, pausing, continuing]);

  // WebSocket live event stream.
  useEffect(() => {
    if (!id) return;
    const handle = openRunStream(id, {
      onEvent: (e) => {
        setEvents((prev) => mergeById(prev, e));
        // `run_resumed` fires once at the START of every resume (before the first
        // tick). Clear the "正在恢复" lock on it directly, because a resume can
        // IMMEDIATELY re-pause on another already-failed node — the status stays
        // "paused" the whole time, so the status-based clear (which waits for
        // status !== "paused") would never fire and the spinner would stick. This
        // signals "resume was processed" independent of the resulting status; the
        // pause banner then re-renders with the next failure.
        if (e.type === "run_resumed") setContinuing(false);
        if (
          e.type === "task_session_start_failed"
          && !alertedSessionStartFails.current.has(e.id)
        ) {
          alertedSessionStartFails.current.add(e.id);
          const payload = e.payload as { error?: string; phase?: string };
          const err = payload.error ?? e.type;
          void alert(
            t("runDetail.sessionStartFailed", {
              agent: e.agentId ?? "?",
              task: e.taskId ?? "?",
              phase: payload.phase ?? "?",
              error: err,
            }),
          );
        }
      },
      onStatus: setWsStatus,
    });
    return () => handle.close();
  }, [id]);

  useEffect(() => {
    setComplaintText("");
    setComplaintActionCommitted(false);
    setComplaintNotice(null);
    setFlowName("");
    setCheckpointSnapshot(null);
    setCheckpointActingTaskIds([]);
    setRerunSubmitting(false);
    setBoardTab("list");
    setReplayOpen(false);
    setReplayIndex(0);
    setReplayPlaying(false);
    setTerminalItems([]);
    setTerminalPanesLoading(false);
    setTerminalLoadedOwners([]);
    setTerminalError(null);
    setSelectedTerminalTaskId(null);
    alertedSessionStartFails.current.clear();
  }, [id]);

  function beginCheckpointAction(taskId: string) {
    setCheckpointActingTaskIds((prev) => (prev.includes(taskId) ? prev : [...prev, taskId]));
  }

  function endCheckpointAction(taskId: string) {
    setCheckpointActingTaskIds((prev) => prev.filter((id) => id !== taskId));
  }

  async function refreshRunAndCheckpoint(runId: string) {
    const r = await api.getRun(runId);
    setRun(r);
    if (!TERMINAL.has(r.status)) {
      try {
        const cp = await api.getRunCheckpoint(runId);
        setCheckpointSnapshot(cp ?? null);
      } catch {
        setCheckpointSnapshot(null);
      }
    } else {
      setCheckpointSnapshot(null);
    }
    return r;
  }

  async function refreshCheckpointAfterApprove(runId: string) {
    let latest = await refreshRunAndCheckpoint(runId);
    if (latest.status !== "running") return;
    // After one checkpoint is approved, the next checkpoint (if any) is
    // opened by the scheduler in the following tick. Do short retries so the
    // UI can advance to the next item quickly.
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      latest = await refreshRunAndCheckpoint(runId);
      if (latest.status !== "running") break;
    }
  }

  async function onAbort() {
    if (
      !run
      || complaintSubmitting
      || complaintActionCommitted
      || run.status === "complaint_processing"
    ) {
      return;
    }
    if (!run || !(await confirm(t("runDetail.abortConfirm")))) return;
    setAborting(true);
    try {
      const r = await api.abortRun(run.id);
      setRun({ ...run, status: r.status });
      setCheckpointSnapshot(null);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setAborting(false);
    }
  }

  async function onPause() {
    if (!run || pausing) return;
    // Lock immediately and keep locked until the status actually settles on
    // "paused" (a useEffect clears `pausing` then) — NOT when the POST returns.
    // Both pause + terminate stay disabled meanwhile.
    setPausing(true);
    try {
      const r = await api.pauseRun(run.id);
      setRun({ ...run, status: r.status, pause: r.pause });
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
      // Only unlock on failure; on success the effect clears it once the
      // status reaches "paused" so the button never flickers back mid-pause.
      setPausing(false);
    }
  }

  async function onContinue() {
    if (!run || continuing) return;
    // Scenario 9 (internal error): make the user acknowledge the run may be in
    // an inconsistent state before re-running.
    if (run.pause?.needsConfirmation && !(await confirm(t("runDetail.resumeConfirm")))) {
      return;
    }
    // Lock immediately and keep locked ("正在恢复") until the status leaves
    // "paused" (a useEffect clears `continuing` then) — NOT when the POST
    // returns. Both continue + terminate stay disabled meanwhile.
    // A selector waiting for a person (not for the leader to try again) needs a branch first.
    const waiting = (run.selectors ?? []).filter((s) => !s.branchId && s.waiting);
    if (waiting.some((s) => s.waiting === "human" && !selectorPicks[s.selectorId])) {
      void alert(t("runDetail.selectors.pickFirst"));
      return;
    }
    setContinuing(true);
    try {
      for (const s of waiting) {
        const branchId = selectorPicks[s.selectorId];
        if (branchId) await api.chooseSelectorBranch(run.id, s.selectorId, branchId);
      }
      setSelectorPicks({});
      const r = await api.continueRun(run.id, failureGuidance.trim() || undefined);
      setFailureGuidance("");
      setRun({ ...run, status: r.status, pause: r.pause ?? null, selectors: r.selectors ?? run.selectors });
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
      setContinuing(false);
    }
  }

  async function onMerge(agentId: string) {
    if (!run) return;
    try {
      const out = await api.mergePending(run.id, agentId);
      if (!out.success) {
        void alert(`${t("common.failed")}:\n${out.message.slice(0, 400)}`);
      }
      const r = await api.getRun(run.id);
      setRun(r);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    }
  }

  async function onDismiss(agentId: string) {
    if (!run) return;
    if (!(await confirm(`${t("runDetail.dismiss")} (${agentId})?`))) return;
    try {
      await api.dismissPending(run.id, agentId);
      const r = await api.getRun(run.id);
      setRun(r);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    }
  }

  async function onSubmitComplaint() {
    if (!run) return;
    const text = complaintText.trim();
    if (!text) {
      void alert(t("runDetail.complaint.emptyError"));
      return;
    }
    setComplaintSubmitting(true);
    try {
      await api.submitRunComplaint(run.id, text);
      setComplaintActionCommitted(true);
      const r = await api.getRun(run.id);
      setRun(r);
      setComplaintText("");
      setComplaintNotice(t("runDetail.complaint.submittedNotice"));
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setComplaintSubmitting(false);
    }
  }

  async function onSkipComplaint() {
    if (!run) return;
    if (complaintSubmitting) return;
    setComplaintSubmitting(true);
    try {
      await api.skipRunComplaint(run.id);
      setComplaintActionCommitted(true);
      const r = await api.getRun(run.id);
      setRun(r);
      setComplaintText("");
      setComplaintNotice(null);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setComplaintSubmitting(false);
    }
  }

  async function onApproveCheckpointItem(taskId: string) {
    if (!run) return;
    beginCheckpointAction(taskId);
    try {
      await api.approveCheckpointItem(run.id, taskId);
      await refreshCheckpointAfterApprove(run.id);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      endCheckpointAction(taskId);
    }
  }

  async function onMarkCheckpointItemRead(taskId: string) {
    if (!run) return;
    beginCheckpointAction(taskId);
    try {
      await api.markCheckpointItemRead(run.id, taskId);
      await refreshRunAndCheckpoint(run.id);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      endCheckpointAction(taskId);
    }
  }

  async function onSubmitCheckpointRerun() {
    if (!run || !rerunModalTaskId) return;
    const text = rerunFeedback.trim();
    if (!text) {
      void alert(t("runDetail.checkpoint.rerunFeedbackRequired"));
      return;
    }
    const taskId = rerunModalTaskId;
    beginCheckpointAction(taskId);
    setRerunSubmitting(true);
    try {
      await api.rerunCheckpointItem(run.id, taskId, text);
      await refreshRunAndCheckpoint(run.id);
      setRerunModalTaskId(null);
      setRerunFeedback("");
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setRerunSubmitting(false);
      endCheckpointAction(taskId);
    }
  }

  /** One-click re-dispatch for EXTERNAL checkpoint items: no feedback modal
   *  (the channel round-trip has no feedback slot) — the original task is
   *  simply dispatched again with a fresh ticket. */
  async function onRerunExternalCheckpointItem(taskId: string) {
    if (!run) return;
    beginCheckpointAction(taskId);
    setRerunSubmitting(true);
    try {
      await api.rerunCheckpointItem(run.id, taskId, "");
      await refreshRunAndCheckpoint(run.id);
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setRerunSubmitting(false);
      endCheckpointAction(taskId);
    }
  }

  const loadRunTerminals = useCallback(async (mode: "initial" | "refresh") => {
    if (!id) return;
    if (mode === "initial") {
      setTerminalPanesLoading(true);
    }
    setTerminalError(null);
    try {
      if (mode === "refresh") {
        const out = await api.listRunTerminals(id, 120);
        setTerminalItems(out.items);
        setTerminalLoadedOwners([
          ...new Set(out.items.map((item) => item.ownerAgentId).filter(Boolean)),
        ]);
        return;
      }

      const meta = await api.listRunTerminalsMeta(id);
      setTerminalItems(meta.items);
      const owners = [
        ...new Set(meta.items.map((item) => item.ownerAgentId).filter(Boolean)),
      ];
      setTerminalLoadedOwners([]);
      await Promise.all(
        owners.map(async (owner) => {
          try {
            const pane = await api.getRunTerminalPane(id, owner, 120);
            setTerminalItems((prev) => mergeTerminalPane(prev, pane));
          } catch {
            /* per-owner pane fetch failure leaves pane empty */
          } finally {
            setTerminalLoadedOwners((prev) =>
              prev.includes(owner) ? prev : [...prev, owner],
            );
          }
        }),
      );
    } catch (e) {
      setTerminalError(e instanceof ApiError ? e.message : String(e));
    } finally {
      if (mode === "initial") {
        setTerminalPanesLoading(false);
      }
    }
  }, [id]);

  const sendTerminalKey = useCallback(async (owner: string, key: RunTerminalKey) => {
    if (!id) return;
    const pane = await api.sendRunTerminalKey(id, owner, key);
    setTerminalItems((prev) => mergeTerminalPane(prev, pane));
  }, [id]);

  useEffect(() => {
    if (!id || boardTab !== "terminal") return;
    void loadRunTerminals("initial");
    const tid = setInterval(() => {
      void loadRunTerminals("refresh");
    }, 5000);
    return () => clearInterval(tid);
  }, [id, boardTab, loadRunTerminals]);

  const terminalListTasks = useMemo<TerminalListTask[]>(() => {
    const tasks = run?.specSnapshot?.tasks ?? [];
    return tasks.map((task) => ({
      taskId: task.id,
      subject: task.subject,
      ownerAgentId: task.ownerAgentId,
    }));
  }, [run?.specSnapshot?.tasks]);

  useEffect(() => {
    const tasks = (
      terminalListTasks.length > 0
        ? terminalListTasks
        : terminalItems.map((item) => ({
            taskId: item.taskId,
            ownerAgentId: item.ownerAgentId,
          }))
    );
    if (tasks.length === 0) {
      setSelectedTerminalTaskId(null);
      return;
    }
    const loadedSet = new Set(terminalLoadedOwners);
    const selectable = tasks.filter((task) => loadedSet.has(task.ownerAgentId));
    if (selectable.length === 0) {
      if (
        selectedTerminalTaskId
        && !tasks.some((task) => task.taskId === selectedTerminalTaskId)
      ) {
        setSelectedTerminalTaskId(null);
      }
      return;
    }
    if (
      !selectedTerminalTaskId
      || !selectable.some((task) => task.taskId === selectedTerminalTaskId)
    ) {
      setSelectedTerminalTaskId(selectable[0]?.taskId ?? null);
    }
  }, [terminalItems, terminalListTasks, terminalLoadedOwners, selectedTerminalTaskId]);

  const activeCheckpoint = useMemo(() => {
    const fromSnapshot = checkpointSnapshot ? parseCheckpointPayload(checkpointSnapshot) : null;
    return fromSnapshot ?? extractActiveCheckpoint(events);
  }, [checkpointSnapshot, events]);
  const sortedEvents = useMemo(
    () => [...events].sort((a, b) => a.id - b.id),
    [events],
  );
  const replayMaxIndex = Math.max(0, sortedEvents.length - 1);
  const replayEvent =
    replayOpen && sortedEvents.length > 0
      ? sortedEvents[Math.min(replayIndex, replayMaxIndex)]
      : null;
  const boardEvents = useMemo(
    () =>
      replayOpen
        ? sortedEvents.slice(0, Math.min(replayIndex, replayMaxIndex) + 1)
        : events,
    [replayOpen, sortedEvents, replayIndex, replayMaxIndex, events],
  );
  const board = useMemo(
    () =>
      run
        ? buildTaskBoard(run, boardEvents, replayOpen ? null : activeCheckpoint)
        : EMPTY_TASK_BOARD,
    [run, boardEvents, replayOpen, activeCheckpoint],
  );

  // Auto-advance while the replay is playing; stop at the last event.
  useEffect(() => {
    if (!replayOpen || !replayPlaying) return;
    const tid = setInterval(() => {
      setReplayIndex((i) => Math.min(i + 1, replayMaxIndex));
    }, 350);
    return () => clearInterval(tid);
  }, [replayOpen, replayPlaying, replayMaxIndex]);
  useEffect(() => {
    if (replayPlaying && replayIndex >= replayMaxIndex) setReplayPlaying(false);
  }, [replayPlaying, replayIndex, replayMaxIndex]);
  const mergeFailures = useMemo(() => extractMergeFailures(events), [events]);
  const pauseFailureReport = useMemo(() => {
    if (run?.status !== "paused" || run.pause?.reason !== "failure") return null;
    const pause = run.pause;
    const tasks = Array.isArray(run.specSnapshot?.tasks) ? run.specSnapshot.tasks : [];
    const subjectOf = (tid: string) => {
      const hit = tasks.find((x) => String((x as { id?: string }).id ?? "") === tid) as
        | { subject?: string }
        | undefined;
      return String(hit?.subject ?? "").trim();
    };
    let taskId = (pause.failureTaskId ?? "").trim();
    let subject = (pause.failureTaskSubject ?? "").trim();
    let agentId = (pause.failureAgentId ?? "").trim();
    let signal = (pause.failureSignal ?? "").trim();
    let detail = sanitizePauseFailureDetail(pause.failureDetail ?? "");
    let message = (pause.failureInboxMessage ?? "").trim();
    // Legacy runs: reconstruct from the latest failure event + Flow spec.
    if (!taskId || !message) {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e.type !== "task_failed" && e.type !== "task_failure_detected") continue;
        const tid = (e.taskId ?? "").trim();
        if (!tid) continue;
        const payload = e.payload ?? {};
        if (!taskId) taskId = tid;
        if (!subject) subject = subjectOf(tid);
        if (!agentId) agentId = (e.agentId ?? "").trim();
        if (!signal) signal = String(payload.reason ?? "").trim();
        if (!detail) detail = sanitizePauseFailureDetail(String(payload.detail ?? ""));
        break;
      }
    }
    if (!subject && taskId) subject = subjectOf(taskId);
    detail = sanitizePauseFailureDetail(detail);
    if (!taskId && !subject && !message && !detail) return null;
    return { taskId, subject: subject || taskId || "—", agentId, signal, detail, message };
  }, [run?.status, run?.pause, run?.specSnapshot, events]);
  const pauseFailureIsExternal = useMemo(() => {
    if (!pauseFailureReport?.agentId || !run?.specSnapshot?.agents) return false;
    const agents = run.specSnapshot.agents as Array<{ id?: string; kind?: string }>;
    const hit = agents.find(
      (a) => String(a.id ?? "") === pauseFailureReport.agentId,
    );
    return hit?.kind === "external";
  }, [pauseFailureReport, run?.specSnapshot]);
  const pauseFailureIsTimeout = pauseFailureReport?.signal === "timeout";
  const rerunTargetItem = useMemo(
    () =>
      rerunModalTaskId
        ? (activeCheckpoint?.items.find((item) => item.taskId === rerunModalTaskId) ?? null)
        : null,
    [activeCheckpoint, rerunModalTaskId],
  );
  const runInputs = useMemo(() => normalizeRunInputs(run?.inputs), [run?.inputs]);
  const checkpointRerunInProgress = Boolean(
    activeCheckpoint?.items.some((item) => item.decision === "rerun_requested"),
  );
  const checkpointActionsLocked = checkpointRerunInProgress || rerunSubmitting;
  if (error) return <ErrorBox>{error}</ErrorBox>;
  if (!run) return <Loading />;
  const leaderReply = extractLeaderReply(run, events);
  const showLeaderReply = LEADER_REPLY_VISIBLE.has(run.status);
  const showComplaintPanel =
    run.status === "awaiting_user_complaint" ||
    (run.status === "complaint_processing" && Boolean(complaintNotice));
  const boardHint = t("runDetail.boardHint").trim();
  const runPaused = run.status === "paused";
  // A leader-judged failure finished normally: its post-run modules (run diff,
  // PR / failed-merge cards) behave like the status it would otherwise have had.
  const postRunStatus: string =
    run.status === "failed" && run.leaderFailure?.baseStatus
      ? run.leaderFailure.baseStatus
      : run.status;
  const pausedUiLock =
    "pointer-events-none select-none opacity-45 grayscale-[35%] transition-opacity";

  return (
    <div className="space-y-5">
      <div>
        <SilentLink to="/runs" className="btn-outline">
          {t("common.back")}
        </SilentLink>
      </div>
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-ink-900">
            {t("runDetail.title")} · {flowName || run.flowId}
          </h1>
          {run.delegateOrigin && (
            <p className="text-sm text-ink-600">
              {t("runDetail.delegatedNotice", {
                pairToken: run.delegateOrigin.pairTokenName || "—",
                sourceRun: run.delegateOrigin.sourceRunId || "—",
                sourceTask: run.delegateOrigin.sourceTaskId || "—",
              })}
            </p>
          )}
          {run.leaderFailure && (
            <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {t("runDetail.leaderFailure", { reason: run.leaderFailure.reason || "—" })}
            </p>
          )}
          <div className="flex items-center gap-3 text-sm text-ink-500">
            <StatusPill status={run.status} />
            <span className={runPaused ? pausedUiLock : undefined}>
              {t("runDetail.flowLabel")}{" "}
              <SilentLink
                to={`/flows/${run.flowId}`}
                className="text-brand-600 hover:underline"
                tabIndex={runPaused ? -1 : undefined}
                aria-disabled={runPaused}
              >
                {flowName || run.flowId}
              </SilentLink>
            </span>
            <span>
              {t("runList.columnStarted")}: {new Date(run.startedAt).toLocaleString()}
            </span>
            {run.finishedAt && (
              <span>· {t("runList.columnFinished")}: {new Date(run.finishedAt).toLocaleString()}</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={
              wsStatus === "open"
                ? "pill-success"
                : wsStatus === "connecting"
                ? "pill-info"
                : "pill-warning"
            }
            title={t("runDetail.eventsTitle")}
          >
            <span className="relative inline-flex h-1.5 w-1.5">
              {wsStatus === "open" && (
                <span className="absolute inline-flex h-full w-full rounded-full bg-current opacity-50 animate-ping" />
              )}
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
            </span>
            {wsStatus === "open"
              ? t("runDetail.wsLive")
              : wsStatus === "connecting"
              ? t("runDetail.wsConnecting")
              : t("runDetail.wsOffline")}
          </span>
          {PAUSE_ALLOWED.has(run.status) && (
            <button
              className="btn-outline"
              onClick={onPause}
              disabled={pausing}
            >
              {pausing ? t("runDetail.pausing") : t("runDetail.pause")}
            </button>
          )}
          {run.status === "paused" && (
            <button
              className="btn-primary"
              onClick={onContinue}
              disabled={continuing}
            >
              {continuing ? t("runDetail.resuming") : t("runDetail.resume")}
            </button>
          )}
          {(PAUSE_ALLOWED.has(run.status) || run.status === "paused") && (
            <button
              className="btn-danger"
              onClick={onAbort}
              // Terminate locks together with pause/continue: while a pause or
              // resume is in flight the run state is transient, so terminating
              // is disabled until it settles.
              disabled={aborting || pausing || continuing}
            >
              {aborting ? t("runDetail.aborting") : t("runDetail.abort")}
            </button>
          )}
        </div>
      </div>

      {/* Paused banner — why the run is parked + resume/terminate hint */}
      {run.status === "paused" && (
        <Card
          className={
            run.pause?.needsConfirmation ? "border-amber-300" : "border-sky-200"
          }
        >
          <CardTitle>{t("runDetail.pausedTitle")}</CardTitle>
          <div className="space-y-1 text-sm text-ink-600">
            {!(
              run.pause?.reason === "failure" && pauseFailureReport
            ) ? (
              <p>{t(`runDetail.pauseReason.${run.pause?.reason || "user"}`)}</p>
            ) : null}
            {run.pause?.needsConfirmation && (
              <p className="text-amber-700">{t("runDetail.pauseNeedsConfirm")}</p>
            )}
            {run.pause?.reason === "failure" && pauseFailureReport ? (
              <div className="mt-2 space-y-2">
                {pauseFailureIsTimeout ? (
                  <p>{t("runDetail.pauseTimeoutHint")}</p>
                ) : null}
                <div className="text-xs font-medium text-ink-700">
                  {pauseFailureIsTimeout
                    ? t("runDetail.pauseTimeoutInboxLabel")
                    : t("runDetail.pauseFailureInboxLabel")}
                </div>
                <div
                  className={
                    pauseFailureIsTimeout
                      ? "rounded-md border border-amber-200 bg-amber-50/50 px-3 py-2 space-y-2"
                      : "rounded-md border border-rose-200 bg-rose-50/50 px-3 py-2 space-y-2"
                  }
                >
                  <div className="text-sm text-ink-900">
                    <span className="text-xs font-medium text-ink-600">
                      {pauseFailureIsTimeout
                        ? t("runDetail.pauseTimeoutNodeLabel")
                        : t("runDetail.pauseFailureNodeLabel")}
                      {": "}
                    </span>
                    <span className="font-medium">
                      {t("runDetail.pauseFailureNodeValue", {
                        subject: pauseFailureReport.subject,
                      })}
                    </span>
                    {pauseFailureReport.taskId ? (
                      <span className="ml-2 font-mono text-xs text-ink-500">
                        {t("runDetail.pauseFailureNodeId", {
                          taskId: pauseFailureReport.taskId,
                        })}
                      </span>
                    ) : null}
                    {pauseFailureReport.signal &&
                    (pauseFailureReport.signal === "leader_inbox_failed" ||
                      pauseFailureReport.signal === "worker_reported" ||
                      pauseFailureReport.signal === "dispatch_failed") ? (
                      <span className="ml-2 text-xs text-ink-500">
                        (
                        {t(
                          `runDetail.pauseFailureSignal.${pauseFailureReport.signal}`,
                        )}
                        )
                      </span>
                    ) : null}
                  </div>
                  {(() => {
                    const zh = i18n.language?.startsWith("zh");
                    const detailSep = zh ? "：" : ": ";
                    const failedSep = ": ";
                    const detailText = sanitizePauseFailureDetail(
                      pauseFailureReport.detail,
                    );
                    const msg =
                      pauseFailureReport.message ||
                      (pauseFailureReport.signal === "timeout"
                        ? t("runDetail.pauseFailureSyntheticTimeout", {
                            detail: detailText
                              ? `${detailSep}${detailText}`
                              : "",
                          })
                        : pauseFailureReport.signal === "dispatch_failed"
                        ? t("runDetail.pauseFailureSyntheticDispatchFailed", {
                            detail: detailText
                              ? `${detailSep}${detailText}`
                              : "",
                          })
                        : pauseFailureReport.taskId
                          ? t("runDetail.pauseFailureSyntheticFailed", {
                              taskId: pauseFailureReport.taskId,
                              detail: detailText
                                ? `${failedSep}${detailText}`
                                : "",
                            })
                          : detailText);
                    if (!msg) return null;
                    return (
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-ink-600">
                          {pauseFailureIsTimeout
                            ? t("runDetail.pauseTimeoutMessageLabel")
                            : t("runDetail.pauseFailureMessageLabel")}
                        </div>
                        <pre className="text-xs text-ink-800 whitespace-pre-wrap break-words font-mono">
                          {msg}
                        </pre>
                      </div>
                    );
                  })()}
                </div>
              </div>
            ) : null}
            {/* Extra guidance for the re-dispatch of the failed node. Local
                agents only — an external node's task sheet has no prompt to
                amend. Submitted with 继续执行. */}
            {run.pause?.reason === "failure"
              && pauseFailureReport
              && !pauseFailureIsExternal ? (
              <div className="mt-3 space-y-1.5">
                <label className="label" htmlFor="pause-failure-guidance">
                  {t("runDetail.pauseFailureGuidanceLabel")}
                </label>
                <p className="text-xs text-ink-500">
                  {t("runDetail.pauseFailureGuidanceHint")}
                </p>
                <textarea
                  id="pause-failure-guidance"
                  className="textarea h-24"
                  value={failureGuidance}
                  onChange={(e) => setFailureGuidance(e.target.value)}
                  placeholder={t("runDetail.pauseFailureGuidancePlaceholder")}
                  maxLength={4000}
                  disabled={continuing}
                />
              </div>
            ) : null}
            {/* 选择器 waiting for a person: pick the branch here, then 继续执行. */}
            {(run.selectors ?? []).some((s) => !s.branchId && s.waiting) ? (
              <SelectorPausePicker
                run={run}
                picks={selectorPicks}
                disabled={continuing}
                onPick={(selectorId, branchId) => setSelectorPicks((p) => ({ ...p, [selectorId]: branchId }))}
              />
            ) : null}
            {/* Structured failure card already covers detail; keep raw detail
                only for non-failure pauses (or failure without structured info). */}
            {run.pause?.detail &&
              !(run.pause?.reason === "failure" && pauseFailureReport) && (
              <p className="font-mono text-xs text-ink-500 break-all">
                {run.pause.detail}
              </p>
            )}
          </div>
        </Card>
      )}

      <div
        className={
          runPaused ? `space-y-5 ${pausedUiLock}` : "space-y-5"
        }
      >
      {/* Checkpoint card is keyed off live snapshot/events — NOT run.status —
          so it coexists with awaiting_external / external todo cards. */}
      {Boolean(activeCheckpoint) && !TERMINAL.has(run.status) && (
        <Card className="border-brand-200">
          <CardTitle hint={t("runDetail.checkpoint.hint")}>
            {t("runDetail.checkpoint.title")}
          </CardTitle>
          {activeCheckpoint ? (
            <div className="space-y-3">
              <div className="rounded-md border border-brand-100 bg-brand-50/40 px-3 py-2 text-xs text-ink-700">
                <div>
                  {t("runDetail.checkpoint.targetTask")}:{" "}
                  <span className="font-mono">{activeCheckpoint.downstreamTaskId}</span>{" "}
                  · {activeCheckpoint.downstreamSubject || "—"}
                </div>
                <div className="mt-1">
                  {t("runDetail.checkpoint.targetOwner")}:{" "}
                  <span className="font-mono">{activeCheckpoint.downstreamOwnerAgentId}</span>
                </div>
              </div>
              {activeCheckpoint.items.map((item) => {
                const stateLabel = item.decision === "approved"
                  ? t("runDetail.checkpoint.stateApproved")
                  : item.decision === "rerun_requested"
                  ? t("runDetail.checkpoint.stateRerunRequested")
                  : t("runDetail.checkpoint.statePending");
                const waitingForRerunOutput = item.decision === "rerun_requested";
                const busy = checkpointActingTaskIds.includes(item.taskId);
                const isExternal = item.ownerKind === "external";
                const externalChannelLabel = item.externalChannel === "human"
                  ? t("runDetail.external.channelHuman")
                  : item.externalChannel === "webhook"
                  ? t("runDetail.external.channelWebhook")
                  : item.externalChannel === "remote_csflow"
                  ? t("runDetail.external.channelRemoteCsflow")
                  : item.externalChannel;
                return (
                  <div
                    key={`checkpoint-item-${item.taskId}`}
                    className={
                      item.hasUnreadUpdate
                        ? "rounded-md border border-amber-300 bg-amber-50/50 px-4 py-3 shadow-[0_0_0_1px_rgba(245,158,11,0.2)]"
                        : "rounded-md border border-ink-200 bg-surface px-4 py-3"
                    }
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="text-sm font-medium text-ink-900">
                        {t("runDetail.checkpoint.itemTask")}:{" "}
                        <span className="font-mono">{item.taskId}</span>{" "}
                        · {item.subject || "—"}
                      </div>
                      <div className="flex items-center gap-2">
                        {isExternal && (
                          <span className="pill-info">
                            {t("runDetail.checkpoint.externalItemBadge", {
                              channel: externalChannelLabel,
                            })}
                          </span>
                        )}
                        {item.hasUnreadUpdate && (
                          <span className="pill-warning">
                            {t("runDetail.checkpoint.outputUpdated")}
                          </span>
                        )}
                        <span className="pill-default">{stateLabel}</span>
                      </div>
                    </div>
                    <div className="mt-1 text-xs text-ink-500">
                      {t("runDetail.checkpoint.itemOwner")}:{" "}
                      <span className="font-mono">{item.ownerAgentId}</span>
                    </div>
                    <div className="mt-2 text-xs text-ink-600">
                      {t("runDetail.checkpoint.itemSummary")}
                    </div>
                    <div className="mt-1 rounded-md border border-ink-100 bg-ink-50/60 px-3 py-2 text-sm text-ink-700 whitespace-pre-wrap break-words">
                      {waitingForRerunOutput
                        ? t("runDetail.checkpoint.refreshing")
                        : (item.summary?.trim() || t("runDetail.checkpoint.summaryMissing"))}
                    </div>
                    {item.hasUnreadUpdate && (
                      <div className="mt-2 flex items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                        <span>{t("runDetail.checkpoint.outputUpdatedHint")}</span>
                        <button
                          type="button"
                          className="btn-outline"
                          disabled={busy}
                          onClick={() => void onMarkCheckpointItemRead(item.taskId)}
                        >
                          {t("runDetail.checkpoint.markRead")}
                        </button>
                      </div>
                    )}
                    <div className="mt-3 flex items-center justify-end gap-2">
                      {/* External items: no worktree → no diff to view; rerun is a
                          one-click re-dispatch (feedback has no channel slot). */}
                      {!isExternal && (
                        <CheckpointDiffButton
                          runId={run.id}
                          taskId={item.taskId}
                          agentId={item.ownerAgentId}
                        />
                      )}
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={item.decision === "approved" || busy || checkpointActionsLocked}
                        onClick={() => void onApproveCheckpointItem(item.taskId)}
                      >
                        {item.decision === "approved"
                          ? t("runDetail.checkpoint.approved")
                          : t("runDetail.checkpoint.approve")}
                      </button>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busy || checkpointActionsLocked}
                        onClick={() => {
                          if (isExternal) {
                            void onRerunExternalCheckpointItem(item.taskId);
                            return;
                          }
                          setRerunModalTaskId(item.taskId);
                          setRerunFeedback(item.lastFeedback ?? "");
                        }}
                      >
                        {isExternal
                          ? t("runDetail.checkpoint.redispatch")
                          : t("runDetail.checkpoint.rerun")}
                      </button>
                    </div>
                  </div>
                );
              })}
              <div className="flex justify-end">
                <button
                  type="button"
                  className="btn-danger"
                  onClick={onAbort}
                  disabled={aborting || pausing || continuing}
                >
                  {aborting
                    ? t("runDetail.aborting")
                    : t("runDetail.checkpoint.abortFlow")}
                </button>
              </div>
            </div>
          ) : (
            <div className="text-sm text-ink-600">
              {t("runDetail.checkpoint.refreshing")}
            </div>
          )}
        </Card>
      )}

      {/* External execution node tasks (human todo cards / channel waiting state) */}
      {!TERMINAL.has(run.status) && (
        <ExternalTasksCard
          runId={run.id}
          teamName={run.teamName ?? ""}
          events={events}
        />
      )}

      {(run.specSnapshot?.selectors ?? []).length > 0 && (
        <SelectorsCard
          run={run}
          onChosen={(r) => setRun({ ...run, selectors: r.selectors ?? run.selectors })}
        />
      )}

      {mergeFailures.length > 0 && (
        <Card className="border-rose-200">
          <CardTitle hint={t("runDetail.mergeFailureHint")}>
            {t("runDetail.mergeFailureTitle")} ({mergeFailures.length})
          </CardTitle>
          <div className="space-y-3">
            {mergeFailures.map((item) => {
              const reasonLine = item.reason
                .split(/\r?\n/)
                .map((s) => s.trim())
                .find((s) => s.length > 0) ?? "";
              const failureKindLabel = item.failureKind === "conflict"
                ? t("runDetail.mergeFailureKindConflict")
                : item.failureKind === "environment_error"
                ? t("runDetail.mergeFailureKindEnvironment")
                : t("runDetail.mergeFailureKindUnknown");
              return (
                <div
                  key={`merge-failure-${item.eventId}-${item.agentId}`}
                  className="rounded-md border border-rose-200 bg-rose-50/40 p-4"
                >
                  <div className="text-sm font-medium text-ink-900">
                    {item.agentId}
                    <span className="ml-2 text-xs text-ink-500">({failureKindLabel})</span>
                  </div>
                  <div className="mt-2 text-xs text-ink-600 font-mono break-all">
                    {t("runDetail.mergeFailureSourceBranch")}: {item.sourceBranch}
                  </div>
                  <div className="mt-1 text-xs text-ink-600 font-mono break-all">
                    {t("runDetail.mergeFailureTargetBranch")}: {item.targetBranch}
                  </div>
                  {item.repoRoot && (
                    <div className="mt-1 text-xs text-ink-600 font-mono break-all">
                      {t("runDetail.mergeFailureRepoRoot")}: {item.repoRoot}
                    </div>
                  )}
                  <div className="mt-1 text-xs text-ink-600 font-mono break-all">
                    {t("runDetail.mergeFailureCommand")}:{" "}
                    {`git checkout ${item.targetBranch} && git merge --no-ff ${item.sourceBranch}`}
                  </div>
                  {reasonLine && (
                    <div className="mt-2 text-xs text-ink-700 break-words">
                      {t("runDetail.mergeFailureReason")}: {reasonLine}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {showComplaintPanel && (
        <Card className="border-brand-200">
          <CardTitle>
            {t("runDetail.complaint.title")}
          </CardTitle>
          {run.status === "awaiting_user_complaint" ? (
            <div className="space-y-3">
              <textarea
                className="input min-h-[140px]"
                value={complaintText}
                onChange={(e) => setComplaintText(e.target.value)}
                placeholder={t("runDetail.complaint.placeholder")}
                disabled={complaintSubmitting}
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  className="btn-outline"
                  onClick={onSkipComplaint}
                  disabled={complaintSubmitting}
                >
                  {t("runDetail.complaint.skip")}
                </button>
                <button
                  className="btn-primary"
                  onClick={onSubmitComplaint}
                  disabled={complaintSubmitting}
                >
                  {complaintSubmitting
                    ? t("runDetail.complaint.submitting")
                    : t("runDetail.complaint.action")}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2 text-sm text-ink-600">
              <div>{t("runDetail.complaint.processing")}</div>
              {complaintNotice ? (
                <div className="rounded-md border border-brand-200 bg-brand-50/40 px-3 py-2 text-brand-800">
                  {complaintNotice}
                </div>
              ) : null}
            </div>
          )}
        </Card>
      )}

      <Card className="border-ink-200">
        <CardTitle>
          {t("runDetail.flowInputsTitle")}
        </CardTitle>
        {runInputs.length === 0 ? (
          <div className="text-sm text-ink-500">{t("runDetail.flowInputsEmpty")}</div>
        ) : (
          <div className="space-y-2">
            {runInputs.map(([name, value]) => (
              <div
                key={name}
                className="grid grid-cols-[10rem_minmax(0,1fr)] items-start gap-3 rounded-md border border-ink-100 bg-ink-50/50 px-3 py-2"
              >
                <div className="truncate text-xs font-medium text-ink-700" title={name}>
                  {name}
                </div>
                <div className="overflow-x-auto whitespace-nowrap text-xs text-ink-600">
                  {value}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Leader handoff */}
      {showLeaderReply && (
        <Card className="relative overflow-hidden border-brand-400 bg-gradient-to-br from-ink-900/[0.04] to-surface shadow-[0_0_0_1px_rgb(var(--brand-400)),0_0_32px_-10px_rgb(var(--brand-500))] dark:border-brand-500/70 dark:from-white/[0.06] dark:to-surface dark:shadow-[0_0_0_1px_rgb(var(--brand-500)),0_0_36px_-8px_rgb(var(--brand-500))]">
          {/* Brand spotlight: this is the run's headline deliverable, so it gets
              a glow + ring + left accent bar to stand out from the other cards
              (the surface itself stays neutral — no heavy red fill). */}
          <span className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-brand-500" />
          <CardTitle>
            {t("runDetail.leaderReplyTitle")}
          </CardTitle>
          <div className="text-sm text-ink-700 whitespace-pre-wrap">
            {leaderReply ?? t("runDetail.leaderReplyMissing")}
          </div>
          <div className="mt-3 border-t border-ink-200 pt-2 text-xs text-ink-500">
            {t("runDetail.leaderReplyFootnote")}
          </div>
        </Card>
      )}

      {run.pendingMerges && run.pendingMerges.length > 0 && (
        <Card className="border-amber-200">
          <CardTitle hint={t("runDetail.pendingMergeHint")}>
            {t("runDetail.pendingMerges")} ({run.pendingMerges.length})
          </CardTitle>
          <div className="space-y-3">
            {run.pendingMerges.map((p) => (
              <PendingMergeCard
                key={p.agentId}
                runId={run.id}
                pending={p}
                mergeRepoPath={
                  (p.repoRoot ?? "").trim()
                  || (
                    (run.specSnapshot?.agents as Array<{ id?: string; repo?: string }> | undefined)
                      ?.find((a) => String(a.id ?? "") === p.agentId)
                      ?.repo
                    ?? ""
                  ).trim()
                }
                onMerge={() => onMerge(p.agentId)}
                onDismiss={() => onDismiss(p.agentId)}
              />
            ))}
          </div>
        </Card>
      )}

      {/* Receipt attachments submitted with external-task results (kept
          downloadable after the todo card disappears). */}
      <ExternalAttachmentsCard runId={run.id} events={events} />
      <DerivedFlowsCard events={events} />

      {/* Run diff — what actually landed on the baseline branches. Shown from
          awaiting_user_complaint (worktrees still alive, cleanup deferred)
          through terminal statuses; also visible during complaint_processing
          (read-only — mutating actions blocked in-card). */}
      {RUN_DIFF_VISIBLE.has(run.status) && (
        <RunDiffCard
          runId={run.id}
          runStatus={postRunStatus}
          refreshToken={runDiffRefresh}
          devMode={getDevMode(run.specSnapshot)}
        />
      )}

      {/* Dev-mode PR module — worktrees awaiting a PR decision (same window
          as Run diff; hides itself unless the backend returns pending items) */}
      {POST_RUN_MODULES_VISIBLE.has(run.status) && (
        <FailedAutoMergeCard
          runId={run.id}
          runStatus={postRunStatus}
          onMerged={() => setRunDiffRefresh((v) => v + 1)}
        />
      )}

      {POST_RUN_MODULES_VISIBLE.has(run.status) && (
        <PendingPrCard
          runId={run.id}
          runStatus={postRunStatus}
          onMerged={() => setRunDiffRefresh((v) => v + 1)}
        />
      )}

      {/* Task dependency board */}
      <Card className="p-0 overflow-hidden">
        <div className="px-5 py-3 border-b border-ink-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-ink-900">
              {t("runDetail.boardTitle")}
            </h3>
            <BoardProgressChips run={run} board={board} />
          </div>
          {boardTab === "list" && boardHint ? (
            <div className="text-xs text-ink-500">{boardHint}</div>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-md border border-ink-200 bg-ink-50 p-0.5 text-xs">
              <button
                type="button"
                className={
                  boardTab === "list"
                    ? "rounded-sm bg-surface px-3 py-1 font-medium text-ink-900 shadow-sm"
                    : "rounded-sm px-3 py-1 text-ink-600 hover:text-ink-900 transition-colors"
                }
                onClick={() => setBoardTab("list")}
              >
                {t("runDetail.boardTabList")}
              </button>
              <button
                type="button"
                className={
                  boardTab === "terminal"
                    ? "rounded-sm bg-surface px-3 py-1 font-medium text-ink-900 shadow-sm"
                    : "rounded-sm px-3 py-1 text-ink-600 hover:text-ink-900 transition-colors"
                }
                onClick={() => {
                  setBoardTab("terminal");
                  setReplayOpen(false);
                  setReplayPlaying(false);
                }}
              >
                {t("runDetail.boardTabTerminal")}
              </button>
            </div>
            {TERMINAL.has(run.status) && boardTab === "list" && sortedEvents.length > 0 && (
              <button
                type="button"
                className={replayOpen ? "btn-primary text-xs" : "btn-outline text-xs"}
                onClick={() => {
                  if (replayOpen) {
                    setReplayOpen(false);
                    setReplayPlaying(false);
                  } else {
                    setReplayIndex(0);
                    setReplayOpen(true);
                    setReplayPlaying(true);
                  }
                }}
                title={t("runDetail.replay.hint")}
              >
                {replayOpen ? t("runDetail.replay.exit") : t("runDetail.replay.button")}
              </button>
            )}
          </div>
        </div>
        <BoardProgressBar run={run} board={board} />
        {replayOpen && boardTab === "list" && (
          <div className="flex flex-wrap items-center gap-3 border-b border-[#2a3558] bg-[#0d152b] px-5 py-2.5 text-xs text-[#9ab0df]">
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-[#4f79de] bg-[#15264f] text-[#dce8ff] hover:bg-[#1b2f5f] transition-colors"
              onClick={() => {
                if (replayPlaying) {
                  setReplayPlaying(false);
                } else {
                  if (replayIndex >= replayMaxIndex) setReplayIndex(0);
                  setReplayPlaying(true);
                }
              }}
              aria-label={replayPlaying ? t("runDetail.replay.pause") : t("runDetail.replay.play")}
            >
              {replayPlaying ? "❚❚" : "▶"}
            </button>
            <input
              type="range"
              className="min-w-[160px] flex-1 accent-[#4f79de]"
              min={0}
              max={replayMaxIndex}
              value={Math.min(replayIndex, replayMaxIndex)}
              onChange={(e) => {
                setReplayPlaying(false);
                setReplayIndex(Number(e.target.value));
              }}
              aria-label={t("runDetail.replay.button")}
            />
            <span className="shrink-0 tabular-nums font-mono">
              {Math.min(replayIndex, replayMaxIndex) + 1} / {sortedEvents.length}
            </span>
            {replayEvent && (
              <span className="shrink-0 inline-flex items-center gap-2">
                <span className="font-mono">
                  {new Date(replayEvent.ts).toLocaleTimeString()}
                </span>
                <span className="inline-flex rounded-full bg-[#15264f] px-2 py-0.5 text-[10px] text-[#aebfe8]">
                  {replayEvent.type}
                </span>
              </span>
            )}
          </div>
        )}
        {boardTab === "list" ? (
          <TaskDependencyBoard board={board} paused={run.status === "paused"} />
        ) : (
          <RunTerminalBoard
            listTasks={terminalListTasks}
            items={terminalItems}
            panesLoading={terminalPanesLoading}
            loadedOwners={terminalLoadedOwners}
            error={terminalError}
            selectedTaskId={selectedTerminalTaskId}
            onSelectTaskId={setSelectedTerminalTaskId}
            onSendKey={sendTerminalKey}
          />
        )}
      </Card>

      {/* Live event stream */}
      <Card>
        <CardTitle>
          {t("runDetail.eventsTitle")} ({events.length})
        </CardTitle>
        <EventTable events={events} />
      </Card>
      </div>

      <Modal
        open={!!rerunModalTaskId}
        onClose={() => {
          if (rerunSubmitting) return;
          if (rerunModalTaskId) endCheckpointAction(rerunModalTaskId);
          setRerunModalTaskId(null);
          setRerunFeedback("");
        }}
        title={t("runDetail.checkpoint.rerunModalTitle")}
        width="max-w-2xl"
      >
        <div className="space-y-3">
          {rerunTargetItem && (
            <div className="text-xs text-ink-500">
              {t("runDetail.checkpoint.itemTask")}:{" "}
              <span className="font-mono">{rerunTargetItem.taskId}</span>{" "}
              · {rerunTargetItem.subject || "—"}
            </div>
          )}
          <label className="label">
            {t("runDetail.checkpoint.rerunFeedbackLabel")}
          </label>
          <textarea
            className="textarea h-36"
            value={rerunFeedback}
            onChange={(e) => setRerunFeedback(e.target.value)}
            placeholder={t("runDetail.checkpoint.rerunFeedbackPlaceholder")}
            disabled={rerunSubmitting}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn-outline"
              onClick={() => {
                if (rerunModalTaskId) endCheckpointAction(rerunModalTaskId);
                setRerunModalTaskId(null);
                setRerunFeedback("");
              }}
              disabled={rerunSubmitting}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void onSubmitCheckpointRerun()}
              disabled={rerunSubmitting}
            >
              {rerunSubmitting
                ? t("runDetail.checkpoint.rerunSubmitting")
                : t("runDetail.checkpoint.rerunSubmit")}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

/** Compact progress summary rendered in the board header: running / done /
 *  waiting task counts, derived from the same board model as the graph so the
 *  numbers always agree with what the canvas shows. */
function BoardProgressChips({
  run,
  board,
}: {
  run: RunDetailT;
  board: TaskBoardModel;
}) {
  const { t } = useTranslation();
  // Tasks of a selector branch not taken never run: they are not part of the progress.
  const total = Array.isArray(run.specSnapshot?.tasks)
    ? run.specSnapshot.tasks.length - excludedTaskIds(run.specSnapshot.selectors, run.selectors).size
    : 0;
  if (total <= 0) return null;
  const running = board.visibleNodes.filter((n) => n.state === "dispatched").length;
  const done = board.visibleNodes.filter((n) => n.state === "completed").length;
  const waiting = Math.max(0, total - running - done);
  return (
    <div className="flex items-center gap-1.5 text-[11px] font-medium">
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-100 px-2 py-0.5 text-sky-700">
        <span className="relative inline-flex h-1.5 w-1.5">
          {running > 0 && run.status !== "paused" && (
            <span className="absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-60 animate-ping" />
          )}
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-sky-500" />
        </span>
        {t("runDetail.boardProgressRunning", { count: running })}
      </span>
      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-emerald-700">
        <span className="inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
        {t("runDetail.boardProgressDone", { count: done })}
      </span>
      <span className="inline-flex items-center gap-1.5 rounded-full bg-ink-100 px-2 py-0.5 text-ink-600">
        <span className="inline-flex h-1.5 w-1.5 rounded-full bg-ink-400" />
        {t("runDetail.boardProgressWaiting", { count: waiting })}
      </span>
    </div>
  );
}

/** Hairline progress bar under the board header: completed (emerald) +
 *  running (sky, shimmering) segments over a neutral track. */
function BoardProgressBar({
  run,
  board,
}: {
  run: RunDetailT;
  board: TaskBoardModel;
}) {
  const total = Array.isArray(run.specSnapshot?.tasks)
    ? run.specSnapshot.tasks.length - excludedTaskIds(run.specSnapshot.selectors, run.selectors).size
    : 0;
  if (total <= 0) return null;
  const running = board.visibleNodes.filter((n) => n.state === "dispatched").length;
  const done = board.visibleNodes.filter((n) => n.state === "completed").length;
  const donePct = (done / total) * 100;
  const runningPct = (running / total) * 100;
  return (
    <div className="flex h-1 w-full overflow-hidden bg-ink-100" aria-hidden>
      <div
        className="h-full bg-emerald-500 transition-[width] duration-700 ease-out"
        style={{ width: `${donePct}%` }}
      />
      <div
        className={
          "h-full bg-sky-500 transition-[width] duration-700 ease-out"
          + (run.status === "paused" ? "" : " animate-pulse")
        }
        style={{ width: `${runningPct}%` }}
      />
    </div>
  );
}

function TerminalPaneOutput({ text }: { text: string }) {
  const paneRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = pane.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={paneRef}
      className="h-44 overflow-auto whitespace-pre-wrap break-words px-3 py-3 text-xs text-[#dce8ff]"
    >
      {text}
    </pre>
  );
}

/** An executing task whose pane printed nothing for this long is flagged as
 *  possibly parked on an option menu (working TUIs animate, so idle stays ~0). */
const TERMINAL_STALL_SECONDS = 180;

function isTerminalStalled(item: RunTaskTerminal | undefined): boolean {
  return Boolean(
    item?.executing
      && item.idleSeconds != null
      && item.idleSeconds >= TERMINAL_STALL_SECONDS,
  );
}

/** Fold a fresh owner pane into every task row that shares that owner.
 *  ``executing`` stays per task, so it is left to the list refresh. */
function mergeTerminalPane(
  items: RunTaskTerminal[],
  pane: RunTaskTerminalPane,
): RunTaskTerminal[] {
  return items.map((item) =>
    item.ownerAgentId === pane.ownerAgentId
      ? {
          ...item,
          paneText: pane.paneText,
          available: pane.available,
          idleSeconds: pane.idleSeconds,
          inputAllowed: pane.inputAllowed,
        }
      : item,
  );
}

function TerminalKeyBar({
  stalled,
  executing,
  onSend,
}: {
  stalled: boolean;
  executing: boolean;
  onSend: (key: RunTerminalKey) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState<RunTerminalKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = stalled || expanded;

  async function press(key: RunTerminalKey) {
    if (sending) return;
    setSending(key);
    setError(null);
    try {
      await onSend(key);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setSending(null);
    }
  }

  if (!open) {
    return (
      <div className="flex shrink-0 justify-end border-t border-[#2a3558] px-3 py-1.5">
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] text-[#7f93c4] hover:bg-[#1a2a52] hover:text-[#c9d6ff]"
          onClick={() => setExpanded(true)}
        >
          {t("runDetail.terminal.keysOpen")}
        </button>
      </div>
    );
  }

  const keyBtn =
    "inline-flex h-7 min-w-[2rem] items-center justify-center rounded-md border px-2 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50";
  const arrowBtn = `${keyBtn} border-[#3a4a78] bg-[#16234a] text-[#dce8ff] hover:border-[#5b74b8] hover:bg-[#1d2f60]`;
  const confirmBtn = stalled
    ? `${keyBtn} gap-1 border-amber-400/70 bg-amber-400/20 font-medium text-amber-50 hover:bg-amber-400/30`
    : `${keyBtn} gap-1 border-[#4f79de] bg-[#203a7a] font-medium text-[#e8eeff] hover:bg-[#28478f]`;

  return (
    <div
      className={
        stalled
          ? "shrink-0 border-t border-amber-400/40 bg-amber-400/[0.06] px-3 py-2"
          : "shrink-0 border-t border-[#2a3558] px-3 py-2"
      }
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[11px] leading-snug text-[#9ab0df]">
          {t("runDetail.terminal.keysHelp")}
        </span>
        <button
          type="button"
          className={arrowBtn}
          disabled={sending !== null}
          title={t("runDetail.terminal.keyUp")}
          aria-label={t("runDetail.terminal.keyUp")}
          onClick={() => void press("up")}
        >
          ↑
        </button>
        <button
          type="button"
          className={arrowBtn}
          disabled={sending !== null}
          title={t("runDetail.terminal.keyDown")}
          aria-label={t("runDetail.terminal.keyDown")}
          onClick={() => void press("down")}
        >
          ↓
        </button>
        <button
          type="button"
          className={confirmBtn}
          disabled={sending !== null}
          title={t("runDetail.terminal.keyEnterHint")}
          onClick={() => void press("enter")}
        >
          <span aria-hidden>⏎</span>
          {t("runDetail.terminal.keyEnter")}
        </button>
        {!stalled ? (
          <button
            type="button"
            className="rounded px-1.5 text-[11px] text-[#7f93c4] hover:text-[#c9d6ff]"
            title={t("runDetail.terminal.keysClose")}
            aria-label={t("runDetail.terminal.keysClose")}
            onClick={() => setExpanded(false)}
          >
            ✕
          </button>
        ) : null}
      </div>
      {!executing ? (
        <div className="mt-1 text-[11px] text-amber-200/80">
          {t("runDetail.terminal.keysIdleWarning")}
        </div>
      ) : null}
      {error ? (
        <div className="mt-1 text-[11px] text-rose-300">
          {t("runDetail.terminal.keySendFailed", { error })}
        </div>
      ) : null}
    </div>
  );
}

function RunTerminalBoard({
  listTasks,
  items,
  panesLoading,
  loadedOwners,
  error,
  selectedTaskId,
  onSelectTaskId,
  onSendKey,
}: {
  listTasks: TerminalListTask[];
  items: RunTaskTerminal[];
  panesLoading: boolean;
  loadedOwners: string[];
  error: string | null;
  selectedTaskId: string | null;
  onSelectTaskId: (taskId: string) => void;
  onSendKey: (ownerAgentId: string, key: RunTerminalKey) => Promise<void>;
}) {
  const { t } = useTranslation();
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const loadedOwnerSet = useMemo(() => new Set(loadedOwners), [loadedOwners]);
  const itemByTaskId = useMemo(
    () => new Map(items.map((item) => [item.taskId, item])),
    [items],
  );
  const orderedTasks = listTasks.length > 0
    ? listTasks
    : items.map((item) => ({
        taskId: item.taskId,
        subject: item.subject,
        ownerAgentId: item.ownerAgentId,
      }));
  const selected =
    orderedTasks.find((task) => task.taskId === selectedTaskId)
    ?? orderedTasks[0]
    ?? null;

  useEffect(() => {
    if (!selectedTaskId) return;
    const card = cardRefs.current.get(selectedTaskId);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [selectedTaskId]);

  if (orderedTasks.length === 0) {
    return (
      <div className={`bg-[#090f1f] text-ink-100 px-5 py-6 text-sm ${BOARD_PANEL_HEIGHT}`}>
        {panesLoading
          ? t("runDetail.terminal.loading")
          : (error || t("runDetail.terminal.empty"))}
      </div>
    );
  }

  return (
    <div className="bg-[#090f1f] text-ink-100 p-4">
      <div
        className={`grid min-w-0 gap-4 md:grid-cols-[20rem_minmax(0,1fr)] ${BOARD_PANEL_HEIGHT}`}
      >
        <div className="flex min-h-0 min-w-0 flex-col rounded-md border border-[#2a3558] bg-[#0d152b]">
          <div className="shrink-0 px-3 pt-3 pb-2 text-xs text-[#90a4d8]">
            {t("runDetail.terminal.taskListTitle")}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            <div className="space-y-2">
              {orderedTasks.map((task) => {
                const isSelected = selected?.taskId === task.taskId;
                const ownerLoaded = loadedOwnerSet.has(task.ownerAgentId);
                const stalled = isTerminalStalled(itemByTaskId.get(task.taskId));
                return (
                  <button
                    key={`terminal-task-${task.taskId}`}
                    type="button"
                    disabled={!ownerLoaded}
                    className={
                      !ownerLoaded
                        ? "w-full cursor-not-allowed text-left rounded-md border border-[#2a3558] bg-[#111c39]/70 px-3 py-2 opacity-70"
                        : stalled
                          ? `w-full text-left rounded-md border border-amber-400/70 px-3 py-2 ${isSelected ? "bg-amber-400/15" : "bg-amber-400/[0.07]"}`
                          : isSelected
                            ? "w-full text-left rounded-md border border-[#4f79de] bg-[#15264f] px-3 py-2"
                            : "w-full text-left rounded-md border border-[#2a3558] bg-[#111c39] px-3 py-2"
                    }
                    onClick={() => {
                      if (!ownerLoaded) return;
                      onSelectTaskId(task.taskId);
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm text-[#e8eeff]">
                        {task.subject || "—"}
                      </span>
                      {stalled ? (
                        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400" />
                      ) : null}
                    </div>
                    <div className="mt-1 text-[11px] text-[#9ab0df] font-mono">
                      {task.taskId} · {task.ownerAgentId}
                    </div>
                    {stalled ? (
                      <div className="mt-1 text-[11px] text-amber-200">
                        {t("runDetail.terminal.stallBadge")}
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-col rounded-md border border-[#2a3558] bg-[#0d152b] overflow-hidden">
          <div className="flex shrink-0 items-center justify-between border-b border-[#2a3558] px-3 py-2">
            <div className="text-xs text-[#90a4d8]">{t("runDetail.terminal.paneTitle")}</div>
            {error ? <div className="text-[11px] text-amber-300">{error}</div> : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {orderedTasks.map((task) => {
                const item = itemByTaskId.get(task.taskId);
                const isSelected = selected?.taskId === task.taskId;
                const ownerLoaded = loadedOwnerSet.has(task.ownerAgentId);
                const paneLoading = panesLoading && !ownerLoaded;
                const paneText = paneLoading
                  ? t("runDetail.terminal.paneLoading")
                  : item?.available
                    ? (item.paneText || t("runDetail.terminal.unavailable"))
                    : t("runDetail.terminal.unavailable");
                const stalled = isTerminalStalled(item);
                const cardBorder = stalled
                  ? "border-amber-400/80 ring-1 ring-amber-400/40"
                  : isSelected
                    ? "border-[#4f79de] ring-1 ring-[#4f79de]/40"
                    : "border-[#2a3558]";
                return (
                  <div
                    key={`terminal-card-${task.taskId}`}
                    ref={(node) => {
                      if (node) cardRefs.current.set(task.taskId, node);
                      else cardRefs.current.delete(task.taskId);
                    }}
                    className={`flex min-h-0 flex-col overflow-hidden rounded-md border bg-[#111c39] ${cardBorder}`}
                  >
                    <div className="shrink-0 border-b border-[#2a3558] px-3 py-2">
                      <div className="truncate text-sm text-[#e8eeff]">
                        {task.subject || "—"} · {task.ownerAgentId}
                      </div>
                      <div className="mt-1 break-all text-[11px] text-[#6b7fa8] font-mono">
                        {item?.workDir || "—"}
                      </div>
                    </div>
                    {stalled && item ? (
                      <div className="flex shrink-0 items-start gap-2 border-b border-amber-400/30 bg-amber-400/10 px-3 py-2 text-[11px] leading-relaxed text-amber-100">
                        <span className="mt-[5px] h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400" />
                        <span>
                          {t("runDetail.terminal.stallHint", {
                            minutes: Math.floor((item.idleSeconds ?? 0) / 60),
                          })}
                        </span>
                      </div>
                    ) : null}
                    {paneLoading ? (
                      <div className="flex h-44 items-center justify-center px-3 py-3 text-xs text-[#9ab0df]">
                        {paneText}
                      </div>
                    ) : (
                      <TerminalPaneOutput text={paneText} />
                    )}
                    {!paneLoading && item?.inputAllowed ? (
                      <TerminalKeyBar
                        stalled={stalled}
                        executing={Boolean(item.executing)}
                        onSend={(key) => onSendKey(task.ownerAgentId, key)}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Cubic path that leaves the source and enters the target with a gentle
 *  horizontal bow — reads as "flow" much better than a straight segment. */
function boardEdgePath(sx: number, sy: number, ex: number, ey: number): string {
  const dx = ex - sx;
  const bend = Math.max(18, Math.min(64, Math.abs(dx) * 0.42));
  return `M ${sx} ${sy} C ${sx + bend} ${sy}, ${ex - bend} ${ey}, ${ex} ${ey}`;
}

/** Trim a node subject for the always-on SVG label under each dot. */
function boardNodeLabel(subject: string): string {
  const text = subject.trim();
  if (!text) return "—";
  // CJK glyphs are ~2x as wide as latin ones; budget by width, not length.
  let width = 0;
  let out = "";
  for (const ch of text) {
    width += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1;
    if (width > 14) return `${out}…`;
    out += ch;
  }
  return out;
}

const BOARD_SPLIT_STORAGE_KEY = "csflow-runboard-split";

function clampBoardSplit(value: number): number {
  return Math.min(72, Math.max(28, value));
}

function TaskDependencyBoard({
  board,
  paused = false,
}: {
  board: TaskBoardModel;
  paused?: boolean;
}) {
  const { t } = useTranslation();
  const [hoverNodeId, setHoverNodeId] = useState<string | null>(null);
  const [hoverEdgeKey, setHoverEdgeKey] = useState<string | null>(null);
  // Draggable split between the task list (left) and the graph (right) on
  // md+ screens; the fraction persists across runs via localStorage. On
  // narrow screens the panels stack and the handle is hidden.
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const splitDraggingRef = useRef(false);
  const [splitPct, setSplitPct] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem(BOARD_SPLIT_STORAGE_KEY);
      const v = raw == null ? NaN : Number(raw);
      return Number.isFinite(v) ? clampBoardSplit(v) : 47;
    } catch {
      return 47;
    }
  });

  function onSplitPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    splitDraggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onSplitPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!splitDraggingRef.current || !splitContainerRef.current) return;
    const rect = splitContainerRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSplitPct(clampBoardSplit(((e.clientX - rect.left) / rect.width) * 100));
  }
  function onSplitPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!splitDraggingRef.current) return;
    splitDraggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    try {
      window.localStorage.setItem(BOARD_SPLIT_STORAGE_KEY, String(Math.round(splitPct)));
    } catch {
      /* storage unavailable */
    }
  }

  if (board.visibleNodes.length === 0) {
    return (
      <div className="bg-[#090f1f] text-ink-100 px-5 py-6 text-sm">
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex h-2 w-2 rounded-full bg-sky-400 animate-pulse" />
          {t("runDetail.boardEmpty")}
        </span>
      </div>
    );
  }
  const hovered = board.visibleNodes.find((n) => n.id === hoverNodeId) ?? null;
  const hoveredEdge = hoverEdgeKey
    ? board.edges.find((e) => `${e.from}->${e.to}` === hoverEdgeKey) ?? null
    : null;
  // Direct neighbourhood of the hovered node — used to spotlight its edges
  // and dim unrelated ones so dependency chains pop out on busy graphs.
  const hoverLinked = new Set<string>();
  if (hoverNodeId) {
    hoverLinked.add(hoverNodeId);
    for (const e of board.edges) {
      if (e.from === hoverNodeId) hoverLinked.add(e.to);
      if (e.to === hoverNodeId) hoverLinked.add(e.from);
    }
  }
  const nodeRadius = (n: TaskBoardNode): number => {
    const base = board.baseRadius;
    if (n.isLeaderSummary) return Math.min(base + 2.2, 13);
    if (n.state === "dispatched") return Math.min(base + 1, 11.5);
    return Math.min(base, 11);
  };
  const needsHScroll = board.colCount > DAG_HSCROLL_COL_THRESHOLD;
  const scrollContentWidthPct = needsHScroll
    ? `${(board.width / Math.max(1, board.fitWidth)) * 100}%`
    : undefined;
  // Literal colors (not theme tokens): the board canvas is a fixed dark
  // surface, so theme-inverting `emerald-*`/`amber-*` tokens would lose
  // contrast in dark mode.
  const checkpointBadge = (n: TaskBoardNode): { label: string; className: string } | null => {
    if (!n.hasCheckpoint || n.checkpointState === "none") return null;
    if (n.checkpointState === "approved") {
      return {
        label: t("runDetail.boardCheckpointApproved"),
        className: "inline-flex rounded-full bg-[#047857]/30 px-2 py-0.5 text-[10px] text-[#d1fae5]",
      };
    }
    if (n.checkpointState === "rerun_requested") {
      return {
        label: t("runDetail.boardCheckpointRerun"),
        className: "inline-flex rounded-full bg-[#d97706]/30 px-2 py-0.5 text-[10px] text-[#fef3c7]",
      };
    }
    return {
      label: t("runDetail.boardCheckpointPending"),
      className: "inline-flex rounded-full bg-[#f59e0b]/20 px-2 py-0.5 text-[10px] text-[#fef3c7]",
    };
  };

  return (
    <div className="bg-[#090f1f] text-ink-100 p-4">
      <div
        ref={splitContainerRef}
        className="flex min-w-0 flex-col gap-4 md:grid md:gap-0"
        style={{ gridTemplateColumns: `minmax(220px, ${splitPct}%) 14px minmax(0, 1fr)` }}
      >
        <div className="min-w-0 rounded-md border border-[#2a3558] bg-[#0d152b] p-3 min-h-[360px]">
          <div className="text-xs text-[#90a4d8] mb-2">
            {t("runDetail.boardTaskListTitle")}
          </div>
          <div className="space-y-2">
            {board.listNodes.map((n) => {
              const cpBadge = checkpointBadge(n);
              const isHovered = hoverNodeId === n.id;
              return (
                <div
                  key={`list-${n.id}`}
                  onMouseEnter={() => setHoverNodeId(n.id)}
                  onMouseLeave={() => setHoverNodeId((cur) => (cur === n.id ? null : cur))}
                  className={
                    isHovered
                      ? "w-full text-left rounded-md border border-[#4f79de] bg-[#15264f] px-3 py-2 transition-colors duration-150 border-l-[3px]"
                      : "w-full text-left rounded-md border border-[#2a3558] bg-[#111c39] px-3 py-2 transition-colors duration-150 border-l-[3px]"
                  }
                  style={{
                    borderLeftColor: n.isLeaderSummary
                      ? "#f5b942"
                      : n.state === "dispatched"
                      ? "#38bdf8"
                      : "#10b981",
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 text-sm text-[#e8eeff] truncate">
                      {n.subject}
                    </div>
                    {n.state === "completed" && n.durationMinutes != null && (
                      <span className="shrink-0 inline-flex rounded-full bg-[#1a3a2a] px-2 py-0.5 text-[10px] text-[#a7f3d0]">
                        {t("runDetail.boardTaskDurationMinutes", {
                          minutes: formatBoardDurationMinutes(n.durationMinutes),
                        })}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center justify-between">
                    <span className="text-[11px] text-[#9ab0df] font-mono">
                      {n.ownerAgentId}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {cpBadge && (
                        <>
                          <span className="inline-flex rounded-full bg-[#f59e0b]/20 px-2 py-0.5 text-[10px] text-[#fef3c7]">
                            {t("runDetail.boardCheckpointBadge")}
                          </span>
                          <span className={cpBadge.className}>
                            {cpBadge.label}
                          </span>
                        </>
                      )}
                      {/* Literal colors: this board is a fixed dark canvas, so the
                          theme-inverting sky/emerald tokens must not be used here. */}
                      <span
                        className={
                          n.state === "dispatched"
                            ? paused
                              // Interrupted by pause + reset to pending — muted
                              // amber "will re-run on continue", no live pulse.
                              ? "inline-flex items-center gap-1 rounded-full bg-[#f5b942]/20 px-2 py-0.5 text-[10px] text-[#fcd34d]"
                              : "inline-flex items-center gap-1 rounded-full bg-[#38bdf8]/20 px-2 py-0.5 text-[10px] text-[#7dd3fc]"
                            : "inline-flex items-center gap-1 rounded-full bg-[#10b981]/20 px-2 py-0.5 text-[10px] text-[#6ee7b7]"
                        }
                      >
                        {n.state === "dispatched" && !paused && (
                          <span className="relative inline-flex h-1.5 w-1.5">
                            <span className="absolute inline-flex h-full w-full rounded-full bg-[#38bdf8] opacity-60 animate-ping" />
                            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[#38bdf8]" />
                          </span>
                        )}
                        {n.state === "dispatched"
                          ? paused
                            ? t("runDetail.boardNodePaused")
                            : t("runDetail.boardNodeRunning")
                          : t("runDetail.boardNodeDone")}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div
          className="hidden md:flex items-stretch justify-center cursor-col-resize select-none group"
          style={{ touchAction: "none" }}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("runDetail.boardSplitHandle")}
          onPointerDown={onSplitPointerDown}
          onPointerMove={onSplitPointerMove}
          onPointerUp={onSplitPointerUp}
          onPointerCancel={onSplitPointerUp}
        >
          <div className="my-auto h-16 w-1 rounded-full bg-[#2a3558] transition-colors group-hover:bg-[#4f79de] group-active:bg-[#4f79de]" />
        </div>
        <div className="flex min-w-0 w-full min-h-[360px] flex-col overflow-x-auto overflow-y-hidden rounded-md border border-[#2a3558] bg-[#0d152b]">
          <div
            className="relative min-w-full flex-1"
            style={scrollContentWidthPct ? { width: scrollContentWidthPct } : undefined}
          >
            {/* Faint dotted grid so the canvas reads as a "radar" surface. */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(circle at 1px 1px, rgba(122,164,255,0.14) 1px, transparent 0) 0 0 / 20px 20px",
              }}
              aria-hidden
            />
            <svg
              className="relative w-full h-auto block"
              viewBox={`0 0 ${board.width} ${board.height}`}
              preserveAspectRatio="xMidYMid meet"
            >
              <defs>
                <marker
                  id="arrow-open-normal"
                  markerWidth="10"
                  markerHeight="10"
                  refX="9"
                  refY="5"
                  orient="auto"
                >
                  <path d="M1,1 L9,5 L1,9" fill="none" stroke="#4d679d" strokeWidth="1.6" />
                </marker>
                <marker
                  id="arrow-open-highlight"
                  markerWidth="10"
                  markerHeight="10"
                  refX="9"
                  refY="5"
                  orient="auto"
                >
                  <path d="M1,1 L9,5 L1,9" fill="none" stroke="#f5b942" strokeWidth="1.8" />
                </marker>
                <filter id="run-node-glow" x="-80%" y="-80%" width="260%" height="260%">
                  <feGaussianBlur stdDeviation="3.2" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {board.edges.map((e) => {
                const from = board.nodeById.get(e.from);
                const to = board.nodeById.get(e.to);
                if (!from || !to) return null;
                const edgeKey = `${e.from}->${e.to}`;
                const sx = from.x;
                const sy = from.y;
                const tx = to.x;
                const ty = to.y;
                const dx = tx - sx;
                const dy = ty - sy;
                const dist = Math.sqrt(dx * dx + dy * dy) || 1;
                const endGap = nodeRadius(to) + 3;
                const ex = tx - (dx / dist) * endGap;
                const ey = ty - (dy / dist) * endGap;
                const startGap = nodeRadius(from) + 2;
                const bx = sx + (dx / dist) * startGap;
                const by = sy + (dy / dist) * startGap;
                const edgeHovered = hoverEdgeKey === edgeKey;
                const stroke = e.highlight || edgeHovered ? "#f5b942" : "#4d679d";
                const marker = e.highlight || edgeHovered
                  ? "url(#arrow-open-highlight)"
                  : "url(#arrow-open-normal)";
                const d = boardEdgePath(bx, by, ex, ey);
                const dimmed = !edgeHovered && hoverNodeId !== null
                  && !(hoverLinked.has(e.from) && hoverLinked.has(e.to));
                const midX = (bx + ex) / 2;
                const midY = (by + ey) / 2;
                return (
                  <g
                    key={`edge-${e.from}-${e.to}`}
                    className="transition-opacity duration-200"
                    opacity={dimmed ? 0.18 : 1}
                    onMouseEnter={() => {
                      setHoverNodeId(null);
                      setHoverEdgeKey(edgeKey);
                    }}
                    onMouseLeave={() =>
                      setHoverEdgeKey((cur) => (cur === edgeKey ? null : cur))
                    }
                    style={{ cursor: e.inboxMessage ? "help" : "default" }}
                    data-edge-mid-x={midX}
                    data-edge-mid-y={midY}
                  >
                    {/* Wide invisible hit target so thin arrows are easy to hover. */}
                    <path
                      d={d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                    <path
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={edgeHovered ? 2.4 : 1.8}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      markerEnd={marker}
                      opacity={0.7}
                    />
                    {e.animate && (
                      <path
                        d={d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        markerEnd={marker}
                        className="dep-edge-flow"
                      />
                    )}
                  </g>
                );
              })}
              {board.visibleNodes.map((n) => {
                // Status palette matches the header chips: sky = running,
                // emerald = done, amber = leader summary.
                const ringStroke = n.isLeaderSummary
                  ? "#f5b942"
                  : n.state === "dispatched"
                  ? "#38bdf8"
                  : "#34d399";
                const fill = n.isLeaderSummary
                  ? "#f5b942"
                  : n.state === "dispatched"
                  ? "#38bdf8"
                  : "#10b981";
                const radius = nodeRadius(n);
                const checkpointColor = n.checkpointState === "approved"
                  ? "#22c55e"
                  : n.checkpointState === "rerun_requested"
                  ? "#f59e0b"
                  : "#facc15";
                const dimmed = hoverNodeId !== null && !hoverLinked.has(n.id);
                return (
                  <g
                    key={`node-${n.id}`}
                    className="transition-opacity duration-200"
                    opacity={dimmed ? 0.25 : 1}
                    onMouseEnter={() => setHoverNodeId(n.id)}
                    onMouseLeave={() => setHoverNodeId((cur) => (cur === n.id ? null : cur))}
                    style={{ cursor: "default" }}
                  >
                    {n.state === "dispatched" && !paused && (
                      <circle
                        cx={n.x}
                        cy={n.y}
                        r={radius + 6}
                        className="dep-node-pulse"
                        stroke={ringStroke}
                        fill="none"
                      />
                    )}
                    <circle
                      cx={n.x}
                      cy={n.y}
                      r={radius}
                      fill={fill}
                      stroke={ringStroke}
                      strokeWidth={n.isLeaderSummary ? 2.2 : 1.6}
                      filter={n.state === "dispatched" || n.isLeaderSummary
                        ? "url(#run-node-glow)"
                        : undefined}
                    >
                      <title>{`${n.subject} · ${n.ownerAgentId}`}</title>
                    </circle>
                    {/* Completed nodes get a small check glyph for at-a-glance state. */}
                    {n.state === "completed" && !n.isLeaderSummary && (
                      <path
                        d={`M ${n.x - 3.4} ${n.y + 0.2} l 2.4 2.6 l 4.4 -5.2`}
                        fill="none"
                        stroke="#052e1b"
                        strokeWidth={1.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        pointerEvents="none"
                      />
                    )}
                    {n.isLeaderSummary && (
                      <text
                        x={n.x}
                        y={n.y + 3.4}
                        textAnchor="middle"
                        fontSize={9}
                        fontWeight="700"
                        fill="#3d2a05"
                        pointerEvents="none"
                      >
                        ★
                      </text>
                    )}
                    {n.isExternal && !n.isLeaderSummary && (
                      <text
                        x={n.x}
                        y={n.y + 3.2}
                        textAnchor="middle"
                        fontSize={9}
                        fontWeight="700"
                        fill="#1e1033"
                        pointerEvents="none"
                      >
                        ⎔
                      </text>
                    )}
                    {/* Always-on subject label under the node. */}
                    <text
                      x={n.x}
                      y={n.y + radius + 12}
                      textAnchor="middle"
                      fontSize={9}
                      fill={dimmed ? "#5c6e94" : "#aebfe8"}
                      pointerEvents="none"
                    >
                      {boardNodeLabel(n.subject)}
                    </text>
                    {n.hasCheckpoint && n.checkpointState !== "none" && (
                      <g>
                        <circle
                          cx={n.x + radius + 5}
                          cy={n.y - radius - 5}
                          r={4.5}
                          fill={checkpointColor}
                          stroke="#0b1220"
                          strokeWidth={1}
                        />
                        <text
                          x={n.x + radius + 5}
                          y={n.y - radius - 3.6}
                          textAnchor="middle"
                          fontSize={6}
                          fontWeight="700"
                          fill="#0b1220"
                        >
                          !
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>
            {hovered && !hoveredEdge && (
              <div
                className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-[#2a3558] bg-[#020817]/95 px-2.5 py-1.5 text-xs text-white shadow-lg whitespace-nowrap"
                style={{
                  left: `${(hovered.x / board.width) * 100}%`,
                  top: `${(hovered.y / board.height) * 100}%`,
                }}
              >
                <span className="font-medium">{hovered.subject}</span>
                <span className="ml-1.5 font-mono text-[10px] text-[#9ab0df]">
                  {hovered.ownerAgentId}
                </span>
              </div>
            )}
            {hoveredEdge && (
              <div
                className="pointer-events-none absolute z-10 max-w-[min(360px,70%)] -translate-x-1/2 -translate-y-full rounded-md border border-[#2a3558] bg-[#020817]/95 px-2.5 py-1.5 text-xs text-white shadow-lg"
                style={{
                  left: (() => {
                    const from = board.nodeById.get(hoveredEdge.from);
                    const to = board.nodeById.get(hoveredEdge.to);
                    if (!from || !to) return "50%";
                    return `${(((from.x + to.x) / 2) / board.width) * 100}%`;
                  })(),
                  top: (() => {
                    const from = board.nodeById.get(hoveredEdge.from);
                    const to = board.nodeById.get(hoveredEdge.to);
                    if (!from || !to) return "40%";
                    return `${(((from.y + to.y) / 2) / board.height) * 100}%`;
                  })(),
                }}
              >
                <div className="mb-0.5 text-[10px] uppercase tracking-wide text-[#9ab0df]">
                  {t("runDetail.boardEdgeInboxTitle")}
                </div>
                <div className="whitespace-pre-wrap break-words text-[#e8eeff]">
                  {hoveredEdge.inboxMessage?.trim()
                    || t("runDetail.boardEdgeInboxEmpty")}
                </div>
              </div>
            )}
          </div>
          {/* Legend */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#2a3558]/70 px-3 py-2 text-[10px] text-[#8aa0d0]">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#38bdf8]" />
              {t("runDetail.boardNodeRunning")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#10b981]" />
              {t("runDetail.boardNodeDone")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#f5b942]" />
              {t("runDetail.boardLegendSummary")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-full border border-violet-400/80 bg-violet-500/30 text-[7px] font-bold text-violet-100">
                ⎔
              </span>
              {t("runDetail.boardLegendExternal")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-full bg-[#facc15] text-[7px] font-bold text-[#0b1220]">
                !
              </span>
              {t("runDetail.boardLegendCheckpoint")}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────


function mergeById(prev: RunWsEvent[], next: RunWsEvent): RunWsEvent[] {
  if (prev.some((e) => e.id === next.id)) return prev;
  return [...prev, next].sort((a, b) => a.id - b.id);
}

function extractActiveCheckpoint(events: RunWsEvent[]): ActiveCheckpoint | null {
  let active: ActiveCheckpoint | null = null;
  const ordered = [...events].sort((a, b) => a.id - b.id);
  for (const e of ordered) {
    if (e.type === "task_checkpoint_waiting" || e.type === "task_checkpoint_updated") {
      active = parseCheckpointPayload(e.payload);
      continue;
    }
    if (e.type === "task_checkpoint_cleared") {
      active = null;
    }
  }
  return active;
}

function parseCheckpointPayload(payload: Record<string, unknown>): ActiveCheckpoint | null {
  const downstreamTaskId = firstNonEmptyString(
    payload["downstream_task_id"],
    payload["downstreamTaskId"],
  );
  if (!downstreamTaskId) return null;
  const downstreamSubject = firstNonEmptyString(
    payload["downstream_subject"],
    payload["downstreamSubject"],
  ) ?? "";
  const downstreamOwnerAgentId = firstNonEmptyString(
    payload["downstream_owner_agent_id"],
    payload["downstreamOwnerAgentId"],
  ) ?? "";
  const allApproved = Boolean(payload["all_approved"] ?? payload["allApproved"]);
  const rawItems = Array.isArray(payload["items"]) ? payload["items"] : [];
  const items: CheckpointItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const taskId = firstNonEmptyString(row["task_id"], row["taskId"]);
    if (!taskId) continue;
    const subject = firstNonEmptyString(row["subject"]) ?? "";
    const ownerAgentId = firstNonEmptyString(
      row["owner_agent_id"],
      row["ownerAgentId"],
      row["from_agent"],
      row["fromAgent"],
    ) ?? "";
    const summary = firstNonEmptyString(row["summary"]);
    const decisionRaw = firstNonEmptyString(row["decision"]) ?? "pending";
    const decision: CheckpointDecision =
      decisionRaw === "approved"
        ? "approved"
        : decisionRaw === "rerun_requested"
        ? "rerun_requested"
        : "pending";
    const rerunCountRaw = row["rerun_count"] ?? row["rerunCount"] ?? 0;
    const rerunCount = Number.isFinite(Number(rerunCountRaw))
      ? Number(rerunCountRaw)
      : 0;
    const lastFeedback = firstNonEmptyString(
      row["last_feedback"],
      row["lastFeedback"],
    );
    const hasUnreadUpdate = Boolean(
      row["has_unread_update"] ?? row["hasUnreadUpdate"],
    );
    const ownerKind = firstNonEmptyString(row["owner_kind"], row["ownerKind"]) ?? "";
    const externalChannel = firstNonEmptyString(
      row["external_channel"],
      row["externalChannel"],
    ) ?? "";
    items.push({
      taskId,
      subject,
      ownerAgentId,
      ownerKind,
      externalChannel,
      summary,
      decision,
      rerunCount,
      lastFeedback,
      hasUnreadUpdate,
    });
  }
  return {
    downstreamTaskId,
    downstreamSubject,
    downstreamOwnerAgentId,
    allApproved,
    items,
  };
}

function checkpointDecisionToBoardState(decision: CheckpointDecision): CheckpointBoardState {
  if (decision === "approved") return "approved";
  if (decision === "rerun_requested") return "rerun_requested";
  return "pending";
}

function collectCheckpointBoardStates(
  events: RunWsEvent[],
  activeCheckpoint: ActiveCheckpoint | null,
): Map<string, CheckpointBoardState> {
  const states = new Map<string, CheckpointBoardState>();
  const applyCheckpointPayload = (payload: Record<string, unknown>) => {
    const cp = parseCheckpointPayload(payload);
    if (!cp) return;
    for (const item of cp.items) {
      states.set(item.taskId, checkpointDecisionToBoardState(item.decision));
    }
  };
  const ordered = [...events].sort((a, b) => a.id - b.id);
  for (const e of ordered) {
    if (
      e.type === "task_checkpoint_waiting"
      || e.type === "task_checkpoint_updated"
      || e.type === "task_checkpoint_cleared"
    ) {
      applyCheckpointPayload(e.payload ?? {});
    }
  }
  if (activeCheckpoint) {
    for (const item of activeCheckpoint.items) {
      states.set(item.taskId, checkpointDecisionToBoardState(item.decision));
    }
  }
  return states;
}


function extractMergeFailures(events: RunWsEvent[]): MergeFailureItem[] {
  const byKey = new Map<string, MergeFailureItem>();
  const ordered = [...events].sort((a, b) => b.id - a.id);
  for (const e of ordered) {
    if (e.type !== "merge_conflict" && e.type !== "merge_error") continue;
    const payload = e.payload ?? {};
    const sourceBranch = firstNonEmptyString(
      payload["source_branch"],
      payload["sourceBranch"],
      payload["branch"],
    );
    if (!sourceBranch) continue;
    const targetBranch = firstNonEmptyString(
      payload["target_branch"],
      payload["targetBranch"],
      DEFAULT_TARGET_BRANCH,
    ) ?? DEFAULT_TARGET_BRANCH;
    const repoRoot = firstNonEmptyString(
      payload["repo_root"],
      payload["repoRoot"],
    );
    const reason = firstNonEmptyString(payload["stderr"]) ?? "";
    const failureKindRaw = firstNonEmptyString(
      payload["failure_kind"],
      payload["failureKind"],
    );
    const failureKind: MergeFailureKind = failureKindRaw === "conflict"
      ? "conflict"
      : failureKindRaw === "environment_error"
      ? "environment_error"
      : e.type === "merge_conflict"
      ? "conflict"
      : e.type === "merge_error"
      ? "environment_error"
      : "unknown";
    const agentId = e.agentId ?? "—";
    const key = `${agentId}::${sourceBranch}::${targetBranch}`;
    if (byKey.has(key)) continue;
    byKey.set(key, {
      eventId: e.id,
      eventType: e.type,
      agentId,
      sourceBranch,
      targetBranch,
      repoRoot,
      failureKind,
      reason,
    });
  }
  return [...byKey.values()].sort((a, b) => b.eventId - a.eventId);
}


function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text) return text;
  }
  return null;
}


function PendingMergeCard({
  runId,
  pending,
  mergeRepoPath,
  onMerge,
  onDismiss,
}: {
  runId: string;
  pending: PendingMerge;
  /** Directory merges land in (``repo_root`` from finalize, not ``targetBranch``). */
  mergeRepoPath: string;
  onMerge: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const targetBranch = pending.targetBranch?.trim() || DEFAULT_TARGET_BRANCH;
  const mergeInto = mergeRepoPath.trim();
  const diff = pending.diffSummary as {
    files_changed?: number | string[];
    insertions?: number;
    deletions?: number;
    commit_count?: number;
  };
  const fileCount = Array.isArray(diff?.files_changed)
    ? diff.files_changed.length
    : diff?.files_changed;

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<PendingMergeDiff | null>(null);

  const openDiff = useCallback(async () => {
    setDiffOpen(true);
    setDiffLoading(true);
    setDiffError(null);
    setDiffData(null);
    try {
      const data = await api.getPendingMergeDiff(runId, pending.agentId);
      setDiffData(data);
    } catch (e) {
      setDiffError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setDiffLoading(false);
    }
  }, [runId, pending.agentId]);

  return (
    <div className="rounded-md border border-amber-200 bg-amber-50/40 p-4 flex items-center justify-between gap-3">
      <div>
        <div className="font-medium text-ink-900">
          {pending.agentId}{" "}
          <span className="font-mono text-xs text-ink-500">
            ({pending.branch} → {targetBranch})
          </span>
        </div>
        <div className="text-xs text-ink-500 mt-1">
          {t("runDetail.mergeTarget")}: {mergeInto || "—"}
        </div>
        <div className="text-xs text-ink-500 mt-1">
          {fileCount != null
            ? `${fileCount} files · +${diff.insertions ?? 0} / -${diff.deletions ?? 0} · ${diff.commit_count ?? 0} commits`
            : t("common.none")}
        </div>
        {pending.leaderSuggestion && (
          <div className="text-xs text-ink-700 mt-2 italic">
            {t("runDetail.leaderSuggestion")}: “{pending.leaderSuggestion}”
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <button className="btn-outline" onClick={() => void openDiff()}>
          {t("runDetail.viewDiff")}
        </button>
        <button className="btn-primary" onClick={onMerge}>
          {t("runDetail.merge")}
        </button>
        <button className="btn-outline" onClick={onDismiss}>
          {t("runDetail.dismiss")}
        </button>
      </div>
      <Modal
        open={diffOpen}
        onClose={() => setDiffOpen(false)}
        title={t("runDetail.diffModalTitle", { agent: pending.agentId })}
        width="max-w-5xl"
      >
        <PendingMergeDiffBody
          loading={diffLoading}
          error={diffError}
          data={diffData}
        />
      </Modal>
    </div>
  );
}


function PendingMergeDiffBody({
  loading,
  error,
  data,
  hideBaseAhead = false,
  emptyText,
}: {
  loading: boolean;
  error: string | null;
  data: PendingMergeDiff | null;
  hideBaseAhead?: boolean;
  emptyText?: string;
}) {
  const { t } = useTranslation();
  if (loading) return <Loading />;
  if (error) return <ErrorBox>{error}</ErrorBox>;
  if (!data) return null;
  const hasPatch = data.patch.trim().length > 0;
  const hasUncommitted = data.uncommittedPatch.trim().length > 0;
  return (
    <div className="space-y-3">
      <div className="text-xs text-ink-500 font-mono break-all">
        {data.branch}
        {data.baseBranch ? ` (base: ${data.baseBranch})` : ""} → {data.targetBranch}
        {data.branchAhead > 0
          ? ` · ${t("runDetail.diffBranchAhead", { count: data.branchAhead })}`
          : ""}
      </div>
      {!hideBaseAhead && data.baseAhead > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50/60 px-3 py-2 text-xs text-amber-700">
          {t("runDetail.diffBaseAhead", { count: data.baseAhead })}
        </div>
      )}
      {!hasPatch && !hasUncommitted ? (
        <div className="text-sm text-ink-500">{emptyText ?? t("runDetail.diffEmpty")}</div>
      ) : (
        <>
          {hasPatch && (
            <div>
              {data.patchTruncated && (
                <div className="text-xs text-amber-600 mb-1">
                  {t("runDetail.diffTruncated")}
                </div>
              )}
              <DiffView patch={data.patch} />
            </div>
          )}
          {hasUncommitted && (
            <div>
              <div className="text-xs font-medium text-ink-700 mt-2 mb-1">
                {t("runDetail.diffUncommitted")}
              </div>
              {data.uncommittedTruncated && (
                <div className="text-xs text-amber-600 mb-1">
                  {t("runDetail.diffTruncated")}
                </div>
              )}
              <DiffView patch={data.uncommittedPatch} />
            </div>
          )}
        </>
      )}
    </div>
  );
}


/** "View changes" button for one manual-checkpoint item: opens a modal with the
 *  full worktree diff (committed + uncommitted, vs baseline) of the item's owner
 *  agent, so the reviewer can inspect all changes so far before approving. */
function CheckpointDiffButton({
  runId,
  taskId,
  agentId,
}: {
  runId: string;
  taskId: string;
  agentId: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PendingMergeDiff | null>(null);

  const openDiff = useCallback(async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    setData(null);
    try {
      setData(await api.getCheckpointItemDiff(runId, taskId));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [runId, taskId]);

  return (
    <>
      <button type="button" className="btn-outline" onClick={() => void openDiff()}>
        {t("runDetail.viewDiff")}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t("runDetail.diffModalTitle", { agent: agentId })}
        width="max-w-5xl"
      >
        {/* hideBaseAhead: this is a review checkpoint, not a merge action — the
            "base moved on, merge may need reconcile" warning is irrelevant here,
            and for auto-merged sub-tasks the branch is already on the base. */}
        <PendingMergeDiffBody
          loading={loading}
          error={error}
          data={data}
          hideBaseAhead
        />
      </Modal>
    </>
  );
}


/** Render a unified diff patch with per-line +/- coloring. */
function DiffView({ patch }: { patch: string }) {
  const lines = patch.split("\n");
  return (
    <pre className="max-h-[60vh] overflow-auto rounded-md border border-ink-200 bg-ink-50 dark:bg-ink-900/40 p-3 text-xs font-mono leading-relaxed">
      {lines.map((line, i) => {
        // Highlight added/removed lines with a background tint (not just text
        // color) so the diff reads clearly at a glance in the Run diff module.
        let cls = "text-ink-600";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          cls =
            "text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 dark:bg-emerald-500/15";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          cls = "text-red-700 dark:text-red-300 bg-red-500/10 dark:bg-red-500/15";
        } else if (line.startsWith("@@")) {
          cls =
            "text-sky-700 dark:text-sky-300 bg-sky-500/10 dark:bg-sky-500/15 font-semibold";
        } else if (line.startsWith("=====")) {
          // Per-merge header injected when an agent has multiple merges.
          cls = "text-brand-700 dark:text-brand-300 bg-brand-500/10 font-semibold";
        } else if (
          line.startsWith("diff ") ||
          line.startsWith("index ") ||
          line.startsWith("+++") ||
          line.startsWith("---")
        ) {
          cls = "text-ink-500 font-semibold";
        }
        return (
          <div key={i} className={`${cls} px-1 -mx-1`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}


/** Post-run "Run diff" module: agents whose branch merged into a baseline
 *  during this run (includes OpenClaw). Rendered from awaiting_user_complaint
 *  through terminal runs. Mutating actions (revert) blocked during
 *  complaint_processing. */
function RunDiffCard({
  runId,
  runStatus,
  refreshToken = 0,
  devMode = false,
}: {
  runId: string;
  runStatus: string;
  refreshToken?: number;
  devMode?: boolean;
}) {
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const actionsBlocked = runStatus === "complaint_processing";
  const revertLabelKey = devMode ? "runDetail.runDiffRevert" : "runDetail.runDiffRevertPlain";
  const revertTitleKey = devMode
    ? "runDetail.runDiffRevertConfirmTitle"
    : "runDetail.runDiffRevertConfirmTitlePlain";
  const revertBodyKey = devMode
    ? "runDetail.runDiffRevertConfirmBody"
    : "runDetail.runDiffRevertConfirmBodyPlain";
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<RunDiffAgent[]>([]);
  const [prs, setPrs] = useState<RunPrGroup[]>([]);
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  const [revertingId, setRevertingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getRunDiff(runId);
      setAgents(res.items ?? []);
      setPrs(res.prs ?? []);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    void load();
    // refreshToken bumps when a pending-PR direct merge lands new content on
    // the baseline, so the merged entry appears here without a page reload.
  }, [load, refreshToken]);

  const onRevert = useCallback(
    async (agentId: string) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t(revertBodyKey, { agent: agentId }),
        {
          title: t(revertTitleKey),
          okText: t("runDetail.runDiffRevertConfirmOk"),
          danger: true,
        },
      );
      if (!ok) return;
      setRevertingId(agentId);
      try {
        await api.revertRunAgentMerge(runId, agentId);
        // Reverted agent drops out of the list — reload to reflect it.
        await load();
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.runDiffRevertFailed", { reason }));
      } finally {
        setRevertingId(null);
      }
    },
    [runId, confirm, alert, t, load, actionsBlocked, revertBodyKey, revertTitleKey],
  );

  return (
    <Card className="border-ink-200">
      <CardTitle>{t("runDetail.runDiffTitle")}</CardTitle>
      <div className="text-xs text-ink-500 mb-3">{t("runDetail.runDiffHint")}</div>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorBox>{t("runDetail.runDiffLoadError")}</ErrorBox>
      ) : agents.length === 0 && prs.length === 0 ? (
        <div className="text-sm text-ink-500">{t("runDetail.runDiffEmpty")}</div>
      ) : (
        <div className="space-y-2">
          {agents.map((a) => (
            <div
              key={a.agentId}
              className="flex items-center justify-between gap-3 rounded-md border border-ink-200 bg-ink-50/40 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-ink-900">{a.agentId}</div>
                <div className="truncate text-xs text-ink-500 font-mono">
                  {a.branch}
                  {a.repoRoot ? ` → ${a.repoRoot}` : ""}
                </div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className="text-xs text-ink-500">
                  {t("runDetail.runDiffAgentSummary", {
                    commits: a.commitCount,
                    files: a.filesChanged,
                  })}
                </span>
                {(a.insertions > 0 || a.deletions > 0) && (
                  <span className="text-xs font-mono">
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{a.insertions}
                    </span>{" "}
                    <span className="text-red-600 dark:text-red-400">
                      -{a.deletions}
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() => setOpenAgent(a.agentId)}
                >
                  {t("runDetail.runDiffViewDiff")}
                </button>
                <button
                  type="button"
                  className="btn-outline text-red-600 dark:text-red-400"
                  disabled={revertingId !== null}
                  onClick={() => void onRevert(a.agentId)}
                >
                  {revertingId === a.agentId
                    ? t("runDetail.runDiffReverting")
                    : t(revertLabelKey)}
                </button>
              </div>
            </div>
          ))}
          {prs.map((g) => (
            <div
              key={`pr-${g.agentId}`}
              className="flex items-center justify-between gap-3 rounded-md border border-purple-200 bg-purple-50/40 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-ink-900">
                  {g.agentId}
                  <span className="ml-2 rounded bg-purple-100 px-1.5 py-0.5 text-xs font-semibold text-purple-700">
                    PR
                  </span>
                </div>
                <div className="truncate text-xs text-ink-500 font-mono">
                  {g.branch}
                  {g.targetBranch ? ` → ${g.targetBranch}` : ""}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                {g.prs.map((p) => (
                  <a
                    key={p.prUrl}
                    href={p.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={p.title || p.prUrl}
                    className="btn-outline text-purple-700"
                  >
                    {t("runDetail.runDiffViewPr")}
                    {p.state ? ` (${p.state.toLowerCase()})` : ""}
                  </a>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      <Modal
        open={openAgent !== null}
        onClose={() => setOpenAgent(null)}
        title={t("runDetail.runDiffModalTitle", { agent: openAgent ?? "" })}
        width="max-w-5xl"
      >
        {openAgent !== null && <RunAgentDiffBody runId={runId} agentId={openAgent} />}
      </Modal>
    </Card>
  );
}


type PendingPrBusy = { agentId: string; action: "submit" | "merge" | "discard" };

type FailedAutoMergeBusy = { agentId: string; action: "merge" | "discard" };

/** Easy/dev runs: agents that should have self-merged in-task but did not. */
function FailedAutoMergeCard({
  runId,
  runStatus,
  onMerged,
}: {
  runId: string;
  runStatus: string;
  onMerged?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const actionsBlocked = runStatus === "complaint_processing";
  const [items, setItems] = useState<PendingPrAgent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<FailedAutoMergeBusy | null>(null);
  const [diffAgent, setDiffAgent] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<PendingMergeDiff | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getFailedAutoMerges(runId);
      setItems(res.items ?? []);
    } catch {
      setItems([]);
    } finally {
      setLoaded(true);
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDiff = useCallback(
    async (agentId: string) => {
      setDiffAgent(agentId);
      setDiffLoading(true);
      setDiffError(null);
      setDiffData(null);
      try {
        const data = await api.getFailedAutoMergeDiff(runId, agentId);
        setDiffData(data);
      } catch (e) {
        setDiffError(e instanceof ApiError ? e.message : String(e));
      } finally {
        setDiffLoading(false);
      }
    },
    [runId],
  );

  const onMergeToBaseline = useCallback(
    async (item: PendingPrAgent) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t("runDetail.failedAutoMergeMergeConfirmBody", {
          agent: item.agentId,
          target: item.targetBranch,
        }),
        {
          title: t("runDetail.failedAutoMergeMergeConfirmTitle"),
          okText: t("runDetail.failedAutoMergeMergeConfirmOk"),
        },
      );
      if (!ok) return;
      setBusy({ agentId: item.agentId, action: "merge" });
      try {
        const res = await api.mergeFailedAutoMerge(runId, item.agentId);
        if (res.success) {
          void alert(
            t("runDetail.failedAutoMergeMergeSuccess", { target: item.targetBranch }),
          );
          await load();
          onMerged?.();
        } else {
          void alert(
            t("runDetail.failedAutoMergeMergeFailed", { reason: res.message }),
          );
        }
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.failedAutoMergeMergeFailed", { reason }));
      } finally {
        setBusy(null);
      }
    },
    [runId, confirm, alert, t, load, onMerged, actionsBlocked],
  );

  const onDiscard = useCallback(
    async (item: PendingPrAgent) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t("runDetail.failedAutoMergeDiscardConfirmBody", { agent: item.agentId }),
        {
          title: t("runDetail.failedAutoMergeDiscardConfirmTitle"),
          okText: t("runDetail.failedAutoMergeDiscardConfirmOk"),
          danger: true,
        },
      );
      if (!ok) return;
      setBusy({ agentId: item.agentId, action: "discard" });
      try {
        await api.discardFailedAutoMerge(runId, item.agentId);
        await load();
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.failedAutoMergeDiscardFailed", { reason }));
      } finally {
        setBusy(null);
      }
    },
    [runId, confirm, alert, t, load, actionsBlocked],
  );

  if (!loaded || items.length === 0) return null;

  return (
    <Card className="border-amber-200">
      <CardTitle>{t("runDetail.failedAutoMergeTitle")}</CardTitle>
      <div className="text-xs text-ink-500 mb-3">{t("runDetail.failedAutoMergeHint")}</div>
      <div className="space-y-2">
        {items.map((item) => {
          const rowBusy = busy?.agentId === item.agentId ? busy.action : null;
          return (
            <div
              key={item.agentId}
              className="flex items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50/40 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-ink-900">{item.agentId}</div>
                <div className="truncate text-xs text-ink-500 font-mono">
                  {item.branch} → {item.targetBranch}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() => void openDiff(item.agentId)}
                >
                  {t("runDetail.failedAutoMergeViewDiff")}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={rowBusy !== null}
                  onClick={() => void onMergeToBaseline(item)}
                >
                  {rowBusy === "merge"
                    ? t("runDetail.failedAutoMergeMerging")
                    : t("runDetail.failedAutoMergeMerge")}
                </button>
                <button
                  type="button"
                  className="btn-outline"
                  disabled={rowBusy !== null}
                  onClick={() => void onDiscard(item)}
                >
                  {rowBusy === "discard"
                    ? t("runDetail.failedAutoMergeDiscarding")
                    : t("runDetail.failedAutoMergeDiscard")}
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <Modal
        open={diffAgent !== null}
        onClose={() => setDiffAgent(null)}
        title={t("runDetail.failedAutoMergeDiffModalTitle", { agent: diffAgent ?? "" })}
        width="max-w-5xl"
      >
        <PendingMergeDiffBody
          loading={diffLoading}
          error={diffError}
          data={diffData}
          hideBaseAhead
          emptyText={t("runDetail.failedAutoMergeDiffEmpty")}
        />
      </Modal>
    </Card>
  );
}

/** Developer-mode PR module: agents whose worktree branch neither self-merged
 *  into the baseline nor went out as a PR yet. Backend gates visibility (dev
 *  mode at run time AND now, eligible status, worktree still on disk), so this
 *  card renders nothing whenever the list is empty or unavailable. Mutating
 *  actions are blocked during complaint_processing. */
function PendingPrCard({
  runId,
  runStatus,
  onMerged,
}: {
  runId: string;
  runStatus: string;
  onMerged?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const actionsBlocked = runStatus === "complaint_processing";
  const [items, setItems] = useState<PendingPrAgent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<PendingPrBusy | null>(null);
  const [diffAgent, setDiffAgent] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<PendingMergeDiff | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getPendingPrs(runId);
      setItems(res.items ?? []);
    } catch {
      // Module is best-effort by design: any failure simply hides it.
      setItems([]);
    } finally {
      setLoaded(true);
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDiff = useCallback(
    async (agentId: string) => {
      setDiffAgent(agentId);
      setDiffLoading(true);
      setDiffError(null);
      setDiffData(null);
      try {
        const data = await api.getPendingPrDiff(runId, agentId);
        setDiffData(data);
      } catch (e) {
        setDiffError(e instanceof ApiError ? e.message : String(e));
      } finally {
        setDiffLoading(false);
      }
    },
    [runId],
  );

  const onSubmitPr = useCallback(
    async (item: PendingPrAgent) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t("runDetail.pendingPrSubmitConfirmBody", {
          agent: item.agentId,
          target: item.targetBranch,
        }),
        {
          title: t("runDetail.pendingPrSubmitConfirmTitle"),
          okText: t("runDetail.pendingPrSubmitConfirmOk"),
        },
      );
      if (!ok) return;
      setBusy({ agentId: item.agentId, action: "submit" });
      try {
        const res = await api.submitPendingPr(runId, item.agentId);
        if (res.success) {
          void alert(
            t("runDetail.pendingPrSubmitSuccess", {
              url: res.prUrl || t("common.none"),
            }),
          );
          await load();
        } else {
          void alert(
            t("runDetail.pendingPrSubmitFailed", { reason: res.message }),
          );
        }
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.pendingPrSubmitFailed", { reason }));
      } finally {
        setBusy(null);
      }
    },
    [runId, confirm, alert, t, load, actionsBlocked],
  );

  const onMergeToBaseline = useCallback(
    async (item: PendingPrAgent) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t("runDetail.pendingPrMergeConfirmBody", {
          agent: item.agentId,
          target: item.targetBranch,
        }),
        {
          title: t("runDetail.pendingPrMergeConfirmTitle"),
          okText: t("runDetail.pendingPrMergeConfirmOk"),
        },
      );
      if (!ok) return;
      setBusy({ agentId: item.agentId, action: "merge" });
      try {
        const res = await api.mergePendingPr(runId, item.agentId);
        if (res.success) {
          void alert(t("runDetail.pendingPrMergeSuccess", { target: item.targetBranch }));
          await load();
          // The merged content now exists on the baseline — refresh the
          // Run-diff module so the new entry shows up immediately.
          onMerged?.();
        } else {
          void alert(t("runDetail.pendingPrMergeFailed", { reason: res.message }));
        }
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.pendingPrMergeFailed", { reason }));
      } finally {
        setBusy(null);
      }
    },
    [runId, confirm, alert, t, load, onMerged, actionsBlocked],
  );

  const onDiscard = useCallback(
    async (item: PendingPrAgent) => {
      if (actionsBlocked) {
        void alert(t("runDetail.postRunModuleComplaintBlocked"));
        return;
      }
      const ok = await confirm(
        t("runDetail.pendingPrDiscardConfirmBody", { agent: item.agentId }),
        {
          title: t("runDetail.pendingPrDiscardConfirmTitle"),
          okText: t("runDetail.pendingPrDiscardConfirmOk"),
          danger: true,
        },
      );
      if (!ok) return;
      setBusy({ agentId: item.agentId, action: "discard" });
      try {
        await api.discardPendingPr(runId, item.agentId);
        await load();
      } catch (e) {
        const reason = e instanceof ApiError ? e.message : String(e);
        void alert(t("runDetail.pendingPrDiscardFailed", { reason }));
      } finally {
        setBusy(null);
      }
    },
    [runId, confirm, alert, t, load, actionsBlocked],
  );

  if (!loaded || items.length === 0) return null;

  return (
    <Card className="border-ink-200">
      <CardTitle>{t("runDetail.pendingPrTitle")}</CardTitle>
      <div className="text-xs text-ink-500 mb-3">{t("runDetail.pendingPrHint")}</div>
      <div className="space-y-2">
        {items.map((item) => {
          const rowBusy = busy?.agentId === item.agentId ? busy.action : null;
          return (
          <div
            key={item.agentId}
            className="flex items-center justify-between gap-3 rounded-md border border-ink-200 bg-ink-50/40 px-3 py-2"
          >
            <div className="min-w-0">
              <div className="truncate font-medium text-ink-900">{item.agentId}</div>
              <div className="truncate text-xs text-ink-500 font-mono">
                {item.branch} → {item.targetBranch}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                className="btn-outline"
                onClick={() => void openDiff(item.agentId)}
              >
                {t("runDetail.pendingPrViewDiff")}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy !== null}
                onClick={() => void onSubmitPr(item)}
              >
                {rowBusy === "submit"
                  ? t("runDetail.pendingPrSubmitting")
                  : t("runDetail.pendingPrSubmit")}
              </button>
              <button
                type="button"
                className="btn-outline"
                disabled={busy !== null}
                onClick={() => void onMergeToBaseline(item)}
              >
                {rowBusy === "merge"
                  ? t("runDetail.pendingPrMerging")
                  : t("runDetail.pendingPrMerge")}
              </button>
              <button
                type="button"
                className="btn-outline text-red-600 dark:text-red-400"
                disabled={busy !== null}
                onClick={() => void onDiscard(item)}
              >
                {rowBusy === "discard"
                  ? t("runDetail.pendingPrDiscarding")
                  : t("runDetail.pendingPrDiscard")}
              </button>
            </div>
          </div>
          );
        })}
      </div>
      <Modal
        open={diffAgent !== null}
        onClose={() => setDiffAgent(null)}
        title={t("runDetail.pendingPrDiffModalTitle", { agent: diffAgent ?? "" })}
        width="max-w-5xl"
      >
        <PendingMergeDiffBody
          loading={diffLoading}
          error={diffError}
          data={diffData}
          hideBaseAhead
          emptyText={t("runDetail.pendingPrDiffEmpty")}
        />
      </Modal>
    </Card>
  );
}


/** Lazy per-agent diff body for the Run-diff modal. */
function RunAgentDiffBody({ runId, agentId }: { runId: string; agentId: string }) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<RunAgentDiff | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    api
      .getRunAgentDiff(runId, agentId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof ApiError ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId, agentId]);

  if (loading) return <Loading />;
  if (error) return <ErrorBox>{error}</ErrorBox>;
  if (!data) return null;
  const hasPatch = data.patch.trim().length > 0;
  return (
    <div className="space-y-3">
      <div className="text-xs text-ink-500 font-mono break-all">
        {data.branch}
        {data.repoRoot ? ` → ${data.repoRoot}` : ""}
      </div>
      {!hasPatch ? (
        <div className="text-sm text-ink-500">{t("runDetail.runDiffPatchEmpty")}</div>
      ) : (
        <>
          {data.patchTruncated && (
            <div className="text-xs text-amber-600 mb-1">
              {t("runDetail.runDiffTruncated")}
            </div>
          )}
          <DiffView patch={data.patch} />
        </>
      )}
    </div>
  );
}


/** Semantic pill class for an event type so failures / completions are
 *  scannable in the live stream without reading every row. */
function eventTypePillClass(type: string): string {
  if (/(failed|failure|error|conflict|timeout|timed_out|aborted)/.test(type)) {
    return "pill-danger";
  }
  if (/(completed|succeeded|merged|approved)/.test(type)) {
    return "pill-success";
  }
  if (/(dispatched|started|spawn)/.test(type)) {
    return "pill-info";
  }
  if (/(checkpoint|waiting|pending)/.test(type)) {
    return "pill-warning";
  }
  return "pill-default";
}

// ── External execution node cards ───────────────────────────────────

type ExternalTaskItem = {
  taskId: string;
  agentId: string;
  channel: string;
  assignee: string;
  subject: string;
  message: string;
  messageZh: string;
  messageEn: string;
  nonce: string;
  /** Shareable reply-form link for THIS dispatch (empty when the resolved
   *  reply base is loopback — nothing useful to copy/forward). */
  replyUrl: string;
  /** Per-task output-summary requirement (from the Flow editor field). */
  outputRequirement: string;
  description: string;
  flowDescription: string;
  runtimeInputs: Record<string, unknown> | null;
  upstreamOutputs: Array<{
    taskId?: string;
    subject?: string;
    fromAgent?: string;
    summary?: string;
  }> | null;
  /** Latest ``external_task_poll_status`` of THIS dispatch (webhook /
   *  remote only). An external wait never times out, so this is what tells
   *  the user whether the executor is legitimately waiting or unreachable. */
  remoteStatus: string;
  pollIssue: "" | "unpollable" | "unreachable";
  pollError: string;
  pollErrorSince: string;
};

/** Outstanding external-node dispatches: latest dispatch per task, minus
 *  completed / failed dispatches. Failed dispatches are keyed by
 *  ``taskId:nonce`` and NEVER re-shown; a re-dispatch mints a fresh nonce so
 *  the new card cannot collide with a suppressed failure. */
function collectExternalTasks(events: RunWsEvent[]): ExternalTaskItem[] {
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const latest = new Map<string, ExternalTaskItem>();
  const completedNonces = new Set<string>();
  /** Tasks whose ``task_completed`` landed after their latest dispatch. A
   *  checkpoint rerun re-dispatches an already-completed task, so an earlier
   *  completion must not hide the new round's card. */
  const completedTasks = new Set<string>();
  /** Dispatch keys permanently hidden from the external todo card. */
  const suppressedDispatchKeys = new Set<string>();
  /** Fallback when ``task_failed`` has no nonce — cleared on re-dispatch. */
  const suppressedTaskIds = new Set<string>();
  /** Latest poll status per ``taskId:nonce``. */
  const pollStatus = new Map<
    string,
    Pick<ExternalTaskItem, "remoteStatus" | "pollIssue" | "pollError" | "pollErrorSince">
  >();
  for (const e of ordered) {
    const tid = typeof e.taskId === "string" ? e.taskId : "";
    if (!tid) continue;
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === "external_task_dispatched") {
      suppressedTaskIds.delete(tid);
      completedTasks.delete(tid);
      const runtimeRaw = payload.runtimeInputs ?? payload.runtime_inputs;
      const upstreamRaw = payload.upstreamOutputs ?? payload.upstream_outputs;
      latest.set(tid, {
        taskId: tid,
        agentId: e.agentId ?? "",
        channel: String(payload.channel ?? ""),
        assignee: String(payload.assignee ?? ""),
        subject: String(payload.subject ?? ""),
        message: String(payload.message ?? ""),
        messageZh: String(payload.messageZh ?? payload.message_zh ?? ""),
        messageEn: String(payload.messageEn ?? payload.message_en ?? ""),
        nonce: String(payload.nonce ?? ""),
        replyUrl: String(payload.replyUrl ?? payload.reply_url ?? ""),
        outputRequirement: String(
          payload.outputRequirement ?? payload.output_requirement ?? "",
        ).trim(),
        description: String(payload.description ?? "").trim(),
        flowDescription: String(
          payload.flowDescription ?? payload.flow_description ?? "",
        ).trim(),
        runtimeInputs:
          runtimeRaw && typeof runtimeRaw === "object" && !Array.isArray(runtimeRaw)
            ? (runtimeRaw as Record<string, unknown>)
            : null,
        upstreamOutputs: Array.isArray(upstreamRaw)
          ? (upstreamRaw as ExternalTaskItem["upstreamOutputs"])
          : null,
        remoteStatus: "",
        pollIssue: "",
        pollError: "",
        pollErrorSince: "",
      });
    } else if (e.type === "external_task_poll_status") {
      const issue = String(payload.pollIssue ?? "");
      pollStatus.set(`${tid}:${String(payload.nonce ?? "")}`, {
        remoteStatus: String(payload.remoteStatus ?? ""),
        pollIssue:
          issue === "unpollable" || issue === "unreachable" ? issue : "",
        pollError: String(payload.pollError ?? ""),
        pollErrorSince: String(payload.pollErrorSince ?? ""),
      });
    } else if (e.type === "external_task_completed") {
      const nonce = String(payload.nonce ?? "");
      if (payload.ok !== false) {
        completedNonces.add(`${tid}:${nonce}`);
      } else if (nonce) {
        // Failure receipt — hide this dispatch immediately (no failure copy on
        // the card; the pause banner owns recovery UX once the tick surfaces).
        suppressedDispatchKeys.add(`${tid}:${nonce}`);
      }
    } else if (
      e.type === "task_failed" || e.type === "task_failure_detected"
    ) {
      const n = String(payload.nonce ?? "");
      if (n) {
        suppressedDispatchKeys.add(`${tid}:${n}`);
      } else {
        suppressedTaskIds.add(tid);
      }
    } else if (e.type === "task_completed") {
      completedTasks.add(tid);
    }
  }
  return [...latest.values()]
    .filter(
      (it) =>
        !completedTasks.has(it.taskId)
        && !completedNonces.has(`${it.taskId}:${it.nonce}`)
        && !suppressedDispatchKeys.has(`${it.taskId}:${it.nonce}`)
        && !suppressedTaskIds.has(it.taskId),
    )
    .map((it) => ({ ...it, ...pollStatus.get(`${it.taskId}:${it.nonce}`) }));
}

type ExternalAttachmentEntry = {
  taskId: string;
  nonce: string;
  name: string;
  size: number;
};

/** Receipt attachments from every ``external_task_completed`` event. The
 *  download endpoint is nonce-scoped, so entries stay valid even after a task
 *  was re-dispatched or the run finished. */
function collectExternalAttachments(
  events: RunWsEvent[],
): ExternalAttachmentEntry[] {
  const out: ExternalAttachmentEntry[] = [];
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.type !== "external_task_completed") continue;
    const tid = typeof e.taskId === "string" ? e.taskId : "";
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    const nonce = String(payload.nonce ?? "");
    const list = payload.attachments;
    if (!tid || !nonce || !Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const name = String(item.name ?? "").trim();
      if (!name) continue;
      out.push({
        taskId: tid,
        nonce,
        name,
        size: Number(item.size ?? 0) || 0,
      });
    }
  }
  return out;
}

function formatAttachmentSize(size: number): string {
  if (size <= 0) return "";
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

function ExternalAttachmentsCard({
  runId,
  events,
}: {
  runId: string;
  events: RunWsEvent[];
}) {
  const { t } = useTranslation();
  const items = useMemo(() => collectExternalAttachments(events), [events]);
  if (items.length === 0) return null;
  return (
    <Card>
      <CardTitle hint={t("runDetail.external.attachmentsCardHint")}>
        {t("runDetail.external.attachmentsCardTitle")} ({items.length})
      </CardTitle>
      <ul className="space-y-1 text-sm">
        {items.map((it) => (
          <li
            key={`${it.taskId}:${it.nonce}:${it.name}`}
            className="flex items-center gap-2"
          >
            <span className="font-mono text-xs text-ink-500">{it.taskId}</span>
            <a
              className="text-brand-700 underline underline-offset-2 hover:text-brand-800"
              href={`/api/runs/${encodeURIComponent(runId)}/external-tasks/${encodeURIComponent(it.taskId)}/attachments/${encodeURIComponent(it.nonce)}/${encodeURIComponent(it.name)}`}
              download={it.name}
            >
              {it.name}
            </a>
            {it.size > 0 && (
              <span className="text-xs text-ink-400">
                {formatAttachmentSize(it.size)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

type DerivedFlowEntry = {
  key: string;
  taskId: string;
  flowName: string;
  ok: boolean;
  remoteRunId: string;
  baseUrl: string;
  error: string;
};

/** Remote Flows started by completed nodes (``derived_flow_started|failed``). */
function collectDerivedFlows(events: RunWsEvent[]): DerivedFlowEntry[] {
  const out: DerivedFlowEntry[] = [];
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.type !== "derived_flow_started" && e.type !== "derived_flow_failed") continue;
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    const taskId = typeof e.taskId === "string" ? e.taskId : "";
    out.push({
      key: `${taskId}:${String(payload.derivedId ?? "")}:${e.id}`,
      taskId,
      flowName: String(payload.flowName || payload.flowId || ""),
      ok: e.type === "derived_flow_started",
      remoteRunId: String(payload.remoteRunId ?? ""),
      baseUrl: String(payload.baseUrl ?? ""),
      error: String(payload.error ?? ""),
    });
  }
  return out;
}

/** 选择器 of this run: the branch each one took, or the choice a person must make. */
function SelectorsCard({ run, onChosen }: { run: RunDetailT; onChosen: (r: RunSummary) => void }) {
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const states = new Map((run.selectors ?? []).map((s) => [s.selectorId, s]));
  const live = !TERMINAL.has(run.status) && run.status !== "paused";
  async function choose(selectorId: string, branchId: string, branchName: string, selectorName: string) {
    if (!(await confirm(t("runDetail.selectors.chooseConfirm", { branch: branchName, name: selectorName })))) return;
    setBusy(selectorId);
    try {
      onChosen(await api.chooseSelectorBranch(run.id, selectorId, branchId));
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setBusy(null);
    }
  }
  return (
    <Card>
      <CardTitle hint={t("runDetail.selectors.cardHint")}>{t("runDetail.selectors.cardTitle")}</CardTitle>
      <div className="space-y-2">
        {(run.specSnapshot.selectors ?? []).map((sel) => {
          const state = states.get(sel.id);
          const chosen = state?.branchId ? sel.branches.find((b) => b.id === state.branchId) : undefined;
          return (
            <div key={sel.id} className="rounded-md border border-ink-200 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-ink-900">⑂ {sel.name || sel.id}</span>
                <span className="pill-default">
                  {sel.mode === "human" ? t("runDetail.selectors.modeHuman") : t("runDetail.selectors.modeAi")}
                </span>
                {chosen ? (
                  <span className="text-ink-700">
                    {t("runDetail.selectors.chosen", { branch: chosen.name || chosen.id })}
                    <span className="ml-1 text-xs text-ink-500">
                      （{state?.source === "user" ? t("runDetail.selectors.byUser") : t("runDetail.selectors.byLeader")}）
                    </span>
                  </span>
                ) : state?.waiting ? (
                  <span className="text-amber-700">
                    {state.waiting === "ai_failed" ? t("runDetail.selectors.leaderFailed") : t("runDetail.selectors.awaitingChoice")}
                  </span>
                ) : (
                  <span className="text-ink-500">{t("runDetail.selectors.pending")}</span>
                )}
              </div>
              {chosen && state?.reason ? <div className="mt-1 text-xs text-ink-500">{state.reason}</div> : null}
              {!chosen && state?.waiting && live && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {sel.branches.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      className="btn-outline text-xs"
                      disabled={busy === sel.id}
                      title={b.condition || undefined}
                      onClick={() => void choose(sel.id, b.id, b.name || b.id, sel.name || sel.id)}
                    >
                      {t("runDetail.selectors.chooseBranch", { branch: b.name || b.id })}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/** Pause banner: the branch for each selector that waits for a person, sent before 继续执行. */
function SelectorPausePicker({
  run,
  picks,
  disabled,
  onPick,
}: {
  run: RunDetailT;
  picks: Record<string, string>;
  disabled: boolean;
  onPick: (selectorId: string, branchId: string) => void;
}) {
  const { t } = useTranslation();
  const waiting = (run.selectors ?? []).filter((s) => !s.branchId && s.waiting);
  return (
    <div className="mt-3 space-y-3">
      {waiting.map((state) => {
        const sel = (run.specSnapshot.selectors ?? []).find((s) => s.id === state.selectorId);
        if (!sel) return null;
        return (
          <div key={sel.id} className="space-y-1.5">
            <div className="label">{t("runDetail.selectors.pickLabel", { name: sel.name || sel.id })}</div>
            <p className="text-xs text-ink-500">
              {state.waiting === "ai_failed" ? t("runDetail.selectors.pickHintLeaderFailed") : t("runDetail.selectors.pickHintHuman")}
            </p>
            {state.detail ? <p className="font-mono text-xs text-ink-500 break-all">{state.detail}</p> : null}
            <div className="flex flex-wrap gap-3">
              {sel.branches.map((b) => (
                <label key={b.id} className="inline-flex items-center gap-1.5 text-sm" title={b.condition || undefined}>
                  <input
                    type="radio"
                    name={`selector-${sel.id}`}
                    checked={picks[sel.id] === b.id}
                    disabled={disabled}
                    onChange={() => onPick(sel.id, b.id)}
                  />
                  {b.name || b.id}
                  {b.condition ? <span className="text-xs text-ink-500">（{b.condition}）</span> : null}
                </label>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function DerivedFlowsCard({ events }: { events: RunWsEvent[] }) {
  const { t } = useTranslation();
  const items = useMemo(() => collectDerivedFlows(events), [events]);
  if (items.length === 0) return null;
  return (
    <Card>
      <CardTitle hint={t("runDetail.derivedFlows.cardHint")}>
        {t("runDetail.derivedFlows.cardTitle")} ({items.length})
      </CardTitle>
      <ul className="space-y-1.5 text-sm">
        {items.map((it) => (
          <li key={it.key} className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-ink-500">{it.taskId}</span>
            <span className="font-medium text-ink-900">{it.flowName}</span>
            {it.ok ? (
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                {t("runDetail.derivedFlows.started")}
              </span>
            ) : (
              <span className="rounded-full bg-rose-50 px-2 py-0.5 text-xs text-rose-700">
                {t("runDetail.derivedFlows.failed")}
              </span>
            )}
            {it.ok && it.remoteRunId && (
              <span className="text-xs text-ink-500">
                {t("runDetail.derivedFlows.remoteRun", {
                  runId: it.remoteRunId,
                  baseUrl: it.baseUrl,
                })}
              </span>
            )}
            {!it.ok && it.error && (
              <span className="break-all text-xs text-rose-700">{it.error}</span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Mirrors the backend's external_attachments limits (per receipt). */
const EXTERNAL_ATTACHMENT_MAX_COUNT = 10;
const EXTERNAL_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

/** Receipt-attachment picker for a human external task: drag-and-drop or
 *  browse, selections accumulate, each file can be dropped individually —
 *  the same interaction as the agent-chat composer. */
function ExternalAttachmentPicker({
  files,
  disabled,
  onChange,
}: {
  files: File[];
  disabled: boolean;
  onChange: (next: File[]) => void;
}) {
  const { t } = useTranslation();
  const { alert } = useDialog();
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  function addFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    const next = [...files];
    let error: string | null = null;
    for (const file of incoming) {
      const duplicate = next.some(
        (existing) =>
          existing.name === file.name
          && existing.size === file.size
          && existing.lastModified === file.lastModified,
      );
      if (duplicate) continue;
      if (file.size <= 0) {
        // A dropped directory also arrives as a zero-byte File.
        error ??= t("runDetail.external.attachmentEmpty", { name: file.name });
        continue;
      }
      if (file.size > EXTERNAL_ATTACHMENT_MAX_BYTES) {
        error ??= t("runDetail.external.attachmentTooLarge", { name: file.name });
        continue;
      }
      if (next.length >= EXTERNAL_ATTACHMENT_MAX_COUNT) {
        error ??= t("runDetail.external.attachmentsTooMany");
        break;
      }
      next.push(file);
    }
    onChange(next);
    if (error) void alert(error);
  }

  return (
    <div>
      <div className="label text-xs font-normal text-ink-600">
        {t("runDetail.external.attachmentsLabel")}
      </div>
      <div
        className={`mt-1 space-y-2 rounded-lg border border-dashed px-3 py-2 transition ${
          dragging
            ? "border-brand-400 bg-brand-50/40"
            : "border-ink-200 bg-ink-50/40"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (disabled) return;
          addFiles(Array.from(e.dataTransfer.files ?? []));
        }}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-500">
          <button
            type="button"
            className="btn-outline !px-2 !py-1 text-xs"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            {t("runDetail.external.attachmentsAdd")}
          </button>
          <span>{t("runDetail.external.attachmentsDropHint")}</span>
        </div>
        {files.length > 0 && (
          <div className="space-y-1">
            {files.map((file, idx) => (
              <div
                key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
                className="flex items-center justify-between rounded-md border border-ink-200 bg-surface px-2 py-1 text-xs text-ink-600"
              >
                <span className="truncate" title={file.name}>
                  {file.name} · {formatAttachmentSize(file.size)}
                </span>
                <button
                  type="button"
                  className="ml-2 shrink-0 text-ink-400 hover:text-ink-700"
                  disabled={disabled}
                  title={t("runDetail.external.attachmentRemove")}
                  onClick={() => onChange(files.filter((_, i) => i !== idx))}
                >
                  {t("runDetail.external.attachmentRemove")}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ExternalTasksCard({
  runId,
  teamName,
  events,
}: {
  runId: string;
  teamName: string;
  events: RunWsEvent[];
}) {
  const { t, i18n } = useTranslation();
  const { alert, confirm } = useDialog();
  const uiLang = i18n.language?.startsWith("zh") ? "zh" : "en";
  const items = useMemo(() => collectExternalTasks(events), [events]);
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  /** Selected receipt attachments per task id (human channel). */
  const [attachFiles, setAttachFiles] = useState<Record<string, File[]>>({});
  /** Task id whose reply link was just copied (transient label swap). */
  const [copiedReplyTask, setCopiedReplyTask] = useState<string | null>(null);
  /** Task id currently completing or redistributing — locks sibling buttons. */
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [redispatching, setRedispatching] = useState<string | null>(null);
  /** Optimistic dismiss so the card vanishes before the WS completion event. */
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => new Set());
  /** Controlled open state — native <details> resets on parent remount/WS ticks.
   *  Keyed by task id ONLY: a re-dispatch mints a new nonce (a refused webhook
   *  gets several), and a nonce-keyed entry would silently collapse the sheet
   *  the user just opened. */
  const [openSheets, setOpenSheets] = useState<Set<string>>(() => new Set());
  const [failModal, setFailModal] = useState<{
    taskId: string;
    nonce: string;
  } | null>(null);
  const [failReason, setFailReason] = useState("");

  const visibleItems = useMemo(
    () =>
      items.filter(
        (it) => !dismissedKeys.has(`${it.taskId}:${it.nonce}`),
      ),
    [items, dismissedKeys],
  );

  if (visibleItems.length === 0) return null;

  async function submit(
    taskId: string,
    nonce: string,
    status: "success" | "failed",
    summary: string,
    files: File[] = [],
  ) {
    const key = `${taskId}:${nonce}`;
    setSubmitting(taskId);
    try {
      if (files.length > 0) {
        await api.completeExternalTaskForm(runId, taskId, status, summary, files);
      } else {
        await api.completeExternalTask(runId, taskId, status, summary);
      }
      // Drop the card immediately; WS will confirm with external_task_completed.
      setDismissedKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      setAttachFiles((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      setFailModal(null);
      setFailReason("");
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setSubmitting(null);
    }
  }

  function copyReplyLink(taskId: string, url: string) {
    void (async () => {
      try {
        await navigator.clipboard.writeText(url);
        setCopiedReplyTask(taskId);
        window.setTimeout(
          () => setCopiedReplyTask((cur) => (cur === taskId ? null : cur)),
          2000,
        );
      } catch {
        // Clipboard denied (rare) — show the URL for manual copy.
        void alert(url);
      }
    })();
  }

  async function redispatch(taskId: string) {
    const ok = await confirm(t("runDetail.external.redispatchConfirm"), {
      okText: t("runDetail.external.redispatchConfirmOk"),
      cancelText: t("common.cancel"),
    });
    if (!ok) return;
    setRedispatching(taskId);
    try {
      await api.redispatchExternalTask(runId, taskId);
      // New dispatch event replaces the card (new nonce); dismiss this key so
      // the stale card does not linger until the WS event arrives.
      setDismissedKeys((prev) => {
        const next = new Set(prev);
        const current = items.find((it) => it.taskId === taskId);
        if (current) next.add(`${current.taskId}:${current.nonce}`);
        return next;
      });
    } catch (e) {
      void alert(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
    } finally {
      setRedispatching(null);
    }
  }

  const channelLabel = (channel: string) =>
    channel === "human"
      ? t("runDetail.external.channelHuman")
      : channel === "webhook"
      ? t("runDetail.external.channelWebhook")
      : channel === "remote_csflow"
      ? t("runDetail.external.channelRemoteCsflow")
      : channel;

  return (
    <Card className="border-violet-200">
      <CardTitle hint={t("runDetail.external.hint")}>
        {t("runDetail.external.title")} ({visibleItems.length})
      </CardTitle>
      <div className="space-y-3">
        {visibleItems.map((item) => {
          const sheetKey = `${item.taskId}:${item.nonce}`;
          const sheetOpen = openSheets.has(item.taskId);
          const isHuman = item.channel === "human";
          const canRedispatch =
            item.channel === "webhook" || item.channel === "remote_csflow";
          const actionsBusy =
            submitting === item.taskId || redispatching === item.taskId;
          return (
            <div
              key={`external-${sheetKey}`}
              className="rounded-md border border-violet-200 bg-violet-50/30 px-4 py-3"
            >
              {/* Headline names the dispatch type (e.g. 外部任务 - 人工) so the
                  user immediately sees WHO this task went to. */}
              <div className="flex items-center justify-between gap-3">
                <div className="text-sm font-semibold text-ink-900">
                  {t("runDetail.external.itemTitle", {
                    channel: channelLabel(item.channel),
                  })}
                </div>
                <div className="flex items-center gap-2">
                  {item.assignee && (
                    <span className="pill-info">
                      {t("runDetail.external.assignee")}: {item.assignee}
                    </span>
                  )}
                  {/* Present only when the dispatch minted a SHAREABLE link
                      (node/global public base configured — loopback mints none). */}
                  {isHuman && item.replyUrl && (
                    <button
                      type="button"
                      className="btn-outline !px-2 !py-0.5 text-xs"
                      onClick={() => copyReplyLink(item.taskId, item.replyUrl)}
                    >
                      {copiedReplyTask === item.taskId
                        ? t("runDetail.external.replyLinkCopied")
                        : t("runDetail.external.copyReplyLink")}
                    </button>
                  )}
                </div>
              </div>
              <div className="mt-1 text-sm font-medium text-ink-900">
                <span className="font-mono">{item.taskId}</span>
                {item.subject ? ` · ${item.subject}` : ""}
              </div>
              <div className="mt-1 text-xs text-ink-500">
                {t("runDetail.external.nodeLabel")}:{" "}
                <span className="font-mono">{item.agentId}</span>
              </div>
              {(() => {
                const sheetText = pickExternalTaskSheet(
                  {
                    message: item.message,
                    messageZh: item.messageZh,
                    messageEn: item.messageEn,
                    channel: item.channel,
                    subject: item.subject,
                    description: item.description,
                    outputRequirement: item.outputRequirement,
                    flowDescription: item.flowDescription,
                    runtimeInputs: item.runtimeInputs,
                    upstreamOutputs: item.upstreamOutputs,
                    taskId: item.taskId,
                    runId,
                    teamName,
                  },
                  uiLang,
                );
                if (!sheetText) return null;
                return (
                  <div className="mt-2">
                    <button
                      type="button"
                      className="cursor-pointer text-sm font-semibold text-brand-700 underline underline-offset-2 hover:text-brand-800"
                      aria-expanded={sheetOpen}
                      onClick={() =>
                        setOpenSheets((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.taskId)) next.delete(item.taskId);
                          else next.add(item.taskId);
                          return next;
                        })
                      }
                    >
                      {t("runDetail.external.showTaskSheet")}
                    </button>
                    {sheetOpen && (
                      <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-ink-100 bg-ink-50/60 px-3 py-2 text-xs text-ink-700">
                        {sheetText}
                      </pre>
                    )}
                  </div>
                );
              })()}
              {!isHuman && (
                <div className="mt-2 text-xs text-ink-600">
                  {item.channel === "webhook"
                    ? t("runDetail.external.waitingWebhook")
                    : t("runDetail.external.waitingRemote")}
                  {" "}
                  {t("runDetail.external.noTimeoutHint")}
                </div>
              )}
              {!isHuman && item.remoteStatus && (
                <div className="mt-2 flex items-center gap-2 text-xs text-ink-600">
                  <span>{t("runDetail.external.remoteStatus")}</span>
                  <StatusPill status={item.remoteStatus} />
                </div>
              )}
              {!isHuman && item.pollIssue && (
                <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  <div>
                    {item.pollIssue === "unpollable"
                      ? t("runDetail.external.pollUnpollable")
                      : t("runDetail.external.pollUnreachable", {
                          since: item.pollErrorSince
                            ? new Date(item.pollErrorSince).toLocaleString()
                            : "-",
                        })}
                  </div>
                  {item.pollError && (
                    <div className="mt-1 break-all font-mono text-[11px] text-amber-700">
                      {t("runDetail.external.pollLastError", { error: item.pollError })}
                    </div>
                  )}
                </div>
              )}
              {isHuman ? (
                <div className="mt-3 space-y-2">
                  <textarea
                    className="textarea h-20"
                    placeholder={
                      item.outputRequirement
                      || t("runDetail.external.summaryPlaceholder")
                    }
                    value={summaries[item.taskId] ?? ""}
                    onChange={(e) =>
                      setSummaries((prev) => ({
                        ...prev,
                        [item.taskId]: e.target.value,
                      }))
                    }
                  />
                  <ExternalAttachmentPicker
                    files={attachFiles[item.taskId] ?? []}
                    disabled={actionsBusy}
                    onChange={(next) =>
                      setAttachFiles((prev) => ({
                        ...prev,
                        [item.taskId]: next,
                      }))
                    }
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      className="btn-outline"
                      disabled={actionsBusy}
                      onClick={() => {
                        setFailModal({ taskId: item.taskId, nonce: item.nonce });
                        setFailReason("");
                      }}
                    >
                      {t("runDetail.external.submitFailed")}
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={actionsBusy}
                      onClick={() =>
                        void submit(
                          item.taskId,
                          item.nonce,
                          "success",
                          summaries[item.taskId] ?? "",
                          attachFiles[item.taskId] ?? [],
                        )
                      }
                    >
                      {submitting === item.taskId
                        ? t("runDetail.external.submitting")
                        : t("runDetail.external.submitSuccess")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={actionsBusy}
                    onClick={() => {
                      setFailModal({ taskId: item.taskId, nonce: item.nonce });
                      setFailReason("");
                    }}
                  >
                    {t("runDetail.external.submitFailed")}
                  </button>
                  {/* Re-dispatch is for a genuinely-WAITING task (e.g. a missed
                      receipt) — NOT for a failed dispatch (suppressed by nonce). */}
                  {canRedispatch && (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={actionsBusy}
                      onClick={() => void redispatch(item.taskId)}
                    >
                      {redispatching === item.taskId
                        ? t("runDetail.external.redispatching")
                        : t("runDetail.external.redispatch")}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Modal
        open={!!failModal}
        onClose={() => {
          if (submitting || redispatching) return;
          setFailModal(null);
          setFailReason("");
        }}
        title={t("runDetail.external.failReasonTitle")}
        width="max-w-md"
      >
        <div className="space-y-3">
          <textarea
            className="textarea h-28"
            placeholder={t("runDetail.external.failReasonPlaceholder")}
            value={failReason}
            onChange={(e) => setFailReason(e.target.value)}
            autoFocus
            disabled={!!submitting || !!redispatching}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn-outline"
              disabled={!!submitting || !!redispatching}
              onClick={() => {
                setFailModal(null);
                setFailReason("");
              }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn-danger"
              disabled={!!submitting || !!redispatching}
              onClick={() => {
                if (!failModal) return;
                const reason = failReason.trim();
                if (!reason) {
                  void alert(t("runDetail.external.failReasonEmpty"));
                  return;
                }
                void submit(
                  failModal.taskId,
                  failModal.nonce,
                  "failed",
                  reason,
                );
              }}
            >
              {submitting
                ? t("runDetail.external.submitting")
                : t("runDetail.external.failReasonSubmit")}
            </button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}

function EventTable({ events }: { events: RunWsEvent[] }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  // Newest at the top for at-a-glance debugging. Hooks must run on every
  // render — useMemo MUST come before any conditional return.
  const ordered = useMemo(() => [...events].sort((a, b) => b.id - a.id), [events]);
  const totalPages = Math.max(1, Math.ceil(ordered.length / EVENT_PAGE_SIZE));
  const pageStart = (page - 1) * EVENT_PAGE_SIZE;
  const pageItems = ordered.slice(pageStart, pageStart + EVENT_PAGE_SIZE);

  useEffect(() => {
    setPage((prev) => Math.min(Math.max(prev, 1), totalPages));
  }, [totalPages]);

  if (events.length === 0) {
    return (
      <div className="text-sm text-ink-500 py-3">
        {t("common.none")}
      </div>
    );
  }
  return (
    <div className="max-h-[480px] overflow-auto">
      <table className="w-full text-xs">
        <thead className="bg-ink-50 text-ink-500 sticky top-0">
          <tr>
            <th className="text-left px-3 py-2 font-medium w-12">#</th>
            <th className="text-left px-3 py-2 font-medium w-44">{t("runDetail.eventTimestampColumn")}</th>
            <th className="text-left px-3 py-2 font-medium w-48">{t("runDetail.eventTypeColumn")}</th>
            <th className="text-left px-3 py-2 font-medium w-32">{t("runDetail.eventAgentColumn")}</th>
          </tr>
        </thead>
        <tbody>
          {pageItems.map((e) => (
            <tr key={e.id} className="border-t border-ink-100">
              <td className="px-3 py-1.5 text-ink-400 font-mono">{e.id}</td>
              <td className="px-3 py-1.5 text-ink-500 font-mono">
                {new Date(e.ts).toLocaleTimeString()}
              </td>
              <td className="px-3 py-1.5">
                <span className={eventTypePillClass(e.type)}>{e.type}</span>
              </td>
              <td className="px-3 py-1.5 text-ink-700 font-mono">{e.agentId ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {ordered.length > EVENT_PAGE_SIZE && (
        <div className="flex items-center justify-end gap-2 border-t border-ink-100 px-3 py-2 text-xs text-ink-600">
          <button
            type="button"
            className="btn-outline"
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1}
          >
            {t("common.prevPage")}
          </button>
          <span className="tabular-nums">
            {t("common.pageInfo", { page, total: totalPages })}
          </span>
          <button
            type="button"
            className="btn-outline"
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page >= totalPages}
          >
            {t("common.nextPage")}
          </button>
        </div>
      )}
    </div>
  );
}

function parseEventTsMs(ts: string): number | null {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function computeTaskDurationMinutes(
  dispatchMs: number | undefined,
  completedMs: number | undefined,
): number | null {
  if (dispatchMs == null || completedMs == null || completedMs < dispatchMs) return null;
  return (completedMs - dispatchMs) / 60_000;
}

function formatBoardDurationMinutes(minutes: number): string {
  if (minutes < 1) {
    return String(Math.max(0.1, Math.round(minutes * 10) / 10));
  }
  const rounded = Math.round(minutes * 10) / 10;
  return Number.isInteger(rounded) ? String(Math.round(rounded)) : String(rounded);
}

function buildTaskBoard(
  run: RunDetailT,
  events: RunWsEvent[],
  activeCheckpoint: ActiveCheckpoint | null,
): TaskBoardModel {
  // A selector's branches start from its entry: drawn the way the run executes it.
  const tasks = withEntryDependencies(
    Array.isArray(run.specSnapshot?.tasks) ? run.specSnapshot.tasks : [],
    Array.isArray(run.specSnapshot?.selectors) ? run.specSnapshot.selectors : [],
  );
  if (tasks.length === 0) {
    return {
      visibleNodes: [],
      listNodes: [],
      edges: [],
      nodeById: new Map(),
      width: 720,
      height: 320,
      baseRadius: 8,
      colCount: 0,
      fitWidth: 720,
    };
  }

  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const agents = Array.isArray(run.specSnapshot?.agents) ? run.specSnapshot.agents : [];
  const externalAgentIds = new Set(
    agents.filter((a) => String(a.kind ?? "") === "external").map((a) => a.id),
  );
  const states = new Map<string, TaskRuntimeState>();
  const checkpointStates = collectCheckpointBoardStates(events, activeCheckpoint);
  const dispatchOrder = new Map<string, number>();
  const dispatchTimestamps = new Map<string, number>();
  const completedTimestamps = new Map<string, number>();
  let orderCounter = 0;
  for (const t of tasks) states.set(t.id, "pending");

  const orderedEvents = [...events].sort((a, b) => a.id - b.id);
  for (const e of orderedEvents) {
    const tid = typeof e.taskId === "string" ? e.taskId : "";
    if (tid && tasksById.has(tid)) {
      if (e.type === "task_dispatched") {
        const tsMs = parseEventTsMs(e.ts);
        if (tsMs != null) dispatchTimestamps.set(tid, tsMs);
        if (states.get(tid) !== "completed") states.set(tid, "dispatched");
        if (!dispatchOrder.has(tid)) {
          orderCounter += 1;
          dispatchOrder.set(tid, orderCounter);
        }
      } else if (e.type === "task_completed") {
        const tsMs = parseEventTsMs(e.ts);
        if (tsMs != null) completedTimestamps.set(tid, tsMs);
        states.set(tid, "completed");
        if (!dispatchOrder.has(tid)) {
          orderCounter += 1;
          dispatchOrder.set(tid, orderCounter);
        }
      }
    }
    if (e.type !== "run_terminal_execution_log") continue;
    const rows = Array.isArray((e.payload as Record<string, unknown>)?.tasks)
      ? ((e.payload as Record<string, unknown>).tasks as Array<Record<string, unknown>>)
      : [];
    for (const row of rows) {
      const rowId = String(row.task_id ?? row.taskId ?? "");
      if (!rowId || !tasksById.has(rowId)) continue;
      const rowState = String(row.state ?? "").toLowerCase();
      if (rowState === "completed") {
        states.set(rowId, "completed");
      } else if (rowState === "dispatched" || rowState === "running" || rowState === "in_progress") {
        if (states.get(rowId) !== "completed") states.set(rowId, "dispatched");
      }
      if (rowState !== "pending" && !dispatchOrder.has(rowId)) {
        orderCounter += 1;
        dispatchOrder.set(rowId, orderCounter);
      }
    }
  }

  const levelMemo = new Map<string, number>();
  const levelOf = (id: string, stack: Set<string> = new Set()): number => {
    const hit = levelMemo.get(id);
    if (hit != null) return hit;
    if (stack.has(id)) return 0;
    stack.add(id);
    const task = tasksById.get(id);
    if (!task) return 0;
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn.filter((d) => tasksById.has(d)) : [];
    const level = deps.length > 0
      ? Math.max(...deps.map((d) => levelOf(d, new Set(stack)))) + 1
      : 0;
    levelMemo.set(id, level);
    return level;
  };

  const visibleNodesRaw = tasks
    .map((task) => ({
      task,
      state: states.get(task.id) ?? "pending",
      level: levelOf(task.id),
      order: dispatchOrder.get(task.id) ?? Number.MAX_SAFE_INTEGER,
    }))
    .filter((n) => n.state !== "pending");

  if (visibleNodesRaw.length === 0) {
    return {
      visibleNodes: [],
      listNodes: [],
      edges: [],
      nodeById: new Map(),
      width: 720,
      height: 320,
      baseRadius: 8,
      colCount: 0,
      fitWidth: 720,
    };
  }

  const visibleById = new Map(visibleNodesRaw.map((n) => [n.task.id, n]));

  // Layered layout shared with the Flow editor dependency graph. Only
  // non-pending nodes participate — pending tasks stay off the canvas.
  const laid = layoutDagLayered(
    visibleNodesRaw.map((row) => ({
      id: row.task.id,
      dependsOn: (row.task.dependsOn ?? []).filter((d) => visibleById.has(d)),
      isSummary: Boolean(row.task.isLeaderSummary),
    })),
    {
      minWidth: 280,
      minHeight: 260,
      padX: 48,
      padY: 44,
    },
  );

  const edgeSpecs: Array<{
    from: string;
    to: string;
    highlight: boolean;
    animate: boolean;
  }> = [];
  for (const row of visibleNodesRaw) {
    for (const dep of row.task.dependsOn ?? []) {
      if (!visibleById.has(dep)) continue;
      edgeSpecs.push({
        from: dep,
        to: row.task.id,
        highlight: Boolean(row.task.isLeaderSummary),
        animate: row.state === "dispatched",
      });
    }
  }

  const visibleNodes: TaskBoardNode[] = visibleNodesRaw.map((row) => {
    const p = laid.positions.get(row.task.id)!;
    const hasCheckpoint = Boolean(
      (row.task as { requiresHumanCheckpoint?: unknown; requires_human_checkpoint?: unknown })
        .requiresHumanCheckpoint
        ?? (row.task as { requires_human_checkpoint?: unknown }).requires_human_checkpoint,
    );
    const checkpointState: CheckpointBoardState = hasCheckpoint && row.state !== "pending"
      ? (checkpointStates.get(row.task.id) ?? (row.state === "completed" ? "pending" : "none"))
      : "none";
    const durationMinutes = row.state === "completed"
      ? computeTaskDurationMinutes(
          dispatchTimestamps.get(row.task.id),
          completedTimestamps.get(row.task.id),
        )
      : null;
    return {
      id: row.task.id,
      subject: row.task.subject,
      ownerAgentId: row.task.ownerAgentId,
      dependsOn: row.task.dependsOn ?? [],
      isLeaderSummary: Boolean(row.task.isLeaderSummary),
      hasCheckpoint,
      checkpointState,
      state: row.state,
      durationMinutes,
      order: row.order,
      level: row.level,
      x: p.x,
      y: p.y,
      isExternal: externalAgentIds.has(row.task.ownerAgentId),
    };
  });
  const nodeById = new Map(visibleNodes.map((n2) => [n2.id, n2] as const));
  const inboxByTask = collectTaskInboxHandoffs(events);

  const edges: TaskBoardEdge[] = edgeSpecs
    .filter((e) => nodeById.has(e.from) && nodeById.has(e.to))
    .map((e) => ({
      ...e,
      inboxMessage: inboxByTask.get(e.from) ?? null,
    }));

  const listNodes = [...visibleNodes].sort((a, b) => {
    if (a.state !== b.state) return a.state === "dispatched" ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    return a.id.localeCompare(b.id);
  });

  return {
    visibleNodes,
    listNodes,
    edges,
    nodeById,
    width: laid.width,
    height: laid.height,
    baseRadius: laid.suggestedNodeRadius,
    colCount: laid.colCount,
    fitWidth: laid.fitWidth,
  };
}

/** Latest inbox hand-off summary per upstream task id.
 *
 * Sources (all durable RunEvents — available mid-run and after terminal):
 * 1. ``task_inbox_handoff`` — written when the scheduler records a leader-inbox
 *    worker report (preferred; covers every agent kind).
 * 2. ``external_task_completed`` — external-node receipt summary.
 * 3. ``run_terminal_execution_log.tasks[].output_messages`` — fallback for
 *    runs that finished before (1) existed.
 */
function collectTaskInboxHandoffs(events: RunWsEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  const ordered = [...events].sort((a, b) => a.id - b.id);
  for (const e of ordered) {
    const tid = typeof e.taskId === "string" ? e.taskId : "";
    if (e.type === "task_inbox_handoff" && tid) {
      const summary = String(
        (e.payload as Record<string, unknown> | undefined)?.summary ?? "",
      ).trim();
      if (summary) out.set(tid, summary);
      continue;
    }
    if (e.type === "external_task_completed" && tid) {
      const summary = String(
        (e.payload as Record<string, unknown> | undefined)?.summary ?? "",
      ).trim();
      if (summary) out.set(tid, summary);
      continue;
    }
    if (e.type !== "run_terminal_execution_log") continue;
    const rows = Array.isArray((e.payload as Record<string, unknown>)?.tasks)
      ? ((e.payload as Record<string, unknown>).tasks as Array<Record<string, unknown>>)
      : [];
    for (const row of rows) {
      const rowId = String(row.task_id ?? row.taskId ?? "");
      if (!rowId || out.has(rowId)) continue;
      const msgs = Array.isArray(row.output_messages)
        ? (row.output_messages as Array<Record<string, unknown>>)
        : Array.isArray(row.outputMessages)
        ? (row.outputMessages as Array<Record<string, unknown>>)
        : [];
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const summary = String(msgs[i]?.summary ?? "").trim();
        if (summary) {
          out.set(rowId, summary);
          break;
        }
      }
    }
  }
  return out;
}

type WorkerReportHistoryItem = {
  from_agent?: string;
  summary?: string;
};

function leaderAgentId(run: RunDetailT): string | null {
  const agents = run.specSnapshot?.agents;
  if (!Array.isArray(agents)) return null;
  for (const a of agents) {
    if (a && typeof a.id === "string" && a.isLeader) return a.id;
  }
  return null;
}

function extractLeaderReply(run: RunDetailT, events: RunWsEvent[]): string | null {
  const leaderId = leaderAgentId(run);
  const needle = "leader final reply:";
  const ordered = [...events].sort((a, b) => b.id - a.id);
  for (const e of ordered) {
    if (e.type !== "run_terminal_execution_log") continue;
    const reports = (e.payload?.worker_report_history ?? []) as WorkerReportHistoryItem[];
    for (let i = reports.length - 1; i >= 0; i -= 1) {
      const report = reports[i];
      const raw = typeof report?.summary === "string" ? report.summary.trim() : "";
      if (!raw) continue;
      const from = typeof report?.from_agent === "string" ? report.from_agent : "";
      const lower = raw.toLowerCase();
      if (lower.startsWith(needle)) {
        const stripped = raw.slice(needle.length).trim();
        return stripped || raw;
      }
      if (leaderId && from === leaderId) return raw;
    }
  }
  return null;
}
