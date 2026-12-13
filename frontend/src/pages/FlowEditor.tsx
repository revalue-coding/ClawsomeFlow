/**
 * Flow Editor — leader-first list-style task editor.
 *
 * Layout:
 *  - Flow basics: name + overall goal + leader picker +
 *    inline "AI Decompose" button. Leader selection auto-creates (and
 *    keeps in sync) a non-deletable summary task whose owner is the
 *    chosen leader.
 *  - Execution pre-specification (optional).
 *  - Tasks: compact one-row-per-task list. Click the title to edit; a
 *    top-right × deletes the row; Up / Down reorder. A modal opens the
 *    full task form for add or edit.
 *
 * Invariants preserved (server-side validators):
 *  - The leader owns exactly one task, and that task is the summary
 *    (`is_leader_summary=true`).
 *  - cleanupTeamOnFinish is always true (the previous UI checkbox
 *    expressed product policy; users no longer see or change it).
 *  - Task timeouts default to 14400s (4h); users no longer set this.
 */

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ApiError,
  AgentKind,
  CustomAgentSummary,
  DecomposeStatus,
  DerivedFlow,
  ExternalChannel,
  FlowAgent,
  FlowDetail,
  FlowSaveWarning,
  FlowSelector,
  FlowSpec,
  FlowSummary,
  FlowTask,
  HermesAgentSummary,
  OpenclawAgentSummary,
  RemoteCallInfo,
  api,
} from "@/lib/api";
import { Card, CardTitle, ErrorBox, Loading, Modal, StatusPill } from "@/components/ui";
import { useDialog } from "@/components/dialog";
import { ChatIcon, CloseIcon } from "@/components/icons";
import { cn } from "@/lib/cn";
import {
  DAG_HSCROLL_COL_THRESHOLD,
  layoutDagLayered,
} from "@/lib/dagLayeredLayout";
import { useTheme } from "@/lib/theme";
import {
  DEFAULT_TARGET_BRANCH,
  getRunInputFields,
  setRunInputFields,
  getEasyMode,
  setEasyMode,
  getDevMode,
  setDevMode,
} from "@/lib/flowRuntime";
import { branchAfterRepoCheck, ensureRepoAndListBranches } from "@/lib/flowRepoBranch";
import { downloadFlowExport } from "@/lib/flowExport";
import { openDirectoryHybrid, pickDirectoryHybrid } from "@/components/DirectoryBrowserDialog";
import {
  clearSessionBackedKeys,
  useSessionBackedModalFlag,
  useSessionBackedState,
} from "@/lib/sessionState";
import { useNavigationGuard } from "@/lib/useNavigationGuard";
import { SelectorEditModal, SelectorList, SelectorsContext } from "@/components/SelectorEditor";
import {
  branchOf,
  collapseSelectorDeps,
  dependencyOptions,
  expandSelectorDeps,
  isSelectorDep,
  newSelectorId,
  pruneSelectors,
  renameSelectorTask,
  selectorDepId,
  selectorIssues,
  selectorOutputs,
  type SelectorIssueMessages,
} from "@/lib/flowSelectors";

// NOTE: nanobot is intentionally NOT listed — it is supported at the runtime
// layer but temporarily not exposed to users (no UI option). Re-add it here (and
// to NEW_OWNER_KINDS / ownerKindLabel / i18n / task_decompose / deps) to surface.
type NonOpenclawOwnerKind =
  | "claude"
  | "codex"
  | "cursor"
  | "antigravity"
  | "kimi"
  | "qwen"
  | "opencode"
  | "pi"
  | "qoder"
  | "codebuddy"
  | "hermes";
// "external" = external execution node (human / webhook / remote ClawsomeFlow):
// no local process, no repo/branch, reached via its own owner-source category.
// `custom:{registryId}` = a user-registered custom CLI agent (我的团队 →
// 自定义Agent). The composite form keeps registry ids from ever colliding with
// the platform enum; the option label is the user-defined name.
type CustomOwnerKind = `custom:${string}`;
/** Locally-run, non-OpenClaw owner kinds: the CLI platform enum plus every
 *  registered custom agent. They share repo/branch/temporary handling. */
type LocalAgentKind = NonOpenclawOwnerKind | CustomOwnerKind;
type OwnerKind = "openclaw" | "external" | LocalAgentKind;
type OwnerKindDraft = OwnerKind | "";
// The editor exposes exactly two owner categories: a locally-run agent
// (any CLI platform, persistent or ad-hoc) vs an external execution node.
// Persistence ("临时 vs 持久化") is no longer a user-facing choice — it is
// derived from the picked platform + agent id (see deriveOwnerIsTemporary).
type OwnerMode = "local" | "external";
type ExternalChannelDraft = "" | "human" | "webhook" | "remote_csflow";
interface ExistingOwnerOption {
  key: string;
  id: string;
  kind: OwnerKind;
  repo: string;
  targetBranch: string;
  label: string;
}

/** Editor form of an API `DerivedFlow` (every field present). */
interface DerivedFlowDraft {
  id: string;
  baseUrl: string;
  flowId: string;
  pairTokenRef: string;
  flowName: string;
  flowDescription: string;
  paramFields: string[];
  inputValues: Record<string, string>;
  inputParamRefs: Record<string, string>;
}

interface TaskRow {
  rowKey: string;
  id: string;
  subject: string;
  description: string;
  outputSummaryRequirement: string;
  requiresHumanCheckpoint: boolean;
  /** Developer-mode per-task auto-merge switch. Default true. Ignored unless
   *  the Flow is in developer mode; OpenClaw owners are forced to auto-merge. */
  autoMerge: boolean;
  /** Developer-mode per-task "提交PR" switch. Default false. Fully
   *  independent of autoMerge (both on = local self-merge + remote PR);
   *  per-task (NOT agent-synced, unlike autoMerge); ignored unless the Flow
   *  is in developer mode; never set for OpenClaw owners. */
  submitPr: boolean;
  /** Situations that make this task count as failed (one entry each; blank
   *  entries are dropped on save). Absent in session drafts from older builds. */
  failureCriteria?: string[];
  /** Remote Flows started once this task completes. Absent in session drafts
   *  from older builds. */
  derivedFlows?: DerivedFlowDraft[];
  ownerKind: OwnerKindDraft;
  ownerId: string;
  ownerRepo: string;
  ownerTargetBranch: string;
  /** True when the owner is a temporary (ad-hoc) agent created inline, false
   *  when it references a persistent/managed agent. Not user-facing: derived
   *  from the platform + agent id (deriveOwnerIsTemporary). Drives backend
   *  FlowAgent.is_temporary. */
  ownerIsTemporary: boolean;
  /** External execution node (ownerKind="external") channel configuration. */
  externalChannel: ExternalChannelDraft;
  externalEndpointUrl: string;
  /** remote_csflow: reachable base URL the ORIGIN scheduler uses to POST
   *  /api/external/delegate — filled by the operator (never trust Host from
   *  "复制远程调用信息"; SSH tunnels poison 127.0.0.1:forwarded-port). */
  externalBaseUrl: string;
  externalFlowId: string;
  externalPairTokenRef: string;
  /** remote_csflow only: the pasted "remote call info" JSON text (produced by
   *  the target Flow's "复制远程调用信息" button). Parsed + registered server-side
   *  which fills flow_id/pair_token_ref/remoteParamFields; base URL stays
   *  operator-supplied via externalBaseUrl. */
  externalRemoteCallInfo: string;
  /** remote_csflow only: the remote Flow's declared param-field names,
   *  captured from the pasted info. Guides externalInputValues + drives the
   *  upstream param-report protocol. */
  externalRemoteParamFields: string[];
  /** remote_csflow only: peer Flow name + overall goal from call info. */
  externalRemoteFlowName: string;
  externalRemoteFlowDescription: string;
  /** remote_csflow only: operator-supplied values for the remote Flow's param
   *  fields (keyed by field name). Optional — upstream reports fill the rest.
   *  Serialized into FlowAgent.external.inputs on save. */
  externalInputValues: Record<string, string>;
  /** remote_csflow only: passthrough bindings keyed by remote field name,
   *  whose value is a declared run-param field of THIS Flow. Serialized into
   *  FlowAgent.external.inputParamRefs on save; mutually exclusive with the
   *  manual value for the same remote field. */
  externalInputParamRefs: Record<string, string>;
  externalAssignee: string;
  /** human channel: externally reachable origin of this instance for the
   *  reply-form link (e.g. http://x.x.x.x:17017). Empty = local-only feedback. */
  externalReplyBaseUrl: string;
  /** human channel: per-node notification webhook URL override. */
  externalNotifyWebhookUrl: string;
  /** human channel: custom delivery command, ONE argv per line. */
  externalDispatchCommand: string;
  dependsOn: string[];
  isLeaderSummary: boolean;
  timeoutSeconds: number;
}

interface ValidationMessages {
  leaderKindRequired: string;
  leaderKindUnavailable: (kindLabel: string) => string;
  pickOneSummary: string;
  onlyOneSummary: string;
  taskIdRequired: string;
  taskIdPattern: string;
  duplicateTaskId: (taskId: string) => string;
  subjectRequired: string;
  ownerKindRequired: string;
  ownerKindUnavailable: (args: { subject: string; kindLabel: string }) => string;
  pickOpenclawAgent: string;
  ownerAgentNameRequired: string;
  ownerAgentIdPattern: string;
  claudeRepoRequired: string;
  claudeTargetBranchRequired: string;
  leaderCannotOwnNonSummary: string;
  summaryNeedsDependency: string;
  ownerRepoBranchMismatch: (agentId: string) => string;
  /** Same agent id used by two different platforms/kinds in one flow. A
   *  FlowAgent id is global within a flow regardless of platform; without this
   *  the two rows silently collapse into one agent (rowsToSpec keys by id). */
  duplicateAgentIdCrossKind: (agentId: string) => string;
  cycleDetected: (cyclePath: string) => string;
  /** Per-task: description (instruction body) must be non-empty so the
   *  worker dispatch prompt actually contains an instruction. */
  descriptionRequired: (subject: string) => string;
  /** Per-task: the OpenClaw agent picked as owner no longer exists in
   *  the user's agent list (was deleted in another tab / pulled flow
   *  from a different user, etc). Compile would fail with
   *  ``OPENCLAW_AGENT_NOT_FOUND`` — catch it client-side first. */
  openclawAgentMissing: (subject: string, agentId: string) => string;
  /** Per-task: a persistent Hermes owner no longer exists in the user's Hermes
   *  agent list (deleted elsewhere / pulled from another user). */
  hermesAgentMissing: (subject: string, agentId: string) => string;
  /** Per-task: the referenced custom agent registry row no longer exists
   *  (deleted on 我的团队 → 自定义Agent). Compile-time validation would fail
   *  with ``CUSTOM_AGENT_NOT_FOUND`` — catch it client-side first. */
  customAgentMissing: (subject: string, agentId: string) => string;
  /** External node: a channel must be picked. */
  externalChannelRequired: (subject: string) => string;
  /** External node webhook channel: endpoint URL required. */
  externalEndpointRequired: (subject: string) => string;
  /** External node remote_csflow channel: baseUrl/flowId/pairTokenRef required. */
  externalRemoteFieldsRequired: (subject: string) => string;
  /** Remote csflow root task (no upstream): every declared param field required. */
  externalRemoteParamsRequiredWhenRoot: (subject: string) => string;
}

interface FlowSavePayload {
  name: string;
  description: string;
  cleanupTeamOnFinish: boolean;
  spec: FlowSpec;
}

interface PersistFlowResult {
  warnings?: FlowSaveWarning[];
}

type RepoIssueReason =
  | "path_not_found"
  | "not_directory"
  | "not_git_repo"
  | "no_initial_commit"
  | "unknown";

interface RepoIssue {
  agentId: string;
  repo: string;
  reason: RepoIssueReason;
}

const DEFAULT_TIMEOUT_SECONDS = 14400;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const newRowKey = () => Math.random().toString(36).slice(2, 10);

/** Auto-generated, hidden-from-user task ID. Stable across edits within the
 *  editor session. */
const newTaskId = () => `task-${newRowKey()}`;

function repoBranchMessages(t: (key: string, opts?: Record<string, unknown>) => string) {
  return {
    reasonPathMissing: t("flowEditor.repoIssue.reasonPathMissing"),
    reasonNotGitRepo: t("flowEditor.repoIssue.reasonNotGitRepo"),
    reasonNoInitialCommit: t("flowEditor.repoIssue.reasonNoInitialCommit"),
    reasonUnknown: t("flowEditor.repoIssue.reasonUnknown"),
    confirmCreate: (args: { agentId: string; repo: string; reason: string }) =>
      t("flowEditor.taskRepoCheck.confirmCreate", args),
    reselectHint: t("flowEditor.taskRepoCheck.reselectHint"),
    checkFailed: (args: { message: string }) =>
      t("flowEditor.taskRepoCheck.checkFailed", args),
    fetchFailed: (args: { message: string }) =>
      t("flowEditor.taskBranchCheck.fetchFailed", args),
    stillInvalid: t("flowEditor.taskRepoCheck.stillInvalid"),
    pathNotAbsolute: t("flowEditor.taskRepoCheck.pathNotAbsolute"),
  };
}

/** Human-channel custom delivery command: ONE argv per line → string[]. */
function parseDispatchCommandLines(raw: string): string[] | null {
  const parts = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return parts.length > 0 ? parts : null;
}

function blankRow(): TaskRow {
  return {
    rowKey: newRowKey(),
    id: newTaskId(),
    subject: "",
    description: "",
    outputSummaryRequirement: "",
    requiresHumanCheckpoint: false,
    autoMerge: true,
    submitPr: false,
    failureCriteria: [],
    derivedFlows: [],
    ownerKind: "",
    ownerId: "",
    ownerRepo: "",
    ownerTargetBranch: "",
    // Blank rows default to the "new" source → a temporary agent.
    ownerIsTemporary: true,
    externalChannel: "",
    externalEndpointUrl: "",
    externalBaseUrl: "",
    externalFlowId: "",
    externalPairTokenRef: "",
    externalRemoteCallInfo: "",
    externalRemoteParamFields: [],
    externalRemoteFlowName: "",
    externalRemoteFlowDescription: "",
    externalInputValues: {},
    externalInputParamRefs: {},
    externalAssignee: "",
    externalReplyBaseUrl: "",
    externalNotifyWebhookUrl: "",
    externalDispatchCommand: "",
    dependsOn: [],
    isLeaderSummary: false,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  };
}

// Owner-kind option sets. These two lists no longer map onto a user-facing
// choice — the editor shows ONE "本地Agent" category whose platform dropdown is
// their union (LOCAL_OWNER_KINDS). They survive because the availability probe
// (`/api/system/owner-kinds/fast`) reports them separately: a kind is offered
// when it is detected in EITHER list.
//
// PERSISTENT_OWNER_KINDS — kinds backed by a real persistent management
// platform: OpenClaw + Hermes ONLY.
//
// NEW_OWNER_KINDS — kinds usable as temporary, ad-hoc agents (any non-OpenClaw
// kind), whose agent name is free-typed.
// Hermes first: it is the default persistent platform (P3).
const PERSISTENT_OWNER_KINDS: OwnerKind[] = ["hermes", "openclaw"];
const NEW_OWNER_KINDS: NonOpenclawOwnerKind[] = [
  "claude",
  "codex",
  "cursor",
  "antigravity",
  "kimi",
  "qwen",
  "opencode",
  "pi",
  "qoder",
  "codebuddy",
  "hermes",
];
/** Platform dropdown of the unified "本地Agent" category. Order is
 *  product-facing: the two persistent platforms first, then the CLI kinds. */
const LOCAL_OWNER_KINDS: OwnerKind[] = [
  ...PERSISTENT_OWNER_KINDS,
  ...NEW_OWNER_KINDS.filter((kind) => !PERSISTENT_OWNER_KINDS.includes(kind)),
];

function isOwnerKind(kind: OwnerKindDraft): kind is OwnerKind {
  return kind !== "";
}

function isOpenclawKind(kind: OwnerKindDraft): kind is "openclaw" {
  return kind === "openclaw";
}

function isExternalKind(kind: OwnerKindDraft): kind is "external" {
  return kind === "external";
}

function isNonOpenclawKind(kind: OwnerKindDraft): kind is LocalAgentKind {
  return kind !== "" && kind !== "openclaw" && kind !== "external";
}

// ── custom:{id} owner kinds (我的团队 → 自定义Agent) ──────────────────
const CUSTOM_KIND_PREFIX = "custom:";

function isCustomKind(kind: OwnerKindDraft): kind is CustomOwnerKind {
  return kind.startsWith(CUSTOM_KIND_PREFIX);
}

function customRefOf(kind: CustomOwnerKind): string {
  return kind.slice(CUSTOM_KIND_PREFIX.length);
}

function customKindOf(ref: string): CustomOwnerKind {
  return `${CUSTOM_KIND_PREFIX}${ref}`;
}

/** Registered custom agent display names keyed by id, refreshed whenever
 *  `listCustomAgents` resolves. Module-level so the many `ownerKindLabel` call
 *  sites (task list chips, validation messages, option labels) resolve the
 *  user-defined name without threading the list through every component.
 *  Re-render is driven by the `customOptions` state in the editor component,
 *  which is set in the same place this map is written.
 *
 *  A registered agent is ALWAYS selectable — we never probe whether its command
 *  exists on PATH. Whether the command actually runs is the user's own
 *  responsibility; a failure surfaces through the ordinary spawn-failure
 *  channel (`dispatch_failed` → run paused). */
let CUSTOM_AGENT_NAMES: Record<string, string> = {};

function setCustomAgentRegistry(items: CustomAgentSummary[]): void {
  CUSTOM_AGENT_NAMES = Object.fromEntries(items.map((a) => [a.id, a.name]));
}

function needsRepoBranchFields(kind: OwnerKindDraft): boolean {
  return !isOpenclawKind(kind) && !isExternalKind(kind);
}

/** Repo/branch binding carried by the leader summary task row, if any. */
function summaryLeaderBinding(
  rows: TaskRow[],
): { repo: string; targetBranch: string } | null {
  const summary = rows.find((r) => r.isLeaderSummary);
  if (!summary || !needsRepoBranchFields(summary.ownerKind)) {
    return null;
  }
  return {
    repo: summary.ownerRepo.trim(),
    targetBranch: summary.ownerTargetBranch.trim(),
  };
}

function isPersistentOwnerKind(kind: OwnerKindDraft): kind is OwnerKind {
  return kind === "openclaw" || kind === "hermes";
}

function toPersistentOwnerKind(raw: string): OwnerKind | null {
  return (PERSISTENT_OWNER_KINDS as readonly string[]).includes(raw)
    ? (raw as OwnerKind)
    : null;
}

function toTempOwnerKind(raw: string): NonOpenclawOwnerKind | null {
  return (NEW_OWNER_KINDS as readonly string[]).includes(raw)
    ? (raw as NonOpenclawOwnerKind)
    : null;
}

/** Registered (persistent) agents of a kind. Hermes is the only non-OpenClaw
 *  platform with a managed registry; every other CLI kind is ad-hoc only. */
function pickAgentsForKind(
  kind: OwnerKind,
  hermes: HermesAgentSummary[],
): { id: string; name: string }[] {
  if (kind === "hermes") return hermes.map((a) => ({ id: a.id, name: a.name }));
  return [];
}

/** Field separator used to encode a temp-agent selection (id + repo + branch)
 *  into one combobox option value. NUL never appears in an id/path/branch. */
const TEMP_AGENT_VALUE_SEP = "\u001f";
const HOME_PATH_SENTINEL = "__CSFLOW_HOME__";

/** Normalize repo paths for identity comparisons only (not for display).
 *  Treat ``~/foo`` and common home-absolute forms like ``/Users/x/foo`` /
 *  ``/home/x/foo`` as equivalent, and ignore trailing slashes. */
function normalizeRepoPathForCompare(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed) return "";
  const slashNormalized = trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const noTrailingSlash = slashNormalized.length > 1
    ? slashNormalized.replace(/\/+$/g, "")
    : slashNormalized;
  if (noTrailingSlash === "~") return HOME_PATH_SENTINEL;
  if (noTrailingSlash.startsWith("~/")) {
    return `${HOME_PATH_SENTINEL}/${noTrailingSlash.slice(2)}`;
  }
  const homeAbs = noTrailingSlash.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (homeAbs) {
    return `${HOME_PATH_SENTINEL}${homeAbs[1] ?? ""}`;
  }
  return noTrailingSlash;
}

function sameRepoPathForCompare(a: string, b: string): boolean {
  return normalizeRepoPathForCompare(a) === normalizeRepoPathForCompare(b);
}

function tempAgentValue(a: { id: string; repo: string; targetBranch: string }): string {
  return [
    a.id.trim(),
    normalizeRepoPathForCompare(a.repo),
    a.targetBranch.trim(),
  ].join(TEMP_AGENT_VALUE_SEP);
}

/** One entry of the "已有 Agent" dropdown attached to the agent-name combobox.
 *  ``hasBinding`` marks an in-flow definition, which carries a concrete
 *  repo+targetBranch; a registry entry (a persistent Hermes profile not yet
 *  used in this flow) has none, so picking it must leave the workspace fields
 *  alone. */
interface AgentPickOption {
  key: string;
  id: string;
  repo: string;
  targetBranch: string;
  hasBinding: boolean;
  label: string;
}

/** Agents of ``kind`` already defined in ANOTHER task of THIS flow. Each option
 *  carries its repo+targetBranch so that SELECTING it re-uses the exact same
 *  worktree identity (the user-confirmed exception to block independence —
 *  picking an enumerated definition adopts its repo/branch; free-typing a name
 *  stays independent). Leader-summary rows and the editing row are excluded;
 *  results are deduped by (id, repo, targetBranch). */
function flowAgentsForKind(
  kind: LocalAgentKind,
  rows: TaskRow[],
  excludeRowKey?: string,
): AgentPickOption[] {
  const out: AgentPickOption[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.isLeaderSummary) continue;
    if (excludeRowKey && r.rowKey === excludeRowKey) continue;
    if (r.ownerKind !== kind) continue;
    const id = r.ownerId.trim();
    if (!id) continue;
    const repo = r.ownerRepo.trim();
    const targetBranch = r.ownerTargetBranch.trim();
    const key = tempAgentValue({ id, repo, targetBranch });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      id,
      repo,
      targetBranch,
      hasBinding: true,
      label: `${id} (${repo || "—"} @ ${targetBranch || "—"})`,
    });
  }
  return out;
}

/** Full "已有 Agent" picklist for a locally-run, non-OpenClaw platform: the
 *  registered agents of that platform (Hermes profiles — persistent) plus the
 *  agents already defined in this flow (which may be ad-hoc). Registry entries
 *  are appended only when the flow does not already bind that id, so an in-flow
 *  definition (with its workspace) always wins. */
function agentPickOptions(
  kind: LocalAgentKind,
  rows: TaskRow[],
  hermesOptions: HermesAgentSummary[],
  opts: { excludeRowKey?: string; includeFlowAgents?: boolean } = {},
): AgentPickOption[] {
  const out =
    opts.includeFlowAgents === false
      ? []
      : flowAgentsForKind(kind, rows, opts.excludeRowKey);
  const known = new Set(out.map((o) => o.id));
  for (const a of pickAgentsForKind(kind, hermesOptions)) {
    if (known.has(a.id)) continue;
    known.add(a.id);
    out.push({
      key: `registry${TEMP_AGENT_VALUE_SEP}${a.id}`,
      id: a.id,
      repo: "",
      targetBranch: "",
      hasBinding: false,
      label: `${a.name} (${a.id})`,
    });
  }
  return out;
}

/** Persistence is not a user choice: OpenClaw is always persistent, external
 *  nodes never own a runtime, a Hermes owner is persistent exactly when its
 *  name matches a registered profile, and every other CLI platform is ad-hoc.
 *  Mirrors the same derivation `proposalToRows` applies to AI proposals. */
function deriveOwnerIsTemporary(
  kind: OwnerKindDraft,
  ownerId: string,
  hermesOptions: HermesAgentSummary[],
): boolean {
  if (kind === "openclaw" || kind === "external") return false;
  if (kind === "hermes") {
    const id = ownerId.trim();
    return !id || !hermesOptions.some((a) => a.id === id);
  }
  return true;
}

/** Find an existing in-flow workspace binding for a non-OpenClaw owner id. Used
 *  when SELECTING a persistent owner already referenced by another task of this
 *  flow: we overwrite repo/branch from that existing binding (the user-confirmed
 *  exception — selecting an enumerated name adopts the same-name agent's
 *  repo/branch). */
function findFlowOwnerWorkspace(
  rows: TaskRow[],
  owner: Pick<TaskRow, "ownerKind" | "ownerId">,
  excludeRowKey?: string,
): { repo: string; targetBranch: string } | null {
  if (!isNonOpenclawKind(owner.ownerKind)) return null;
  const ownerId = owner.ownerId.trim();
  if (!ownerId) return null;
  for (const r of rows) {
    if (excludeRowKey && r.rowKey === excludeRowKey) continue;
    if (r.ownerKind !== owner.ownerKind) continue;
    if (r.ownerId.trim() !== ownerId) continue;
    const repo = r.ownerRepo.trim();
    if (!repo) continue;
    return {
      repo: r.ownerRepo,
      targetBranch: r.ownerTargetBranch.trim(),
    };
  }
  return null;
}

function ownerKey(
  row: Pick<TaskRow, "ownerKind" | "ownerId" | "ownerRepo" | "ownerTargetBranch">,
) {
  if (isOpenclawKind(row.ownerKind)) return `openclaw:${row.ownerId.trim()}`;
  if (isExternalKind(row.ownerKind)) return `external:${row.ownerId.trim()}`;
  if (!isOwnerKind(row.ownerKind)) return `unset:${row.ownerId.trim()}`;
  return `${row.ownerKind}:${normalizeRepoPathForCompare(row.ownerRepo)}:${row.ownerTargetBranch.trim()}:${row.ownerId.trim()}`;
}

interface OwnerBinding {
  ownerKind: OwnerKindDraft;
  ownerRepo: string;
  ownerTargetBranch: string;
  ownerIsTemporary: boolean;
}

function normalizedOwnerBinding(
  row: Pick<TaskRow, "ownerKind" | "ownerRepo" | "ownerTargetBranch" | "ownerIsTemporary">,
): OwnerBinding {
  if (isOpenclawKind(row.ownerKind)) {
    return {
      ownerKind: "openclaw",
      ownerRepo: "",
      ownerTargetBranch: "",
      ownerIsTemporary: false,
    };
  }
  if (isExternalKind(row.ownerKind)) {
    return {
      ownerKind: "external",
      ownerRepo: "",
      ownerTargetBranch: "",
      ownerIsTemporary: false,
    };
  }
  return {
    ownerKind: row.ownerKind,
    ownerRepo: row.ownerRepo.trim(),
    ownerTargetBranch: row.ownerTargetBranch.trim(),
    ownerIsTemporary: !!row.ownerIsTemporary,
  };
}

function sameOwnerBinding(
  a: Pick<TaskRow, "ownerKind" | "ownerRepo" | "ownerTargetBranch" | "ownerIsTemporary">,
  b: Pick<TaskRow, "ownerKind" | "ownerRepo" | "ownerTargetBranch" | "ownerIsTemporary">,
): boolean {
  const left = normalizedOwnerBinding(a);
  const right = normalizedOwnerBinding(b);
  if (left.ownerKind !== right.ownerKind) return false;
  if (left.ownerIsTemporary !== right.ownerIsTemporary) return false;
  if (left.ownerKind === "openclaw") return true;
  return (
    sameRepoPathForCompare(left.ownerRepo, right.ownerRepo)
    && left.ownerTargetBranch === right.ownerTargetBranch
  );
}

function applyOwnerBinding(row: TaskRow, binding: OwnerBinding): TaskRow {
  const normalized = normalizedOwnerBinding(binding);
  if (
    row.ownerKind === normalized.ownerKind
    && row.ownerRepo === normalized.ownerRepo
    && row.ownerTargetBranch === normalized.ownerTargetBranch
    && row.ownerIsTemporary === normalized.ownerIsTemporary
  ) {
    return row;
  }
  return {
    ...row,
    ownerKind: normalized.ownerKind,
    ownerRepo: normalized.ownerRepo,
    ownerTargetBranch: normalized.ownerTargetBranch,
    ownerIsTemporary: normalized.ownerIsTemporary,
  };
}

function syncOwnerBindingAcrossSubtasks(
  rows: TaskRow[],
  ownerId: string,
  bindingRow: Pick<TaskRow, "ownerKind" | "ownerRepo" | "ownerTargetBranch" | "ownerIsTemporary">,
  excludeRowKey?: string,
): { rows: TaskRow[]; syncedCount: number } {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId) return { rows, syncedCount: 0 };
  const binding = normalizedOwnerBinding(bindingRow);
  let syncedCount = 0;
  const nextRows = rows.map((row) => {
    if (row.isLeaderSummary) return row;
    if (excludeRowKey && row.rowKey === excludeRowKey) return row;
    if (row.ownerId.trim() !== normalizedOwnerId) return row;
    const nextRow = applyOwnerBinding(row, binding);
    if (nextRow !== row) syncedCount += 1;
    return nextRow;
  });
  return { rows: nextRows, syncedCount };
}

/** OpenClaw subtasks always auto-merge in developer mode (matches backend
 *  ``task_self_merges``). Keep row state and persisted spec aligned. */
function enforceOpenclawAutoMerge(row: TaskRow): TaskRow {
  if (row.ownerKind !== "openclaw" || row.autoMerge) return row;
  return { ...row, autoMerge: true };
}

function enforceOpenclawAutoMergeAll(rows: TaskRow[]): TaskRow[] {
  return rows.map(enforceOpenclawAutoMerge);
}

function persistentAgentExists(
  kind: OwnerKind,
  ownerId: string,
  openclawOptions: OpenclawAgentSummary[],
  hermesOptions: HermesAgentSummary[],
): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId) return false;
  if (kind === "openclaw") {
    return openclawOptions.some((agent) => agent.id === normalizedOwnerId);
  }
  if (kind === "hermes") {
    return hermesOptions.some((agent) => agent.id === normalizedOwnerId);
  }
  return false;
}

function ownerIdAfterPlatformChange({
  previousKind,
  nextKind,
  ownerId,
  openclawOptions,
  hermesOptions,
}: {
  previousKind: OwnerKindDraft;
  nextKind: OwnerKindDraft;
  ownerId: string;
  openclawOptions: OpenclawAgentSummary[];
  hermesOptions: HermesAgentSummary[];
}): string {
  const normalizedOwnerId = ownerId.trim();
  if (!isOwnerKind(nextKind)) return "";
  if (!normalizedOwnerId) return "";
  if (!isOwnerKind(previousKind)) return normalizedOwnerId;
  if (previousKind === nextKind) return normalizedOwnerId;
  if (
    !isPersistentOwnerKind(previousKind)
    || !isPersistentOwnerKind(nextKind)
  ) {
    return normalizedOwnerId;
  }
  return persistentAgentExists(nextKind, normalizedOwnerId, openclawOptions, hermesOptions)
    ? normalizedOwnerId
    : "";
}

/** External-channel options shown in the Owner-kind dropdown when the owner
 *  source is "external". Order is product-facing — do not reorder casually. */
const EXTERNAL_CHANNEL_OPTIONS: readonly Exclude<ExternalChannelDraft, "">[] = [
  "human",
  "remote_csflow",
  "webhook",
];

function externalChannelLabel(
  channel: ExternalChannelDraft,
  t: (key: string) => string,
): string {
  if (channel === "human") return t("flowEditor.taskFields.externalChannelHuman");
  if (channel === "remote_csflow") {
    return t("flowEditor.taskFields.externalChannelRemoteCsflow");
  }
  if (channel === "webhook") {
    return t("flowEditor.taskFields.externalChannelWebhook");
  }
  return t("flowEditor.taskFields.ownerKindPlaceholder");
}

function ownerKindLabel(
  kind: OwnerKindDraft,
  t: (key: string) => string,
  channel?: ExternalChannelDraft,
): string {
  if (!kind) return t("flowEditor.taskFields.ownerKindPlaceholder");
  if (kind === "openclaw") return t("flowEditor.taskFields.ownerKindOpenclaw");
  if (kind === "codex") return t("flowEditor.taskFields.ownerKindCodex");
  if (kind === "cursor") return t("flowEditor.taskFields.ownerKindCursor");
  if (kind === "antigravity") return t("flowEditor.taskFields.ownerKindAntigravity");
  if (kind === "kimi") return t("flowEditor.taskFields.ownerKindKimi");
  if (kind === "qwen") return t("flowEditor.taskFields.ownerKindQwen");
  if (kind === "opencode") return t("flowEditor.taskFields.ownerKindOpencode");
  if (kind === "pi") return t("flowEditor.taskFields.ownerKindPi");
  if (kind === "qoder") return t("flowEditor.taskFields.ownerKindQoder");
  if (kind === "codebuddy") return t("flowEditor.taskFields.ownerKindCodebuddy");
  if (kind === "hermes") return t("flowEditor.taskFields.ownerKindHermes");
  if (isCustomKind(kind)) {
    // Label = the user-defined registry name (not i18n). Falls back to the
    // ref slug while the list is loading or after the row was deleted.
    const ref = customRefOf(kind);
    return CUSTOM_AGENT_NAMES[ref] ?? ref;
  }
  if (kind === "external") {
    // Prefer the concrete channel label so the task list reads "人工" etc.
    // rather than the generic "外部执行" source name.
    if (channel) return externalChannelLabel(channel, t);
    return t("flowEditor.taskFields.ownerSourceExternal");
  }
  return t("flowEditor.taskFields.ownerKindClaude");
}

// All owner kinds the editor understands. Used to coerce an arbitrary
// backend/proposal `kind` string into a known OwnerKind (unknown → "claude").
const ALL_OWNER_KINDS: readonly OwnerKind[] = [
  "openclaw",
  "external",
  ...NEW_OWNER_KINDS,
];

function toOwnerKind(raw: unknown): OwnerKind {
  const k = String(raw ?? "").trim();
  return (ALL_OWNER_KINDS as readonly string[]).includes(k)
    ? (k as OwnerKind)
    : "claude";
}

interface OwnerKindsAvailability {
  persistentKinds: OwnerKind[];
  temporaryKinds: NonOpenclawOwnerKind[];
}

const EMPTY_OWNER_KINDS: OwnerKindsAvailability = {
  persistentKinds: [],
  temporaryKinds: [],
};

function dedupeKindsInKnownOrder<T extends string>(
  knownOrder: readonly T[],
  values: Iterable<string>,
): T[] {
  const picked = new Set<T>();
  for (const raw of values) {
    const normalized = raw.trim();
    if (!normalized) continue;
    if ((knownOrder as readonly string[]).includes(normalized)) {
      picked.add(normalized as T);
    }
  }
  return knownOrder.filter((kind) => picked.has(kind));
}

function usedOwnerKinds(
  rows: TaskRow[],
  leaderKind: OwnerKindDraft,
): OwnerKindsAvailability {
  const persistent = new Set<string>();
  const temporary = new Set<string>();
  for (const row of rows) {
    if (!isOwnerKind(row.ownerKind)) continue;
    if (isPersistentOwnerKind(row.ownerKind)) persistent.add(row.ownerKind);
    if (isNonOpenclawKind(row.ownerKind)) temporary.add(row.ownerKind);
  }
  if (isOwnerKind(leaderKind)) {
    if (isPersistentOwnerKind(leaderKind)) persistent.add(leaderKind);
    if (isNonOpenclawKind(leaderKind)) temporary.add(leaderKind);
  }
  return {
    persistentKinds: dedupeKindsInKnownOrder(PERSISTENT_OWNER_KINDS, persistent),
    temporaryKinds: dedupeKindsInKnownOrder(NEW_OWNER_KINDS, temporary),
  };
}

function mergeOwnerKindAvailability(
  detected: OwnerKindsAvailability,
  used: OwnerKindsAvailability,
): OwnerKindsAvailability {
  return {
    persistentKinds: dedupeKindsInKnownOrder(
      PERSISTENT_OWNER_KINDS,
      [...detected.persistentKinds, ...used.persistentKinds],
    ),
    temporaryKinds: dedupeKindsInKnownOrder(
      NEW_OWNER_KINDS,
      [...detected.temporaryKinds, ...used.temporaryKinds],
    ),
  };
}

/** A locally-run platform is offered when the probe detected it in EITHER
 *  bucket — the UI no longer splits persistent from temporary. */
function ownerKindAvailable(
  kind: OwnerKindDraft,
  availability: OwnerKindsAvailability,
): boolean {
  if (!isOwnerKind(kind)) return false;
  // External execution nodes have no platform dependency — always available.
  if (isExternalKind(kind)) return true;
  // Custom agents are registry-backed, not probe-backed: a registered agent is
  // always offered (the registry existence check in validate() catches rows
  // deleted after the fact).
  if (isCustomKind(kind)) return true;
  return (
    (isPersistentOwnerKind(kind) && availability.persistentKinds.includes(kind))
    || (isNonOpenclawKind(kind) && availability.temporaryKinds.includes(kind))
  );
}

/** Platform dropdown contents of the "本地Agent" category. */
function localOwnerKindOptions(availability: OwnerKindsAvailability): OwnerKind[] {
  return LOCAL_OWNER_KINDS.filter((kind) => ownerKindAvailable(kind, availability));
}

/** Editable combobox for the agent NAME field. A single input that both
 *  free-types a brand-new ad-hoc agent name AND opens a dropdown of the agents
 *  already available for that platform — the ones defined in THIS flow plus the
 *  platform's registered (persistent) agents. Free-typing sets only the name —
 *  repo/target branch are an independent block (P2) and stay under their own
 *  fields; cross-task binding consistency is reconciled at 保存子任务. */
function AgentCombobox({
  value,
  options,
  disabled,
  placeholder,
  onType,
  onPick,
}: {
  value: string;
  options: AgentPickOption[];
  disabled?: boolean;
  placeholder?: string;
  onType: (text: string) => void;
  onPick: (opt: AgentPickOption) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const q = value.trim().toLowerCase();
  // While the text names one of the candidates show the full list; once the
  // user types something new, filter to substring matches.
  const isKnownName = useMemo(
    () => options.some((o) => o.id.toLowerCase() === q),
    [options, q],
  );
  const filtered = useMemo(() => {
    if (!q || isKnownName) return options;
    return options.filter(
      (o) =>
        o.id.toLowerCase().includes(q) || o.label.toLowerCase().includes(q),
    );
  }, [options, q, isKnownName]);

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setActive(-1);
      }
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  const showDropdown = open && !disabled && filtered.length > 0;

  const pick = (opt: AgentPickOption) => {
    onPick(opt);
    setOpen(false);
    setActive(-1);
  };

  return (
    <div className="relative" ref={rootRef}>
      <input
        className="input pr-8"
        placeholder={placeholder}
        value={value}
        readOnly={disabled}
        role="combobox"
        aria-expanded={showDropdown}
        autoComplete="off"
        onChange={(e) => {
          onType(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => !disabled && setOpen(true)}
        onClick={() => !disabled && setOpen(true)}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (!open) {
              setOpen(true);
              return;
            }
            setActive((i) => Math.min(i + 1, filtered.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter") {
            if (showDropdown && active >= 0 && active < filtered.length) {
              e.preventDefault();
              pick(filtered[active]);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
            setActive(-1);
          }
        }}
      />
      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-ink-400">
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M6 8l4 4 4-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      {showDropdown && (
        <ul
          // Raised popover: in dark mode the base surface matches the form
          // behind it, so lift the dropdown to a lighter surface (ink-200) with
          // a crisper border + shadow so it clearly stands off the background.
          className="absolute left-0 right-0 z-20 mt-1 max-h-56 overflow-auto rounded-md border border-ink-200 bg-surface py-1 shadow-card dark:border-ink-400 dark:bg-ink-200 dark:shadow-lg"
          role="listbox"
        >
          {filtered.map((o, i) => {
            const isSelected = o.id === value.trim();
            const isActive = i === active;
            return (
              <li
                key={o.key}
                role="option"
                aria-selected={isSelected}
                className={cn(
                  "cursor-pointer px-3 py-2 text-sm",
                  // White-veil highlight reads on the lighter dark popover too.
                  isActive
                    ? "bg-ink-100 dark:bg-white/10"
                    : "hover:bg-ink-50 dark:hover:bg-white/5",
                  isSelected && "text-brand-700",
                )}
                // onMouseDown (not onClick) so it fires before the input blur.
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o);
                }}
                onMouseEnter={() => setActive(i)}
              >
                {o.label}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function buildExistingOwnerOptions(
  rows: TaskRow[],
  openclawOptions: OpenclawAgentSummary[],
  opts: {
    leaderId: string;
    leaderKind: OwnerKindDraft;
    leaderRepo: string;
    leaderTargetBranch: string;
    isSummary: boolean;
    t: (key: string) => string;
  },
): ExistingOwnerOption[] {
  const {
    leaderId,
    leaderKind,
    leaderRepo,
    leaderTargetBranch,
    isSummary,
    t,
  } = opts;
  const normalizedLeaderId = leaderId.trim();
  const normalizedLeaderRepo = normalizeRepoPathForCompare(leaderRepo);
  const normalizedLeaderTargetBranch = leaderTargetBranch.trim();
  const leaderKey = normalizedLeaderId && isOwnerKind(leaderKind)
    ? (leaderKind === "openclaw"
        ? `openclaw:${normalizedLeaderId}`
        : `${leaderKind}:${normalizedLeaderId}:${normalizedLeaderRepo}:${normalizedLeaderTargetBranch}`)
    : null;
  const out: ExistingOwnerOption[] = [];
  const seen = new Set<string>();
  const add = (opt: ExistingOwnerOption) => {
    if (seen.has(opt.key)) return;
    seen.add(opt.key);
    out.push(opt);
  };

  for (const a of openclawOptions) {
    const key = `openclaw:${a.id}`;
    if (!isSummary && leaderKey && key === leaderKey) continue;
    add({
      key,
      id: a.id,
      kind: "openclaw",
      repo: "",
      targetBranch: "",
      label: `${ownerKindLabel("openclaw", t)} · ${a.name} (${a.id})`,
    });
  }

  for (const r of rows) {
    const id = r.ownerId.trim();
    if (!id) continue;
    const kind = r.ownerKind;
    if (!isOwnerKind(kind)) continue;
    const repoRaw = isNonOpenclawKind(kind) ? r.ownerRepo.trim() : "";
    const repo = isNonOpenclawKind(kind) ? normalizeRepoPathForCompare(repoRaw) : "";
    const targetBranch = isNonOpenclawKind(kind) ? r.ownerTargetBranch.trim() : "";
    const key = isOpenclawKind(kind)
      ? `openclaw:${id}`
      : `${kind}:${id}:${repo}:${targetBranch}`;
    if (!isSummary && leaderKey && key === leaderKey) continue;
    add({
      key,
      id,
      kind,
      repo: repoRaw,
      targetBranch,
      label: isOpenclawKind(kind)
        ? `${ownerKindLabel(kind, t)} · ${id}`
        : `${ownerKindLabel(kind, t)} · ${id} (${repoRaw || "—"} @ ${targetBranch || "—"})`,
    });
  }

  return out;
}

function collectKnownAgentIds(
  rows: TaskRow[],
  excludeRowKey?: string,
): Set<string> {
  const ids = new Set<string>();
  for (const r of rows) {
    if (excludeRowKey && r.rowKey === excludeRowKey) continue;
    const id = r.ownerId.trim();
    if (id) ids.add(id);
  }
  return ids;
}

function uniqueSummaryId(existing: TaskRow[]): string {
  const taken = new Set(existing.map((r) => r.id.trim()).filter(Boolean));
  if (!taken.has("summary")) return "summary";
  let i = 2;
  while (taken.has(`summary-${i}`)) i += 1;
  return `summary-${i}`;
}

// ──────────────────────────────────────────────────────────────────────


export function FlowEditor() {
  const { id } = useParams();
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const isNew = !id || id === "new";
  const navigate = useNavigate();

  // Editable fields are mirrored to sessionStorage (keyed per flow id) so a
  // user's in-progress edits survive switching to another sidebar tab and
  // returning — the editor unmounts on navigation, and plain useState would be
  // lost. The draft is seeded from the server exactly once (see `hydrated`
  // below) and cleared on a successful save (`clearFlowEditorDraft`).
  const idKey = id ?? "new";
  const draftKey = (field: string) => `flow-editor:${idKey}:${field}`;
  const clearFlowEditorDraft = () => clearSessionBackedKeys(`flow-editor:${idKey}:`);

  const [name, setName] = useSessionBackedState(draftKey("name"), "");
  const [description, setDescription] = useSessionBackedState(draftKey("description"), "");
  const [leaderId, setLeaderId] = useSessionBackedState(draftKey("leaderId"), "");
  // Leader kind starts empty; user must pick explicitly.
  const [leaderKind, setLeaderKind] = useSessionBackedState<OwnerKindDraft>(
    draftKey("leaderKind"),
    "",
  );
  // Leader persistence. NOT a user choice (the leader is always a local agent):
  // derived from the picked platform + agent name, kept in state so a hydrated
  // Flow keeps its persisted value until the Hermes registry has loaded.
  const [leaderIsTemporary, setLeaderIsTemporary] = useSessionBackedState(
    draftKey("leaderIsTemporary"),
    false,
  );
  const [leaderRepo, setLeaderRepo] = useSessionBackedState(draftKey("leaderRepo"), "");
  const [leaderTargetBranch, setLeaderTargetBranch] = useSessionBackedState(
    draftKey("leaderTargetBranch"),
    "",
  );
  const [leaderBranchOptions, setLeaderBranchOptions] = useState<string[]>([]);
  const [leaderBranchEditable, setLeaderBranchEditable] = useState(false);
  const [leaderBranchLoading, setLeaderBranchLoading] = useState(false);
  /** Repo path last committed for validation (blur / pick / select), not every keystroke.
   *  Seed from the restored repo: this state is not session-backed, so a remount
   *  would otherwise start at "" and the branch effect below would treat re-entry
   *  as "no repo" and wipe the saved leader target branch. */
  const [leaderRepoToCheck, setLeaderRepoToCheck] = useState(() =>
    isOpenclawKind(leaderKind) ? "" : leaderRepo.trim(),
  );
  const leaderRepoCheckSeededRef = useRef(false);
  /** Repo path seeded from the loaded Flow (not typed / picked by the user).
   *  A check of exactly that path never prompts — no "create repo?" confirm,
   *  no alert, no revert, no branch reset — it only loads the branch list. */
  const leaderSilentRepoRef = useRef<string | null>(null);
  /** Repo + branch before the current edit (focus / select / pick); restored on check failure. */
  const leaderRepoBeforeEditRef = useRef({ repo: "", branch: "" });

  function resetLeaderRepoCheck() {
    setLeaderRepoToCheck("");
    leaderRepoCheckSeededRef.current = false;
  }

  function snapshotLeaderRepoBeforeEdit() {
    leaderRepoBeforeEditRef.current = {
      repo: leaderRepo,
      branch: leaderTargetBranch,
    };
  }

  function revertLeaderRepoAfterEdit() {
    const snap = leaderRepoBeforeEditRef.current;
    setLeaderRepo(snap.repo);
    setLeaderTargetBranch(snap.branch);
    setLeaderRepoToCheck(snap.repo.trim());
  }

  function commitLeaderRepoCheck(repo: string, opts: { silent?: boolean } = {}) {
    leaderSilentRepoRef.current = opts.silent ? repo.trim() : null;
    setLeaderRepoToCheck(repo.trim());
    leaderRepoCheckSeededRef.current = true;
  }
  const [leaderPickingRepo, setLeaderPickingRepo] = useState(false);
  const [runInputFields, setRunInputFieldsState] = useSessionBackedState<string[]>(
    draftKey("runInputFields"),
    [],
  );
  // Snapshot of the loaded Flow's spec.variables. Passed back through
  // rowsToSpec on save so variables keys managed OUTSIDE this editor (e.g.
  // the per-Flow notify-webhook config `csflow.notify_webhooks`) are never
  // wiped by an editor save. Editor-owned keys are re-derived on top.
  const [baseVariables, setBaseVariables] = useSessionBackedState<Record<string, string>>(
    draftKey("baseVariables"),
    {},
  );
  // "省心模式" (easy mode) / "开发者模式" (developer mode): persisted in
  // spec.variables; default OFF; mutually exclusive (see toggle handlers).
  const [easyMode, setEasyModeState] = useSessionBackedState<boolean>(
    draftKey("easyMode"),
    false,
  );
  const [easyModeNoticeOpen, setEasyModeNoticeOpen] = useState(false);
  const [devMode, setDevModeState] = useSessionBackedState<boolean>(
    draftKey("devMode"),
    false,
  );
  const [devModeNoticeOpen, setDevModeNoticeOpen] = useState(false);
  const [autoMergeSyncNoticeOpen, setAutoMergeSyncNoticeOpen] = useState(false);
  const autoMergeSyncNoticeTimerRef = useRef<number | null>(null);
  const [runInputFieldDraft, setRunInputFieldDraft] = useState("");
  const [runInputFieldError, setRunInputFieldError] = useState<string | null>(null);
  const [version, setVersion] = useSessionBackedState<number | null>(draftKey("version"), null);
  const [tasks, setTasks] = useSessionBackedState<TaskRow[]>(draftKey("tasks"), []);
  // 选择器: packed branches of tasks of which exactly one runs (lib/flowSelectors).
  const [selectors, setSelectors] = useSessionBackedState<FlowSelector[]>(draftKey("selectors"), []);
  const [editingSelector, setEditingSelector] = useState<FlowSelector | null>(null);
  // Seed-from-server guard: true once the existing flow has been loaded into
  // the draft, so remounts (tab switches) never re-fetch over unsaved edits.
  const [hydrated, setHydrated] = useSessionBackedState<boolean>(
    draftKey("hydrated"),
    false,
    { isClosed: (v) => !v },
  );
  const [openclawOptions, setOpenclawOptions] = useState<OpenclawAgentSummary[]>([]);
  const [hermesOptions, setHermesOptions] = useState<HermesAgentSummary[]>([]);
  const [customOptions, setCustomOptions] = useState<CustomAgentSummary[]>([]);
  const [detectedOwnerKinds, setDetectedOwnerKinds] = useState<OwnerKindsAvailability>(
    EMPTY_OWNER_KINDS,
  );
  const ownerKindsFetchRef = useRef<Promise<OwnerKindsAvailability> | null>(null);
  const detectedOwnerKindsRef = useRef<OwnerKindsAvailability>(EMPTY_OWNER_KINDS);
  const [error, setError] = useState<string | null>(null);
  /** Aggregated list of unmet validation rules surfaced when the user
   *  clicks Save. Rendered as a bulleted list above the form so the
   *  user can fix every issue in one pass instead of resubmitting
   *  once per error. */
  const [saveBlockers, setSaveBlockers] = useState<string[] | null>(null);
  /** Validation is surfaced only once the user tries to save: opening a Flow
   *  (including an incomplete imported one) or cancelling never shows errors.
   *  After the first save attempt the inline markers stay live while fixing. */
  const [showIssues, setShowIssues] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [repoIssue, setRepoIssue] = useSessionBackedState<RepoIssue | null>(
    "flow-editor:repo-issue",
    null,
    { isClosed: (value) => value === null },
  );
  const [pendingSavePayload, setPendingSavePayload] = useSessionBackedState<FlowSavePayload | null>(
    "flow-editor:pending-save-payload",
    null,
    { isClosed: (value) => value === null },
  );
  const [fixingRepo, setFixingRepo] = useState(false);
  const [decomposeOpen, setDecomposeOpen] = useSessionBackedModalFlag(
    "flow-editor:decompose-open",
  );
  const [decomposeCancelling, setDecomposeCancelling] = useState(false);
  useNavigationGuard(decomposeCancelling, () => {
    void alert(t("common.navGuardBusy"));
  });
  const [mergeOpen, setMergeOpen] = useSessionBackedModalFlag(
    "flow-editor:merge-open",
  );
  /**
   * Editing target. ``mode="create"`` shows a blank draft and only commits
   * the new row on Save; ``edit`` / ``view`` show the existing row by
   * ``rowKey``. ``view`` is read-only.
   */
  const [editing, setEditing] = useSessionBackedState<
    | { mode: "create"; draft: TaskRow }
    | { mode: "edit" | "view"; rowKey: string }
    | null
  >("flow-editor:editing", null, { isClosed: (value) => value === null });

  function showAutoMergeSyncNotice() {
    setAutoMergeSyncNoticeOpen(true);
    if (autoMergeSyncNoticeTimerRef.current !== null) {
      window.clearTimeout(autoMergeSyncNoticeTimerRef.current);
    }
    autoMergeSyncNoticeTimerRef.current = window.setTimeout(() => {
      setAutoMergeSyncNoticeOpen(false);
      autoMergeSyncNoticeTimerRef.current = null;
    }, 1000);
  }

  useEffect(() => {
    return () => {
      if (autoMergeSyncNoticeTimerRef.current !== null) {
        window.clearTimeout(autoMergeSyncNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    detectedOwnerKindsRef.current = detectedOwnerKinds;
  }, [detectedOwnerKinds]);

  async function refreshOwnerKindsFast(
    opts: { silent?: boolean } = {},
  ): Promise<OwnerKindsAvailability> {
    if (ownerKindsFetchRef.current) return ownerKindsFetchRef.current;
    const job = (async () => {
      try {
        const out = await api.getOwnerKindsFast();
        const next: OwnerKindsAvailability = {
          persistentKinds: dedupeKindsInKnownOrder(
            PERSISTENT_OWNER_KINDS,
            out.persistentKinds
              .map((kind) => toPersistentOwnerKind(String(kind)))
              .filter((kind): kind is OwnerKind => kind !== null),
          ),
          temporaryKinds: dedupeKindsInKnownOrder(
            NEW_OWNER_KINDS,
            out.temporaryKinds
              .map((kind) => toTempOwnerKind(String(kind)))
              .filter((kind): kind is NonOpenclawOwnerKind => kind !== null),
          ),
        };
        setDetectedOwnerKinds(next);
        return next;
      } catch (e) {
        if (!opts.silent) {
          const msg = e instanceof ApiError ? e.message : String(e);
          setError(msg);
        }
        return detectedOwnerKindsRef.current;
      } finally {
        ownerKindsFetchRef.current = null;
      }
    })();
    ownerKindsFetchRef.current = job;
    return job;
  }

  // Load option lists.
  useEffect(() => {
    api
      .listOpenclawAgents()
      .then((r) => setOpenclawOptions(r.items))
      .catch(() => {});
    api
      .listHermesAgents("fast")
      .then((r) => setHermesOptions(r.items))
      .catch(() => {});
    api
      .listCustomAgents()
      .then((r) => {
        setCustomAgentRegistry(r.items);
        setCustomOptions(r.items);
      })
      .catch(() => {});
    void refreshOwnerKindsFast({ silent: true });
  }, []);

  // Load existing flow when editing — but only once per flow. If a draft has
  // already been hydrated (e.g. the user is returning to this tab with unsaved
  // edits), skip the fetch so we never clobber their in-progress changes.
  useEffect(() => {
    if (isNew || hydrated) return;
    api
      .getFlow(id!)
      .then((flow) => {
        setName(flow.name);
        setDescription(flow.description);
        setRunInputFieldsState(getRunInputFields(flow.spec));
        setEasyModeState(getEasyMode(flow.spec));
        setDevModeState(getDevMode(flow.spec));
        setBaseVariables({ ...(flow.spec?.variables ?? {}) });
        setVersion(flow.version);
        const rows = specToRows(flow.spec);
        setTasks(rows);
        setSelectors(flow.spec?.selectors ?? []);
        const summary = rows.find((r) => r.isLeaderSummary);
        if (summary) {
          setLeaderId(summary.ownerId);
          setLeaderKind(summary.ownerKind);
          setLeaderIsTemporary(summary.ownerKind !== "openclaw" && summary.ownerIsTemporary);
          setLeaderRepo(summary.ownerRepo);
          setLeaderTargetBranch(summary.ownerTargetBranch.trim());
          commitLeaderRepoCheck(summary.ownerRepo, { silent: true });
        }
        setHydrated(true);
      })
      .catch((e) => {
        setError(e instanceof ApiError ? e.message : String(e));
      });
  }, [id, isNew, hydrated]);

  // Re-derive leader persistence whenever the platform, the name, or the Hermes
  // registry changes. A Hermes leader keeps its persisted value until the
  // registry has actually loaded, so a slow fetch can never demote a persistent
  // leader to ad-hoc.
  useEffect(() => {
    setLeaderIsTemporary((prev) =>
      leaderKind === "hermes" && hermesOptions.length === 0
        ? prev
        : deriveOwnerIsTemporary(leaderKind, leaderId, hermesOptions),
    );
  }, [leaderKind, leaderId, hermesOptions]);

  // Keep the summary task in sync with leader fields.
  // Important: when leader fields are in an intermediate state (for example
  // switching kind and leaderId is temporarily empty), preserve the existing
  // summary row instead of deleting/recreating it.
  useEffect(() => {
    const normalizedLeaderId = leaderId.trim();
    const normalizedLeaderRepo = needsRepoBranchFields(leaderKind)
      ? leaderRepo.trim()
      : "";
    const normalizedLeaderTargetBranch = needsRepoBranchFields(leaderKind)
      ? leaderTargetBranch.trim()
      : "";
    const normalizedLeaderTemporary = leaderKind !== "openclaw" && leaderIsTemporary;
    setTasks((rows) => {
      const idx = rows.findIndex((r) => r.isLeaderSummary);
      if (idx >= 0) {
        const cur = rows[idx];
        const nextOwnerId = normalizedLeaderId;
        if (
          cur.ownerKind === leaderKind
          && cur.ownerId === nextOwnerId
          && cur.ownerRepo === normalizedLeaderRepo
          && cur.ownerTargetBranch === normalizedLeaderTargetBranch
          && cur.ownerIsTemporary === normalizedLeaderTemporary
        ) {
          return rows;
        }
        const next = rows.slice();
        next[idx] = {
          ...cur,
          ownerKind: leaderKind,
          ownerId: nextOwnerId,
          ownerRepo: normalizedLeaderRepo,
          ownerTargetBranch: normalizedLeaderTargetBranch,
          ownerIsTemporary: normalizedLeaderTemporary,
          requiresHumanCheckpoint: false,
          autoMerge: leaderKind === "openclaw" ? true : cur.autoMerge,
        };
        return next;
      }
      if (!normalizedLeaderId) {
        // New flow and no leader yet: do not auto-create a summary row.
        return rows;
      }
      const summary: TaskRow = {
        ...blankRow(),
        id: uniqueSummaryId(rows),
        subject: t("flowEditor.summaryTaskDefaultSubject"),
        ownerKind: leaderKind,
        ownerId: normalizedLeaderId,
        ownerRepo: normalizedLeaderRepo,
        ownerTargetBranch: normalizedLeaderTargetBranch,
        ownerIsTemporary: normalizedLeaderTemporary,
        // New summary rows start with empty dependencies and require explicit
        // user selection of upstream tasks.
        dependsOn: [],
        isLeaderSummary: true,
        requiresHumanCheckpoint: false,
      };
      return [...rows, summary];
    });
  }, [leaderId, leaderKind, leaderIsTemporary, leaderRepo, leaderTargetBranch, t]);

  useEffect(() => {
    if (isOpenclawKind(leaderKind)) {
      setLeaderBranchOptions([]);
      setLeaderBranchEditable(false);
      return;
    }
    const repo = leaderRepoToCheck.trim();
    if (!repo) {
      setLeaderBranchOptions([]);
      setLeaderBranchEditable(false);
      // Only drop the branch when the repo field itself is empty. An uncommitted
      // check (leaderRepoToCheck still "") on remount must not wipe a branch
      // restored from the saved Flow or session draft — same rule as the task modal.
      if (!leaderRepo.trim()) {
        setLeaderTargetBranch((prev) => (prev ? "" : prev));
      }
      return;
    }
    let cancelled = false;
    setLeaderBranchLoading(true);
    const branchBeforeCheck = leaderTargetBranch;
    const silent = leaderSilentRepoRef.current === repo;
    void (async () => {
      const out = await ensureRepoAndListBranches({
        repo,
        preserveBranch: branchBeforeCheck,
        agentLabel: leaderId.trim() || t("flowEditor.repoIssue.unknownAgent"),
        confirmCreate: silent ? async () => false : confirm,
        messages: repoBranchMessages(t),
      });
      if (cancelled) return;
      if (!out.ok) {
        setLeaderBranchOptions([]);
        setLeaderBranchEditable(false);
        setLeaderBranchLoading(false);
        if (silent) return;
        if (out.cancelled || out.invalidPath) {
          revertLeaderRepoAfterEdit();
          if (out.invalidPath) {
            void alert(out.error);
          }
        }
        return;
      }
      setLeaderBranchOptions(out.result.branches);
      setLeaderBranchEditable(out.result.editable);
      if (out.result.path && out.result.path !== leaderRepo) {
        setLeaderRepo(out.result.path);
      }
      // A silent (on-open) check never edits what was loaded: a branch missing
      // from this repo is reported by the save-time check instead.
      setLeaderTargetBranch(
        silent
          ? branchBeforeCheck
          : branchAfterRepoCheck(branchBeforeCheck, out.result.branches),
      );
      setLeaderBranchLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // P2: keyed off repo + kind only; editing the leader NAME (used only as a
    // confirm-dialog label) must not re-trigger the repo/branch check.
  }, [alert, confirm, leaderKind, leaderRepoToCheck, t]);

  // Seed repo validation once when restoring a saved Flow or session draft — not
  // while the user is still typing into the repo text field (that commits on blur).
  useEffect(() => {
    if (leaderRepoCheckSeededRef.current) return;
    if (isOpenclawKind(leaderKind)) return;
    const repo = leaderRepo.trim();
    if (!repo) return;
    commitLeaderRepoCheck(repo, { silent: true });
  }, [leaderKind, hydrated]);

  // ── derived state -------------------------------------------------

  const summaryTask = tasks.find((r) => r.isLeaderSummary);
  const leaderKey = summaryTask ? ownerKey(summaryTask) : null;
  const mergedOwnerKinds = useMemo(
    () => mergeOwnerKindAvailability(detectedOwnerKinds, usedOwnerKinds(tasks, leaderKind)),
    [detectedOwnerKinds, tasks, leaderKind],
  );
  // Platform dropdown = probe-detected enum kinds + every registered custom
  // agent (labelled with its user-defined name, always selectable).
  const localOwnerKinds = useMemo(
    () => [
      ...localOwnerKindOptions(mergedOwnerKinds),
      ...customOptions.map((a) => customKindOf(a.id)),
    ],
    [mergedOwnerKinds, customOptions],
  );

  function ownerKindLabelText(kind: OwnerKindDraft): string {
    return ownerKindLabel(kind, (key) => t(key));
  }

  function leaderKindIssueText(
    kind: OwnerKindDraft,
    availability: OwnerKindsAvailability,
  ): string | null {
    if (!isOwnerKind(kind)) return t("flowEditor.validation.leaderKindRequired");
    if (!ownerKindAvailable(kind, availability)) {
      return t("flowEditor.validation.leaderKindUnavailable", {
        kindLabel: ownerKindLabelText(kind),
      });
    }
    return null;
  }

  function taskOwnerKindIssueText(
    row: TaskRow,
    availability: OwnerKindsAvailability,
  ): string | null {
    if (!isOwnerKind(row.ownerKind)) {
      return t("flowEditor.validation.ownerKindRequired");
    }
    if (!ownerKindAvailable(row.ownerKind, availability)) {
      return t("flowEditor.validation.ownerKindUnavailable", {
        subject: row.subject.trim() || row.id || t("flowEditor.rowUntitled"),
        kindLabel: ownerKindLabelText(row.ownerKind),
      });
    }
    return null;
  }

  const validationMessages = useMemo<ValidationMessages>(
    () => ({
      leaderKindRequired: t("flowEditor.validation.leaderKindRequired"),
      leaderKindUnavailable: (kindLabel: string) =>
        t("flowEditor.validation.leaderKindUnavailable", { kindLabel }),
      pickOneSummary: t("flowEditor.validation.pickOneSummary"),
      onlyOneSummary: t("flowEditor.validation.onlyOneSummary"),
      taskIdRequired: t("flowEditor.validation.taskIdRequired"),
      taskIdPattern: t("flowEditor.validation.taskIdPattern"),
      duplicateTaskId: (taskId: string) =>
        t("flowEditor.validation.duplicateTaskId", { taskId }),
      subjectRequired: t("flowEditor.validation.subjectRequired"),
      ownerKindRequired: t("flowEditor.validation.ownerKindRequired"),
      ownerKindUnavailable: ({ subject, kindLabel }: { subject: string; kindLabel: string }) =>
        t("flowEditor.validation.ownerKindUnavailable", { subject, kindLabel }),
      pickOpenclawAgent: t("flowEditor.validation.pickOpenclawAgent"),
      ownerAgentNameRequired: t("flowEditor.validation.ownerAgentNameRequired"),
      ownerAgentIdPattern: t("flowEditor.validation.ownerAgentIdPattern"),
      claudeRepoRequired: t("flowEditor.validation.claudeRepoRequired"),
      claudeTargetBranchRequired: t("flowEditor.validation.claudeTargetBranchRequired"),
      leaderCannotOwnNonSummary: t(
        "flowEditor.validation.leaderCannotOwnNonSummary",
      ),
      summaryNeedsDependency: t("flowEditor.validation.summaryNeedsDependency"),
      ownerRepoBranchMismatch: (agentId: string) =>
        t("flowEditor.validation.ownerRepoBranchMismatch", { agentId }),
      duplicateAgentIdCrossKind: (agentId: string) =>
        t("flowEditor.validation.duplicateAgentIdCrossKind", { agentId }),
      cycleDetected: (cyclePath: string) =>
        t("flowEditor.validation.cycleDetected", { cyclePath }),
      descriptionRequired: (subject: string) =>
        t("flowEditor.validation.descriptionRequired", { subject }),
      openclawAgentMissing: (subject: string, agentId: string) =>
        t("flowEditor.validation.openclawAgentMissing", { subject, agentId }),
      hermesAgentMissing: (subject: string, agentId: string) =>
        t("flowEditor.validation.hermesAgentMissing", { subject, agentId }),
      customAgentMissing: (subject: string, agentId: string) =>
        t("flowEditor.validation.customAgentMissing", { subject, agentId }),
      externalChannelRequired: (subject: string) =>
        t("flowEditor.validation.externalChannelRequired", { subject }),
      externalEndpointRequired: (subject: string) =>
        t("flowEditor.validation.externalEndpointRequired", { subject }),
      externalRemoteFieldsRequired: (subject: string) =>
        t("flowEditor.validation.externalRemoteFieldsRequired", { subject }),
      externalRemoteParamsRequiredWhenRoot: (subject: string) =>
        t("flowEditor.validation.externalRemoteParamsRequiredWhenRoot", {
          subject,
        }),
    }),
    [t],
  );
  // The "stale OpenClaw owner" check only runs once we've actually loaded
  // the user's agent list — otherwise a slow fetch would falsely flag
  // every reference. Cheapest proxy for "loaded": at least one option
  // present. Empty list means either truly zero agents (UI already
  // surfaces that) or the request hasn't returned yet.
  const openclawIds = useMemo(
    () => new Set(openclawOptions.map((a) => a.id)),
    [openclawOptions],
  );
  // Same loaded-yet guard as openclawIds: only flag a stale persistent Hermes
  // owner once the Hermes list has actually loaded (non-empty).
  const hermesIds = useMemo(
    () => new Set(hermesOptions.map((a) => a.id)),
    [hermesOptions],
  );
  // Same loaded-yet guard: only flag a stale custom-agent ref once the
  // registry list has actually loaded (non-empty).
  const customIds = useMemo(
    () => new Set(customOptions.map((a) => a.id)),
    [customOptions],
  );
  const selectorMessages = useMemo<SelectorIssueMessages>(
    () => ({
      nameRequired: () => t("flowEditor.selectors.issues.nameRequired"),
      twoBranches: (name) => t("flowEditor.selectors.issues.twoBranches", { name }),
      branchEmpty: (name, branch) => t("flowEditor.selectors.issues.branchEmpty", { name, branch }),
      outputMissing: (name, branch) => t("flowEditor.selectors.issues.outputMissing", { name, branch }),
      conditionRequired: (name, branch) => t("flowEditor.selectors.issues.conditionRequired", { name, branch }),
      taskInTwoBranches: (subject) => t("flowEditor.selectors.issues.taskInTwoBranches", { subject }),
      summaryInBranch: (name) => t("flowEditor.selectors.issues.summaryInBranch", { name }),
      crossBranchDependency: (subject) => t("flowEditor.selectors.issues.crossBranchDependency", { subject }),
      partialDependency: (subject, name) => t("flowEditor.selectors.issues.partialDependency", { subject, name }),
      entryInsideItself: (name) => t("flowEditor.selectors.issues.entryInsideItself", { name }),
    }),
    [t],
  );
  const issues = useMemo(() => {
    const base = validate(
      tasks,
      validationMessages,
      openclawIds,
      hermesIds,
      customIds,
      runInputFields,
    );
    const rowKeyOf = new Map(tasks.map((r) => [r.id.trim(), r.rowKey]));
    const fromSelectors = selectorIssues(
      tasks.map((r) => ({ id: r.id.trim(), subject: r.subject, dependsOn: r.dependsOn, isLeaderSummary: r.isLeaderSummary })),
      selectors,
      selectorMessages,
    ).map((i) => ({ rowKey: i.taskId ? rowKeyOf.get(i.taskId) : undefined, message: i.message }));
    return [...base, ...fromSelectors];
  }, [tasks, selectors, validationMessages, selectorMessages, openclawIds, hermesIds, customIds, runInputFields]);
  // Auto-dismiss the save-blockers rail as soon as the user starts
  // fixing things — otherwise a stale list lingers until the next
  // Save click and feels broken.
  useEffect(() => {
    setSaveBlockers(null);
  }, [name, description, leaderId, leaderKind, leaderIsTemporary, leaderRepo, leaderTargetBranch, tasks, selectors]);
  const globalIssues = useMemo(
    () => Array.from(new Set(issues.filter((i) => !i.rowKey).map((i) => i.message))),
    [issues],
  );

  const orderedTasks = useMemo(() => {
    const summary = tasks.filter((r) => r.isLeaderSummary);
    const rest = tasks.filter((r) => !r.isLeaderSummary);
    return [...rest, ...summary];
  }, [tasks]);

  const decomposeDisabledReason = useMemo(() => {
    // The leader Agent NAME (leaderId) is ALWAYS required to run "AI 拆解" —
    // an ad-hoc leader and a registered one both need it.
    if (!leaderId.trim()) {
      return t("flowEditor.validation.pickLeader");
    }
    const kindIssue = leaderKindIssueText(leaderKind, mergedOwnerKinds);
    if (kindIssue) return kindIssue;
    // AI decompose drives a known headless CLI per platform — a user-registered
    // custom agent is not in the decompose platform list (v1).
    if (isCustomKind(leaderKind)) {
      return t("flowEditor.decompose.customLeaderUnsupported");
    }
    if (leaderKind === "openclaw") {
      // OpenClaw is the one platform with no ad-hoc creation: the leader must
      // reference a registered agent.
      if (openclawOptions.length === 0) {
        return t("flowEditor.decompose.leaderEmpty");
      }
      if (!openclawOptions.some((a) => a.id === leaderId.trim())) {
        return t("flowEditor.validation.pickLeader");
      }
      return null;
    }
    if (!leaderRepo.trim()) {
      return t("flowEditor.decompose.leaderRepoRequired");
    }
    if (!leaderTargetBranch.trim()) {
      return t("flowEditor.validation.claudeTargetBranchRequired");
    }
    return null;
  }, [
    leaderId,
    leaderKind,
    leaderRepo,
    leaderTargetBranch,
    mergedOwnerKinds,
    openclawOptions,
    t,
  ]);

  const editingRow: TaskRow | null = (() => {
    if (!editing) return null;
    if (editing.mode === "create") return editing.draft;
    return tasks.find((r) => r.rowKey === editing.rowKey) ?? null;
  })();

  // ── mutators ------------------------------------------------------

  function openNewTask() {
    // Leader gates everything: it owns the auto-summary, supplies the
    // exclusion target for the sub-task agent picker, and is referenced
    // by validation. Without one, opening the editor would let users
    // create invalid drafts.
    if (!leaderId.trim()) {
      void alert(t("flowEditor.pickLeaderFirst"));
      return;
    }
    setEditing({ mode: "create", draft: blankRow() });
  }

  function openMerge() {
    if (!leaderId.trim()) {
      void alert(t("flowEditor.mergePickLeaderFirst"));
      return;
    }
    setMergeOpen(true);
  }

  function addRunInputField(raw: string) {
    const cleaned = raw.trim();
    if (!cleaned) {
      setRunInputFieldError(t("flowEditor.runInputRequirementRequired"));
      return;
    }
    setRunInputFieldError(null);
    setRunInputFieldsState((prev) => {
      if (prev.includes(cleaned)) return prev;
      return [...prev, cleaned];
    });
    setRunInputFieldDraft("");
  }

  function removeRunInputField(field: string) {
    setRunInputFieldsState((prev) => prev.filter((x) => x !== field));
  }

  /**
   * Commit a merge: append the non-summary tasks of each chosen source
   * Flow into the current task list (with fresh ids + remapped
   * ``dependsOn``), and concatenate any per-source execution
   * pre-specification text under a section header.
   *
   * Caller (the modal) has already verified that no sub-task in any
   * source Flow uses the current leader as its OpenClaw owner.
   */
  function applyMerge(details: FlowDetail[]) {
    const appended: TaskRow[] = [];
    const mergedFieldSet = new Set(runInputFields.map((x) => x.trim()).filter(Boolean));
    for (const flow of details) {
      const sourceRows = specToRows(flow.spec).filter((r) => !r.isLeaderSummary);
      // Old-task-id → new-task-id map so dependsOn references survive
      // the rewrite. Source flows that reference an upstream task
      // outside this batch lose those links (they're filtered out).
      const idMap = new Map<string, string>();
      for (const r of sourceRows) idMap.set(r.id, newTaskId());
      for (const r of sourceRows) {
        appended.push({
          ...r,
          rowKey: newRowKey(),
          id: idMap.get(r.id)!,
          dependsOn: r.dependsOn
            .map((d) => idMap.get(d))
            .filter((x): x is string => !!x),
          // Defensive: a merged flow's summary owner snuck into a worker
          // row is impossible per the conflict pre-check, but the
          // server-side invariant says leaders never own worker tasks
          // either way, so we don't need to rewrite ownerId here.
        });
      }
      for (const field of getRunInputFields(flow.spec)) {
        mergedFieldSet.add(field.trim());
      }
    }

    setTasks((rows) => {
      const others = rows.filter((r) => !r.isLeaderSummary);
      const summary = rows.filter((r) => r.isLeaderSummary);
      return [...others, ...appended, ...summary];
    });

    setRunInputFieldsState(Array.from(mergedFieldSet).filter(Boolean));

    setMergeOpen(false);
    setError(null);
    if (details.length > 0) {
      // Soft confirmation — alert is annoying if many merges in a row,
      // but a tiny success line in the page-level error rail keeps
      // it visible without a popup.
      void alert(
        t("flowEditor.mergeModal.mergedSummary", {
          flowCount: details.length,
          taskCount: appended.length,
        }),
      );
    }
  }

  /** Guard the leader picker: if the candidate is currently set as the
   *  Owner of any non-summary task, refuse to switch (leader cannot
   *  double as a worker; this matches the server-side validator). */
  function tryChangeLeader(nextId: string) {
    const normalized = nextId.trim();
    if (!normalized) {
      setLeaderId("");
      return;
    }
    const conflicting = tasks.some(
      (r) =>
        !r.isLeaderSummary &&
        r.ownerId === normalized,
    );
    if (conflicting) {
      const agent =
        openclawOptions.find((a) => a.id === normalized) ??
        hermesOptions.find((a) => a.id === normalized);
      void alert(
        t("flowEditor.leaderInUseByTask", {
          name: agent ? `${agent.name} (${agent.id})` : normalized,
        }),
      );
      return; // keep leaderId untouched — select snaps back via controlled value
    }
    // Identity only: the leader's working directory (repo/branch) is a separate
    // block and is preserved across name changes.
    setLeaderId(normalized);
  }

  /** Commit a draft task from the create-mode modal, inserting it BEFORE
   *  the summary task so the summary stays pinned at the end. */
  function commitNewTask(row: TaskRow) {
    setTasks((rows) => {
      const rowForInsert = enforceOpenclawAutoMerge(
        applyOwnerBinding(row, normalizedOwnerBinding(row)),
      );
      const ownerId = rowForInsert.ownerId.trim();
      const baseRows = ownerId
        ? syncOwnerBindingAcrossSubtasks(rows, ownerId, rowForInsert).rows
        : rows;
      const summaryIdx = baseRows.findIndex((r) => r.isLeaderSummary);
      if (summaryIdx === -1) return [...baseRows, rowForInsert];
      return [
        ...baseRows.slice(0, summaryIdx),
        rowForInsert,
        ...baseRows.slice(summaryIdx),
      ];
    });
  }

  /** Apply an entire row replacement from edit-mode modal save. */
  function applyEditedRow(rowKey: string, replacement: TaskRow) {
    const before = tasks.find((r) => r.rowKey === rowKey)?.id.trim() || "";
    const after = replacement.id.trim();
    if (before && after && before !== after) {
      setSelectors((list) => list.map((s) => renameSelectorTask(s, before, after)));
    }
    setTasks((rows) => {
      const prev = rows.find((r) => r.rowKey === rowKey);
      const prevId = prev?.id.trim() || "";
      const nextId = replacement.id.trim();
      const renamed = prevId.length > 0 && nextId.length > 0 && prevId !== nextId;
      const normalizedReplacement = enforceOpenclawAutoMerge(
        applyOwnerBinding(
          replacement,
          normalizedOwnerBinding(replacement),
        ),
      );
      let nextRows = rows.map((r) =>
        r.rowKey === rowKey
          ? { ...normalizedReplacement, rowKey }
          : r,
      );
      const replacementOwnerId = normalizedReplacement.ownerId.trim();
      if (replacementOwnerId) {
        nextRows = syncOwnerBindingAcrossSubtasks(
          nextRows,
          replacementOwnerId,
          normalizedReplacement,
          rowKey,
        ).rows;
      }
      if (!renamed) return nextRows;
      return nextRows.map((nextRow) => {
        const mapped = nextRow.dependsOn.map((dep) => (dep === prevId ? nextId : dep));
        const deduped = Array.from(new Set(mapped));
        const same =
          deduped.length === nextRow.dependsOn.length
          && deduped.every((dep, idx) => dep === nextRow.dependsOn[idx]);
        if (same) return nextRow;
        return { ...nextRow, dependsOn: deduped };
      });
    });
  }

  function removeRow(rowKey: string) {
    const gone = tasks.find((r) => r.rowKey === rowKey);
    if (gone && !gone.isLeaderSummary && gone.id.trim()) {
      setSelectors((list) => list.map((s) => renameSelectorTask(s, gone.id.trim(), null)));
    }
    setTasks((rows) => {
      const target = rows.find((r) => r.rowKey === rowKey);
      if (!target || target.isLeaderSummary) return rows;
      const remaining = rows.filter((r) => r.rowKey !== rowKey);
      const removedId = target.id;
      return remaining.map((r) => ({
        ...r,
        dependsOn: removedId
          ? r.dependsOn.filter((d) => d !== removedId)
          : r.dependsOn,
      }));
    });
  }

  /**
   * Reorder non-summary tasks. The summary row pins to the end visually
   * and is excluded from the swap.
   */
  function moveRow(rowKey: string, dir: -1 | 1) {
    setTasks((rows) => {
      const nonSummary = rows.filter((r) => !r.isLeaderSummary);
      const summary = rows.filter((r) => r.isLeaderSummary);
      const i = nonSummary.findIndex((r) => r.rowKey === rowKey);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= nonSummary.length) return rows;
      const out = nonSummary.slice();
      [out[i], out[j]] = [out[j], out[i]];
      return [...out, ...summary];
    });
  }

  // ── submit --------------------------------------------------------

  function buildSavePayload(): FlowSavePayload {
    const spec = setDevMode(
      setEasyMode(
        rowsToSpec(
          enforceOpenclawAutoMergeAll(tasks),
          runInputFields,
          baseVariables,
          customOptions,
        ),
        easyMode,
      ),
      devMode,
    );
    return {
      name,
      description,
      cleanupTeamOnFinish: true,
      // Omitted when there is none, so a Flow without selectors saves exactly as before.
      spec: selectors.length ? { ...spec, selectors } : spec,
    };
  }

  /** Save a selector from its modal; whatever depended on the old outputs follows the new ones. */
  function saveSelector(drafted: FlowSelector) {
    const prev = selectors.find((s) => s.id === drafted.id);
    const prevOutputs = prev ? selectorOutputs(prev) : [];
    const next = drafted;
    const nextOutputs = selectorOutputs(next);
    const ownTasks = new Set(next.branches.flatMap((b) => b.taskIds));
    setTasks((rows) =>
      rows.map((r) => {
        const tid = r.id.trim();
        // A branch task keeps the upstreams the user chose for it (outside ones included).
        if (ownTasks.has(tid)) return r;
        if (prevOutputs.length < 2 || !prevOutputs.every((o) => r.dependsOn.includes(o))) return r;
        const kept = r.dependsOn.filter((d) => !prevOutputs.includes(d));
        return { ...r, dependsOn: [...kept, ...nextOutputs.filter((o) => !kept.includes(o))] };
      }),
    );
    setSelectors((list) => (prev ? list.map((s) => (s.id === next.id ? next : s)) : [...list, next]));
    setEditingSelector(null);
  }

  /** A selector goes with the tasks of its branches (the user confirmed that). */
  function removeSelector(selectorId: string) {
    const sel = selectors.find((s) => s.id === selectorId);
    const own = new Set((sel?.branches ?? []).flatMap((b) => b.taskIds));
    setSelectors((list) => list.filter((s) => s.id !== selectorId));
    setTasks((rows) =>
      rows
        .filter((r) => !own.has(r.id.trim()))
        .map((r) => (r.dependsOn.some((d) => own.has(d)) ? { ...r, dependsOn: r.dependsOn.filter((d) => !own.has(d)) } : r)),
    );
    setEditingSelector(null);
  }

  function warningText(warning: FlowSaveWarning): string {
    if (warning.code === "OPENCLAW_RUNTIME_NOT_RUNNING") {
      return t("flowEditor.saveWarnings.openclawRuntimeNotRunning");
    }
    return t("flowEditor.saveWarnings.generic", {
      message: warning.message || warning.code,
    });
  }

  function notifySaveWarnings(warnings: FlowSaveWarning[] | undefined) {
    if (!warnings || warnings.length === 0) return;
    const text = warnings.map((item) => warningText(item)).join("\n\n");
    void alert(text);
  }

  async function onDeleteFlow() {
    if (isNew || !id || deleting || submitting) return;
    const ok = await confirm(
      t("flowEditor.deleteFlowConfirm", {
        name: name.trim() || id,
      }),
      { danger: true, okText: t("flowEditor.deleteFlowOk") },
    );
    if (!ok) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteFlow(id);
      clearFlowEditorDraft();
      navigate("/flows");
    } catch (e) {
      const msg =
        e instanceof ApiError ? `${e.code}: ${e.message}` : String(e);
      setError(t("flowEditor.deleteError", { message: msg }));
    } finally {
      setDeleting(false);
    }
  }

  async function persistFlow(payload: FlowSavePayload): Promise<PersistFlowResult> {
    if (isNew) {
      return api.createFlow(payload);
    }
    return api.updateFlow(id!, { ...payload, version: version ?? 1 });
  }

  function extractRepoIssue(e: ApiError): RepoIssue | null {
    if (e.code !== "INVALID_REPO") return null;
    const details = e.details ?? {};
    const repo = String(details.repo ?? "").trim();
    if (!repo) return null;
    const aid = String(details.agent_id ?? details.agentId ?? "").trim();
    const rawReason = String(details.reason ?? "").trim();
    const reason: RepoIssueReason =
      rawReason === "path_not_found" ||
      rawReason === "not_directory" ||
      rawReason === "not_git_repo" ||
      rawReason === "no_initial_commit"
        ? rawReason
        : "unknown";
    return {
      agentId: aid || t("flowEditor.repoIssue.unknownAgent"),
      repo,
      reason,
    };
  }

  function repoIssueReasonText(issue: RepoIssue): string {
    if (issue.reason === "path_not_found") {
      return t("flowEditor.repoIssue.reasonPathMissing");
    }
    if (issue.reason === "not_directory") {
      return t("flowEditor.repoIssue.reasonNotDirectory");
    }
    if (issue.reason === "not_git_repo") {
      return t("flowEditor.repoIssue.reasonNotGitRepo");
    }
    if (issue.reason === "no_initial_commit") {
      return t("flowEditor.repoIssue.reasonNoInitialCommit");
    }
    return t("flowEditor.repoIssue.reasonUnknown");
  }

  async function createRepoAndRetrySave() {
    if (!repoIssue || !pendingSavePayload) return;
    setFixingRepo(true);
    setSubmitting(true);
    setError(null);
    try {
      await api.ensureGitRepo({
        path: repoIssue.repo,
        createDirIfMissing: true,
        initializeIfMissing: true,
        createInitialCommitIfMissing: true,
      });
      const result = await persistFlow(pendingSavePayload);
      setRepoIssue(null);
      setPendingSavePayload(null);
      notifySaveWarnings(result.warnings);
      clearFlowEditorDraft();
      navigate("/flows");
    } catch (e) {
      if (e instanceof ApiError) {
        const nextIssue = extractRepoIssue(e);
        if (nextIssue) {
          setRepoIssue(nextIssue);
          return;
        }
        setError(`${e.code}: ${e.message}`);
      } else {
        setError(String(e));
      }
    } finally {
      setFixingRepo(false);
      setSubmitting(false);
    }
  }

  function reselectRepoPath() {
    if (!repoIssue) return;
    setRepoIssue(null);
    setPendingSavePayload(null);
    setError(
      t("flowEditor.repoIssue.reselectHint", {
        agentId: repoIssue.agentId,
        repo: repoIssue.repo,
      }),
    );
  }

  /** P8 — verify every DISTINCT non-OpenClaw agent's repo exists (creating it on
   *  confirm) and that its target branch exists in that repo. Returns localized
   *  blocker messages (empty = all good). Reuses ensureRepoAndListBranches — the
   *  same util the inline repo fields use — so the client is authoritative for
   *  repo/branch existence (previously only field presence was checked here and
   *  existence was caught, partially, server-side). */
  async function checkAgentReposAndBranches(): Promise<string[]> {
    const blockers: string[] = [];
    const seen = new Set<string>();
    for (const r of tasks) {
      if (!isNonOpenclawKind(r.ownerKind)) continue;
      const ownerId = r.ownerId.trim();
      const repo = r.ownerRepo.trim();
      const branch = r.ownerTargetBranch.trim();
      // Presence is already gated by validate(); skip incomplete rows here.
      if (!ownerId || !repo || !branch) continue;
      const key = `${ownerId}\u001f${normalizeRepoPathForCompare(repo)}\u001f${branch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const out = await ensureRepoAndListBranches({
        repo,
        preserveBranch: branch,
        agentLabel: ownerId,
        confirmCreate: confirm,
        messages: repoBranchMessages(t),
      });
      if (!out.ok) {
        blockers.push(
          out.error || t("flowEditor.validation.agentRepoInvalid", { agentId: ownerId, repo }),
        );
        continue;
      }
      if (!out.result.branches.includes(branch)) {
        blockers.push(
          t("flowEditor.validation.agentBranchMissing", { agentId: ownerId, branch }),
        );
      }
    }
    return Array.from(new Set(blockers));
  }

  async function onSubmit() {
    setShowIssues(true);
    const detectedNow = await refreshOwnerKindsFast({ silent: true });
    const ownerKindsNow = mergeOwnerKindAvailability(
      detectedNow,
      usedOwnerKinds(tasks, leaderKind),
    );
    // Aggregate every unmet condition (Flow-level + per-task) so the
    // user sees the full punch-list at once. Dedupe so the same
    // per-row issue doesn't show twice when a task has multiple rule
    // violations sharing a message.
    const blockers: string[] = [];
    if (!name.trim()) {
      blockers.push(t("flowEditor.validation.nameRequired"));
    }
    if (!description.trim()) {
      blockers.push(t("flowEditor.validation.goalRequired"));
    }
    if (!leaderId.trim()) {
      blockers.push(t("flowEditor.validation.pickLeader"));
    }
    const leaderKindIssue = leaderKindIssueText(leaderKind, ownerKindsNow);
    if (leaderKindIssue) blockers.push(leaderKindIssue);
    for (const row of tasks) {
      const issue = taskOwnerKindIssueText(row, ownerKindsNow);
      if (issue) blockers.push(issue);
    }
    for (const issue of issues) blockers.push(issue.message);
    const uniqBlockers = Array.from(new Set(blockers));

    if (uniqBlockers.length > 0) {
      setSaveBlockers(uniqBlockers);
      setError(null);
      // Scroll back to the error rail so the user actually notices it
      // — without this the rail can be off-screen below a long task
      // list when the Save button is at the page header.
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }
    setSaveBlockers(null);
    setError(null);
    setRepoIssue(null);
    setPendingSavePayload(null);
    setSubmitting(true);
    // P8 — repo + branch existence for every agent before we POST.
    const existenceBlockers = await checkAgentReposAndBranches();
    if (existenceBlockers.length > 0) {
      setSaveBlockers(existenceBlockers);
      setSubmitting(false);
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }
    try {
      const payload = buildSavePayload();
      const result = await persistFlow(payload);
      notifySaveWarnings(result.warnings);
      // Saving always returns the user to the Flow list (per UX spec).
      clearFlowEditorDraft();
      navigate("/flows");
    } catch (e) {
      if (e instanceof ApiError) {
        const issue = extractRepoIssue(e);
        if (issue) {
          setRepoIssue(issue);
          setPendingSavePayload(buildSavePayload());
          return;
        }
        setError(`${e.code}: ${e.message}`);
      } else {
        setError(String(e));
      }
    } finally {
      setSubmitting(false);
    }
  }

  // ── decompose ----------------------------------------------------

  async function validateLeaderRepoAndBranchForDecompose(): Promise<boolean> {
    if (!isNonOpenclawKind(leaderKind)) return true;
    const repo = leaderRepo.trim();
    if (!repo) {
      setError(t("flowEditor.decompose.leaderRepoRequired"));
      return false;
    }
    commitLeaderRepoCheck(repo);
    const branchBeforeCheck = leaderTargetBranch;
    const out = await ensureRepoAndListBranches({
      repo,
      preserveBranch: branchBeforeCheck,
      agentLabel: leaderId.trim() || t("flowEditor.repoIssue.unknownAgent"),
      confirmCreate: confirm,
      messages: repoBranchMessages(t),
    });
    if (!out.ok) {
      if (out.invalidPath) {
        void alert(out.error);
      } else if (out.error) {
        setError(out.error);
      }
      return false;
    }
    setLeaderBranchOptions(out.result.branches);
    setLeaderBranchEditable(out.result.editable);
    if (out.result.path && out.result.path !== leaderRepo) {
      setLeaderRepo(out.result.path);
    }
    const branch = leaderTargetBranch.trim();
    if (!branch) {
      setError(t("flowEditor.validation.claudeTargetBranchRequired"));
      return false;
    }
    if (!out.result.branches.includes(branch)) {
      setError(t("flowEditor.taskBranchCheck.notFound"));
      return false;
    }
    return true;
  }

  async function openDecompose() {
    if (!description.trim()) {
      setError(t("flowEditor.validation.goalRequired"));
      return;
    }
    if (!leaderId.trim()) {
      setError(t("flowEditor.validation.pickLeader"));
      return;
    }
    const detectedNow = await refreshOwnerKindsFast({ silent: true });
    const ownerKindsNow = mergeOwnerKindAvailability(
      detectedNow,
      usedOwnerKinds(tasks, leaderKind),
    );
    const kindIssue = leaderKindIssueText(leaderKind, ownerKindsNow);
    if (kindIssue) {
      setError(kindIssue);
      return;
    }
    if (leaderKind === "openclaw") {
      if (openclawOptions.length === 0) {
        setError(t("flowEditor.decompose.leaderEmpty"));
        return;
      }
      if (!openclawOptions.some((a) => a.id === leaderId.trim())) {
        setError(t("flowEditor.validation.pickLeader"));
        return;
      }
    } else {
      const repoReady = await validateLeaderRepoAndBranchForDecompose();
      if (!repoReady) return;
    }
    setError(null);
    setDecomposeOpen(true);
  }

  async function onPickLeaderRepo() {
    snapshotLeaderRepoBeforeEdit();
    setLeaderPickingRepo(true);
    try {
      const picked = await pickDirectoryHybrid(t, {
        title: t("flowEditor.taskFields.pickDirTitle"),
        initialPath: leaderRepo || undefined,
      });
      if (picked) {
        setLeaderRepo(picked);
        setLeaderBranchOptions([]);
        setLeaderBranchEditable(false);
        commitLeaderRepoCheck(picked);
      }
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? e.message
          : e instanceof Error
          ? e.message
          : String(e);
      void alert(t("flowEditor.pickDirFailed", { message: msg }));
    } finally {
      setLeaderPickingRepo(false);
    }
  }

  async function onOpenLeaderRepo() {
    const target = leaderRepo.trim();
    if (!target) return;
    try {
      await openDirectoryHybrid(t, {
        path: target,
        title: t("flowEditor.leaderRepoLabel"),
      });
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? e.message
          : e instanceof Error
          ? e.message
          : String(e);
      void alert(t("flowEditor.taskFields.openDirFailed", { message: msg }));
    }
  }

  // ── render --------------------------------------------------------

  return (
    <SelectorsContext.Provider value={selectors}>
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-ink-900">
            {isNew ? t("flowEditor.titleNew") : t("flowEditor.titleEdit")}
          </h1>
          {!isNew && id && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-500">
              <span>{t("flowEditor.flowIdLabel")}</span>
              <code className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-ink-800">
                {id}
              </code>
              <button
                type="button"
                className="btn-outline !px-2 !py-0.5 text-xs"
                onClick={() => {
                  void (async () => {
                    try {
                      const info = await api.remoteCallInfo(id);
                      // Omit baseUrl from the paste blob — origin operator
                      // types the reachable URL on the subtask form.
                      const { baseUrl: _omitBaseUrl, ...paste } = info;
                      await navigator.clipboard.writeText(
                        JSON.stringify(paste, null, 2),
                      );
                      alert(t("flowEditor.remoteCallInfoCopied"), {
                        title: t("flowEditor.remoteCallInfoTitle"),
                      });
                    } catch (e) {
                      alert(
                        e instanceof ApiError ? e.message : String(e),
                        { title: t("flowEditor.remoteCallInfoTitle") },
                      );
                    }
                  })();
                }}
                title={t("flowEditor.remoteCallInfoCopy")}
              >
                {t("flowEditor.remoteCallInfoCopy")}
              </button>
            </div>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          {!isNew && id && (
            <button
              type="button"
              className="btn-outline"
              onClick={() => {
                void (async () => {
                  const ok = await confirm(
                    t("flowEditor.exportFlowConfirm", {
                      file: `${(name.trim() || id).replace(/[\\/:*?"<>|]+/g, "_")}.json`,
                    }),
                    {
                      title: t("flowEditor.exportFlowConfirmTitle"),
                      okText: t("flowEditor.exportFlowConfirmOk"),
                    },
                  );
                  if (!ok) return;
                  try {
                    await downloadFlowExport(id, name);
                  } catch (e) {
                    setError(
                      t("flowEditor.exportFlowFailed", {
                        message: e instanceof ApiError ? e.message : String(e),
                      }),
                    );
                  }
                })();
              }}
              disabled={submitting || deleting}
              title={t("flowEditor.exportFlowTitle")}
            >
              {t("flowEditor.exportFlow")}
            </button>
          )}
          <button
            className="btn-outline"
            onClick={() => {
              // Cancel discards the in-progress edits: drop the persisted draft
              // so returning to the editor shows the saved server state, not the
              // abandoned changes.
              clearFlowEditorDraft();
              navigate("/flows");
            }}
            disabled={submitting || deleting}
          >
            {t("common.cancel")}
          </button>
          <button
            className="btn-primary"
            onClick={onSubmit}
            disabled={submitting || deleting}
          >
            {submitting ? t("flowEditor.saving") : t("flowEditor.save")}
          </button>
        </div>
      </div>

      {saveBlockers && saveBlockers.length > 0 && (
        <ErrorBox>
          <div className="font-medium mb-1">
            {t("flowEditor.validation.saveBlockedTitle")}
          </div>
          <ul className="list-disc pl-5 space-y-0.5">
            {saveBlockers.map((msg, i) => (
              <li key={i}>{msg}</li>
            ))}
          </ul>
        </ErrorBox>
      )}
      {error && <ErrorBox>{error}</ErrorBox>}

      <Card>
        <CardTitle>{t("flowEditor.flowBasics")}</CardTitle>
        <div className="mb-2 flex items-center justify-between rounded-lg border border-emerald-100/90 bg-emerald-50/60 px-3 py-2">
          <div className="pr-3">
            <div className="text-sm font-medium text-ink-800">{t("flowEditor.easyMode")}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={easyMode}
            onClick={() => {
              const next = !easyMode;
              setEasyModeState(next);
              // Mutually exclusive with developer mode.
              if (next) {
                setDevModeState(false);
                setEasyModeNoticeOpen(true);
              }
            }}
            className={cn(
              "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors",
              easyMode ? "bg-emerald-500" : "bg-ink-300",
            )}
          >
            <span
              className={cn(
                "inline-block h-5 w-5 transform rounded-full bg-surface shadow transition-transform",
                easyMode ? "translate-x-5" : "translate-x-1",
              )}
            />
          </button>
        </div>
        <div className="mb-4 flex items-center justify-between rounded-lg border border-purple-100/90 bg-purple-50/60 px-3 py-2">
          <div className="pr-3">
            <div className="text-sm font-medium text-ink-800">{t("flowEditor.devMode")}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={devMode}
            onClick={() => {
              const next = !devMode;
              setDevModeState(next);
              // Mutually exclusive with easy mode.
              if (next) {
                setEasyModeState(false);
                setDevModeNoticeOpen(true);
              }
            }}
            className={cn(
              "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors",
              devMode ? "bg-purple-500" : "bg-ink-300",
            )}
          >
            <span
              className={cn(
                "inline-block h-5 w-5 transform rounded-full bg-surface shadow transition-transform",
                devMode ? "translate-x-5" : "translate-x-1",
              )}
            />
          </button>
        </div>
        <Modal
          open={easyModeNoticeOpen}
          onClose={() => setEasyModeNoticeOpen(false)}
          title={t("flowEditor.easyMode")}
        >
          <p className="whitespace-pre-line text-sm text-ink-700">
            {t("flowEditor.easyModeNotice")}
          </p>
          <div className="mt-4 flex justify-end">
            <button className="btn btn-primary" onClick={() => setEasyModeNoticeOpen(false)}>
              {t("flowEditor.easyModeAck")}
            </button>
          </div>
        </Modal>
        <Modal
          open={devModeNoticeOpen}
          onClose={() => setDevModeNoticeOpen(false)}
          title={t("flowEditor.devMode")}
        >
          <p className="whitespace-pre-line text-sm text-ink-700">
            {t("flowEditor.devModeNotice")}
          </p>
          <div className="mt-4 flex justify-end">
            <button className="btn btn-primary" onClick={() => setDevModeNoticeOpen(false)}>
              {t("flowEditor.devModeAck")}
            </button>
          </div>
        </Modal>
        <div className="grid grid-cols-1 gap-4">
          <div>
            <label className="label">{t("flowEditor.flowName")} *</label>
            <input
              className="input"
              value={name}
              placeholder={t("flowEditor.namePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="label">{t("flowEditor.overallGoal")} *</label>
            <textarea
              className="textarea h-24"
              value={description}
              placeholder={t("flowEditor.descriptionPlaceholder")}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <label className="label mb-0">{t("flowEditor.leader")} *</label>
              <button
                type="button"
                className="btn-outline whitespace-nowrap"
                onClick={openDecompose}
                title={decomposeDisabledReason || t("flowEditor.decompose.hint")}
                disabled={!!decomposeDisabledReason}
              >
                <ChatIcon className="h-4 w-4 text-brandicon" />
                {t("flowEditor.aiDecompose")}
              </button>
            </div>
            {/* The leader always runs locally, so there is no owner-source
                picker here — only the platform and the agent name. */}
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              <div>
                <label className="label">{t("flowEditor.leaderKindLabel")}</label>
                <select
                  className="select"
                  value={leaderKind || ""}
                  onFocus={() => {
                    void refreshOwnerKindsFast({ silent: true });
                  }}
                  onMouseDown={() => {
                    void refreshOwnerKindsFast({ silent: true });
                  }}
                  onChange={(e) => {
                    const nextKind = e.target.value as OwnerKindDraft;
                    const nextLeaderId = ownerIdAfterPlatformChange({
                      previousKind: leaderKind,
                      nextKind,
                      ownerId: leaderId,
                      openclawOptions,
                      hermesOptions,
                    });
                    setLeaderKind(nextKind);
                    setLeaderId(nextLeaderId);
                  }}
                >
                  <option value="">{t("flowEditor.taskFields.ownerKindPlaceholder")}</option>
                  {localOwnerKinds.map((k) => (
                    <option key={k} value={k}>
                      {ownerKindLabel(k, (key) => t(key))}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">{t("flowEditor.leaderAgentLabel")}</label>
                {!isOwnerKind(leaderKind) ? (
                  <input
                    className="input"
                    value={leaderId}
                    placeholder={t("flowEditor.taskFields.pickOwnerKindFirst")}
                    onChange={(e) => tryChangeLeader(e.target.value)}
                    disabled
                  />
                ) : leaderKind === "openclaw" ? (
                  // OpenClaw has no ad-hoc agents — pick a registered one.
                  <select
                    className="select"
                    value={leaderId}
                    onChange={(e) => tryChangeLeader(e.target.value)}
                  >
                    <option value="">{t("flowEditor.leaderPlaceholder")}</option>
                    {leaderId && !openclawOptions.some((a) => a.id === leaderId) && (
                      <option value={leaderId}>{leaderId}</option>
                    )}
                    {openclawOptions.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.id})
                      </option>
                    ))}
                  </select>
                ) : (
                  // Free-type a new agent name, or pick a registered one of
                  // this platform. In-flow worker agents are deliberately NOT
                  // offered: the leader owns only the summary task.
                  <AgentCombobox
                    value={leaderId}
                    options={
                      isNonOpenclawKind(leaderKind)
                        ? agentPickOptions(leaderKind, tasks, hermesOptions, {
                            includeFlowAgents: false,
                          })
                        : []
                    }
                    placeholder={t("flowEditor.taskFields.leaderNewAgentPlaceholder")}
                    onType={(text) => setLeaderId(text)}
                    onPick={(sel) => tryChangeLeader(sel.id)}
                  />
                )}
              </div>
            </div>
            {!isOpenclawKind(leaderKind) && (
              <div className="mt-2 grid gap-2 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
                <div>
                  <label className="label">{t("flowEditor.leaderRepoLabel")}</label>
                  <div className="flex gap-2">
                    <input
                      className="input flex-1"
                      value={leaderRepo}
                      placeholder={t("flowEditor.taskFields.claudeRepoPlaceholder")}
                      onChange={(e) => {
                        setLeaderRepo(e.target.value);
                        setLeaderBranchOptions([]);
                        setLeaderBranchEditable(false);
                      }}
                      onFocus={snapshotLeaderRepoBeforeEdit}
                      onBlur={(e) => commitLeaderRepoCheck(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn-outline whitespace-nowrap"
                      onClick={() => void onPickLeaderRepo()}
                      disabled={leaderPickingRepo}
                    >
                      {t("flowEditor.taskFields.pickDirButton")}
                    </button>
                    <button
                      type="button"
                      className="btn-outline whitespace-nowrap"
                      onClick={() => void onOpenLeaderRepo()}
                      disabled={!leaderRepo.trim()}
                    >
                      {t("flowEditor.taskFields.openDirButton")}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="label">{t("flowEditor.leaderTargetBranchLabel")}</label>
                  <select
                    className="select"
                    value={leaderTargetBranch}
                    disabled={!leaderBranchEditable || leaderBranchLoading || !leaderRepo.trim()}
                    onChange={(e) => setLeaderTargetBranch(e.target.value)}
                  >
                {!leaderTargetBranch && (
                  <option value="">
                    {t("flowEditor.taskFields.pickBranch")}
                  </option>
                )}
                {leaderTargetBranch &&
                  !leaderBranchOptions.includes(leaderTargetBranch) && (
                  <option value={leaderTargetBranch}>{leaderTargetBranch}</option>
                )}
                {leaderBranchOptions.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  {leaderBranchEditable && (
                    <div className="text-xs text-ink-500 mt-1">
                      {t("flowEditor.taskBranchCheck.editableHint")}
                    </div>
                  )}
                </div>
              </div>
            )}
            <div className="text-xs text-ink-500 mt-1">
              {t("flowEditor.leaderHint")}
            </div>
            {decomposeDisabledReason && (
              <div className="text-xs text-rose-700 mt-1">
                {decomposeDisabledReason}
              </div>
            )}
          </div>
        </div>
      </Card>

      <Card>
        <CardTitle>{t("flowEditor.runInputRequirement")}</CardTitle>
        <div className="text-xs text-ink-500">
          {t("flowEditor.runInputRequirementHint")}
        </div>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="btn-outline whitespace-nowrap"
            onClick={() => addRunInputField(runInputFieldDraft)}
          >
            {t("flowEditor.runInputRequirementAdd")}
          </button>
          <input
            className="input flex-1"
            value={runInputFieldDraft}
            placeholder={t("flowEditor.runInputRequirementPlaceholder")}
            onChange={(e) => {
              setRunInputFieldDraft(e.target.value);
              if (runInputFieldError) setRunInputFieldError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addRunInputField(runInputFieldDraft);
              }
            }}
          />
        </div>
        {runInputFieldError && (
          <div className="mt-1 text-xs text-rose-700">{runInputFieldError}</div>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          {runInputFields.length === 0 ? (
            <span className="text-xs text-ink-400">
              {t("flowEditor.runInputRequirementEmpty")}
            </span>
          ) : (
            runInputFields.map((field) => (
              <button
                key={field}
                type="button"
                className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-800 hover:bg-blue-100"
                onClick={() => removeRunInputField(field)}
                title={t("flowEditor.runInputRequirementRemove")}
              >
                <span>{field}</span>
                <span aria-hidden>×</span>
              </button>
            ))
          )}
        </div>
      </Card>

      <Card>
        <CardTitle
          right={
            <div className="flex items-center gap-2">
              <button
                className="btn-outline"
                onClick={openMerge}
                disabled={!leaderId.trim()}
                title={!leaderId.trim() ? t("flowEditor.mergePickLeaderFirst") : undefined}
              >
                {t("flowEditor.mergeFlows")}
              </button>
              <button
                className="btn-outline"
                onClick={() =>
                  setEditingSelector({
                    id: newSelectorId([...selectors.map((s) => s.id), ...tasks.map((r) => r.id.trim())]),
                    name: "",
                    mode: "ai",
                    dependsOn: [],
                    branches: [
                      { id: "branch-1", name: "", condition: "", taskIds: [], outputTaskId: "" },
                      { id: "branch-2", name: "", condition: "", taskIds: [], outputTaskId: "" },
                    ],
                  })
                }
                disabled={!leaderId.trim() || tasks.filter((r) => !r.isLeaderSummary).length < 2}
                title={t("flowEditor.selectors.addHint")}
              >
                {t("flowEditor.selectors.add")}
              </button>
              <button
                className="btn-primary"
                onClick={openNewTask}
                disabled={!leaderId.trim()}
                title={!leaderId.trim() ? t("flowEditor.pickLeaderFirst") : undefined}
              >
                {t("flowEditor.addTask")}
              </button>
            </div>
          }
        >
          {t("flowEditor.tasks")}
        </CardTitle>

        <div className="text-sm text-ink-600 mb-3">
          {t("flowEditor.tasksHint")}
        </div>

        {showIssues && globalIssues.length > 0 && (
          <ErrorBox>
            <div className="space-y-1">
              {globalIssues.map((msg) => (
                <div key={msg}>{msg}</div>
              ))}
            </div>
          </ErrorBox>
        )}

        {orderedTasks.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-ink-500 border border-dashed border-ink-200 rounded-md">
            {t("flowEditor.emptyTasks")}
          </div>
        ) : (
          <div className="flex flex-col gap-4 lg:flex-row lg:items-stretch lg:gap-4">
            <div className="min-w-0 w-full divide-y divide-ink-100 border border-ink-200 rounded-md lg:flex-[3]">
              {orderedTasks.map((row) => {
                const issue = issues.find((i) => i.rowKey === row.rowKey)?.message;
                const violatesLeader =
                  leaderKey !== null &&
                  ownerKey(row) === leaderKey &&
                  !row.isLeaderSummary;
                const summaryMissingDeps =
                  row.isLeaderSummary && row.dependsOn.length === 0;
                const nonSummaryIdx = orderedTasks
                  .filter((r) => !r.isLeaderSummary)
                  .findIndex((r) => r.rowKey === row.rowKey);
                const nonSummaryTotal = orderedTasks.filter(
                  (r) => !r.isLeaderSummary,
                ).length;
                return (
                  <TaskListRow
                    key={row.rowKey}
                    row={row}
                    allTasks={tasks}
                    issue={showIssues ? issue : undefined}
                    violatesLeader={showIssues && violatesLeader}
                    summaryMissingDeps={showIssues && summaryMissingDeps}
                    canMoveUp={!row.isLeaderSummary && nonSummaryIdx > 0}
                    canMoveDown={
                      !row.isLeaderSummary && nonSummaryIdx < nonSummaryTotal - 1
                    }
                    onEdit={() =>
                      setEditing({ mode: "edit", rowKey: row.rowKey })
                    }
                    onRemove={async () => {
                      const ok = await confirm(
                        t("flowEditor.removeTaskConfirm", {
                          name: row.subject || row.id || row.rowKey,
                        }),
                        { danger: true, okText: t("flowEditor.delete") },
                      );
                      if (!ok) return;
                      removeRow(row.rowKey);
                    }}
                    onToggleCheckpoint={() =>
                      setTasks((prev) =>
                        prev.map((item) =>
                          item.rowKey === row.rowKey && !item.isLeaderSummary
                            ? {
                              ...item,
                              requiresHumanCheckpoint: !item.requiresHumanCheckpoint,
                            }
                            : item,
                        ),
                      )}
                    devMode={devMode}
                    onSetAutoMerge={(enabled) => {
                      if (row.ownerKind === "openclaw") return;
                      const targetOwner = ownerKey(row);
                      let syncedOthers = 0;
                      let changedAny = false;
                      const nextTasks = tasks.map((item) => {
                        if (row.isLeaderSummary) {
                          if (item.rowKey !== row.rowKey) return item;
                          if (item.autoMerge === enabled) return item;
                          changedAny = true;
                          // 与提交PR完全独立:只改合入开关,不动 submitPr。
                          return { ...item, autoMerge: enabled };
                        }
                        if (item.isLeaderSummary || ownerKey(item) !== targetOwner) {
                          return item;
                        }
                        if (item.autoMerge === enabled) {
                          return item;
                        }
                        changedAny = true;
                        if (item.rowKey !== row.rowKey) syncedOthers += 1;
                        return { ...item, autoMerge: enabled };
                      });
                      if (changedAny) setTasks(nextTasks);
                      if (syncedOthers > 0) showAutoMergeSyncNotice();
                    }}
                    onSetSubmitPr={(enabled) => {
                      if (row.ownerKind === "openclaw") return;
                      // 提交PR是子任务级开关:不跨行联动,也不影响合入开关。
                      setTasks((prev) =>
                        prev.map((item) =>
                          item.rowKey === row.rowKey
                            ? { ...item, submitPr: enabled }
                            : item,
                        ),
                      );
                    }}
                    onMove={(dir) => moveRow(row.rowKey, dir)}
                  />
                );
              })}
            </div>
            <DependencyGraph tasks={tasks} />
          </div>
        )}
        {selectors.length > 0 && (
          <SelectorList
            selectors={selectors}
            tasks={tasks}
            onEdit={(sel) => setEditingSelector(sel)}
          />
        )}
      </Card>
      {editingSelector && (
        <SelectorEditModal
          initial={editingSelector}
          isNew={!selectors.some((s) => s.id === editingSelector.id)}
          selectors={selectors}
          tasks={tasks}
          onCancel={() => setEditingSelector(null)}
          onSave={saveSelector}
          onRemove={async () => {
            const ok = await confirm(
              t("flowEditor.selectors.removeConfirm", {
                name: editingSelector.name || editingSelector.id,
                count: new Set(editingSelector.branches.flatMap((b) => b.taskIds)).size,
              }),
              { danger: true, okText: t("flowEditor.delete") },
            );
            if (ok) removeSelector(editingSelector.id);
          }}
        />
      )}

      {!isNew && id && (
        <div className="border-t border-ink-100 pt-4">
          <button
            type="button"
            className="btn-danger"
            onClick={() => void onDeleteFlow()}
            disabled={submitting || deleting}
          >
            {deleting ? t("flowEditor.deleting") : t("flowEditor.deleteFlow")}
          </button>
        </div>
      )}

      {autoMergeSyncNoticeOpen && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center">
          <div className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700 shadow-card">
            {t("flowEditor.taskFields.autoMergeSyncedNotice")}
          </div>
        </div>
      )}

      {mergeOpen && (
        <MergeFlowsModal
          currentFlowId={isNew ? null : id!}
          leaderId={leaderId.trim()}
          onCancel={() => setMergeOpen(false)}
          onMerge={applyMerge}
        />
      )}

      {repoIssue && (
        <Modal
          open={true}
          onClose={reselectRepoPath}
          title={t("flowEditor.repoIssue.title")}
          dismissible={!fixingRepo}
          width="max-w-2xl"
        >
          <div className="space-y-3">
            <div className="text-sm text-ink-700">
              {t("flowEditor.repoIssue.description", {
                agentId: repoIssue.agentId,
              })}
            </div>
            <div className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2">
              <div className="text-xs text-ink-500">
                {t("flowEditor.repoIssue.repoPathLabel")}
              </div>
              <div className="text-sm font-mono break-all text-ink-900">
                {repoIssue.repo}
              </div>
            </div>
            <div className="text-sm text-rose-700">
              {repoIssueReasonText(repoIssue)}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                className="btn-outline"
                onClick={reselectRepoPath}
                disabled={fixingRepo}
              >
                {t("flowEditor.repoIssue.reselectAction")}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={createRepoAndRetrySave}
                disabled={fixingRepo}
              >
                {fixingRepo
                  ? t("flowEditor.repoIssue.creatingAction")
                  : t("flowEditor.repoIssue.createAction")}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {editing && editingRow && (
        <TaskEditModal
          mode={editing.mode}
          initialRow={editingRow}
          tasks={tasks}
          devMode={devMode}
          openclawOptions={openclawOptions}
          hermesOptions={hermesOptions}
          localOwnerKinds={localOwnerKinds}
          openclawIds={openclawIds}
          hermesIds={hermesIds}
          customIds={customIds}
          validationMessages={validationMessages}
          leaderKind={leaderKind}
          leaderId={leaderId.trim()}
          leaderRepo={leaderRepo.trim()}
          leaderTargetBranch={leaderTargetBranch.trim()}
          runInputFields={runInputFields}
          onRefreshOwnerKinds={() => refreshOwnerKindsFast({ silent: true })}
          onSave={(row) => {
            if (editing.mode === "create") commitNewTask(row);
            else if (editing.mode === "edit")
              applyEditedRow(editing.rowKey, row);
            setEditing(null);
          }}
          onCancel={() => setEditing(null)}
        />
      )}

      <DecomposeModal
        open={decomposeOpen}
        goal={description}
        leaderKind={leaderKind}
        leaderId={leaderId.trim()}
        leaderRepo={leaderRepo.trim()}
        leaderTargetBranch={leaderTargetBranch.trim()}
        existingRows={tasks}
        openclawAgents={openclawOptions}
        onCancellingChange={setDecomposeCancelling}
        onClose={() => {
          setDecomposeOpen(false);
          setDecomposeCancelling(false);
        }}
        onApply={(proposal) => {
          const rows = keepDerivedFlowsById(
            proposalToRows(proposal, openclawOptions, hermesOptions, {
              id: leaderId.trim(),
              kind: leaderKind,
              repo: leaderRepo.trim(),
              targetBranch: leaderTargetBranch.trim(),
            }),
            tasks,
          );
          const binding = summaryLeaderBinding(rows);
          if (binding) {
            if (binding.repo) {
              setLeaderRepo(binding.repo);
              commitLeaderRepoCheck(binding.repo);
            }
            if (binding.targetBranch) {
              setLeaderTargetBranch(binding.targetBranch);
            }
          }
          setTasks(rows);
          // Selectors are kept (the AI never writes them); references to tasks
          // it removed are dropped, and the save check asks for any fix needed.
          setSelectors((list) => pruneSelectors(list, new Set(rows.map((r) => r.id.trim()))));
          setDecomposeOpen(false);
        }}
      />
    </div>
    </SelectorsContext.Provider>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Compact list row
// ──────────────────────────────────────────────────────────────────────


function TaskListRow({
  row,
  allTasks,
  issue,
  violatesLeader,
  summaryMissingDeps,
  canMoveUp,
  canMoveDown,
  onEdit,
  onRemove,
  onToggleCheckpoint,
  devMode,
  onSetAutoMerge,
  onSetSubmitPr,
  onMove,
}: {
  row: TaskRow;
  allTasks: TaskRow[];
  issue?: string;
  violatesLeader: boolean;
  summaryMissingDeps: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onToggleCheckpoint: () => void;
  devMode: boolean;
  onSetAutoMerge: (enabled: boolean) => void;
  onSetSubmitPr: (enabled: boolean) => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  const isSummary = row.isLeaderSummary;
  const hasIssue = !!issue || violatesLeader || summaryMissingDeps;
  // Auto-generated task ids look like `task-abc12345` and mean nothing to
  // the user — render the dependent task's subject instead.
  const selectors = useContext(SelectorsContext);
  const home = branchOf(selectors).get(row.id.trim());
  const subjectForId = (id: string) => {
    if (isSelectorDep(id)) {
      const sel = selectors.find((s) => selectorDepId(s.id) === id);
      return `⑂ ${sel?.name || sel?.id || id}`;
    }
    const dep = allTasks.find((r) => r.id === id);
    return dep?.subject.trim() || dep?.id || id;
  };
  const shownDeps = collapseSelectorDeps(row.dependsOn, selectors, home?.[0].id);
  return (
    <div
      className={cn(
        "px-4 py-3 transition-colors",
        hasIssue ? "bg-rose-50" : "hover:bg-ink-50/60",
      )}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 overflow-x-auto overscroll-x-contain touch-pan-x">
          <div className="w-max pr-1 space-y-1">
            <div className="flex items-center gap-2 flex-nowrap">
              <button
                type="button"
                className="text-sm font-medium text-ink-900 whitespace-nowrap text-left hover:text-brand-700 hover:underline"
                onClick={onEdit}
                title={t("flowEditor.edit")}
              >
                {row.subject.trim() || t("flowEditor.rowUntitled")}
              </button>
              {isSummary && (
                <span className="pill-brand shrink-0 whitespace-nowrap">
                  ⭐ {t("flowEditor.summaryTaskBadge")}
                </span>
              )}
              {home && (
                <span className="pill-default shrink-0 whitespace-nowrap" title={t("flowEditor.selectors.rowBadgeHint")}>
                  ⑂ {home[0].name || home[0].id} · {home[1].name || home[1].id}
                </span>
              )}
              {home && home[1].outputTaskId === row.id.trim() && (
                <span className="shrink-0 whitespace-nowrap rounded-full bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-800 ring-1 ring-orange-300">
                  {t("flowEditor.selectors.outputShort")}
                </span>
              )}
              {!isSummary && row.requiresHumanCheckpoint && (
                <span className="pill-warning shrink-0 whitespace-nowrap">
                  ⛳ {t("flowEditor.taskFields.requiresHumanCheckpointEnabledShort")}
                </span>
              )}
              {devMode && row.ownerKind !== "external" && (() => {
                // External nodes own no worktree/branch — there is nothing to
                // merge, so the auto-merge switch never renders for them.
                const ownerIsOpenclaw = row.ownerKind === "openclaw";
                // OpenClaw is forced to auto-merge regardless of stored value.
                const autoMergeOn = ownerIsOpenclaw || row.autoMerge;
                return (
                  <span className="inline-flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoMergeOn}
                      aria-label={t("flowEditor.taskFields.autoMergeEnabledShort")}
                      disabled={ownerIsOpenclaw}
                      title={
                        ownerIsOpenclaw
                          ? t("flowEditor.taskFields.autoMergeOpenclawLocked")
                          : undefined
                      }
                      className={cn(
                        "relative inline-flex h-5 w-9 items-center rounded-full transition-colors",
                        autoMergeOn ? "bg-purple-500" : "bg-ink-300",
                        ownerIsOpenclaw && "cursor-not-allowed opacity-80",
                      )}
                      onClick={
                        ownerIsOpenclaw
                          ? undefined
                          : () => onSetAutoMerge(!row.autoMerge)
                      }
                    >
                      <span
                        className={cn(
                          "inline-block h-4 w-4 transform rounded-full bg-surface shadow transition-transform",
                          autoMergeOn ? "translate-x-4" : "translate-x-0.5",
                        )}
                      />
                    </button>
                    <span
                      className={cn(
                        "text-xs font-semibold whitespace-nowrap",
                        autoMergeOn ? "text-purple-700" : "text-ink-500",
                      )}
                    >
                      {autoMergeOn
                        ? t("flowEditor.taskFields.autoMergeEnabledShort")
                        : t("flowEditor.taskFields.autoMergeDisabledShort")}
                    </span>
                  </span>
                );
              })()}
              {devMode && row.ownerKind !== "external" && row.ownerKind !== "openclaw" && (
                // “提交PR”开关:子任务级、与自动合入完全独立(双开=本地合入+远端PR);
                // OpenClaw 固定自动合入不提供。
                <span className="inline-flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={row.submitPr}
                    aria-label={t("flowEditor.taskFields.submitPrShort")}
                    title={t("flowEditor.taskFields.submitPrHint")}
                    className={cn(
                      "relative inline-flex h-5 w-9 items-center rounded-full transition-colors",
                      row.submitPr ? "bg-blue-500" : "bg-ink-300",
                    )}
                    onClick={() => onSetSubmitPr(!row.submitPr)}
                  >
                    <span
                      className={cn(
                        "inline-block h-4 w-4 transform rounded-full bg-surface shadow transition-transform",
                        row.submitPr ? "translate-x-4" : "translate-x-0.5",
                      )}
                    />
                  </button>
                  <span
                    className={cn(
                      "text-xs font-semibold whitespace-nowrap",
                      row.submitPr ? "text-blue-700" : "text-ink-500",
                    )}
                  >
                    {t("flowEditor.taskFields.submitPrShort")}
                  </span>
                </span>
              )}
              {!isSummary && (
                <button
                  type="button"
                  className={cn(
                    "shrink-0 rounded-md border px-2.5 py-1 text-xs font-semibold transition",
                    row.requiresHumanCheckpoint
                      ? "border-amber-500 bg-amber-500 text-white shadow-[0_10px_18px_-10px_rgba(217,119,6,0.85)] hover:bg-amber-600"
                      : "border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-100",
                  )}
                  onClick={onToggleCheckpoint}
                >
                  {row.requiresHumanCheckpoint
                    ? t("flowEditor.taskFields.requiresHumanCheckpointDisableAction")
                    : t("flowEditor.taskFields.requiresHumanCheckpointEnableAction")}
                </button>
              )}
            </div>
            <div className="text-xs text-ink-500 whitespace-nowrap">
              <span>
                {t("flowEditor.rowOwner")}:{" "}
                <span className="font-mono">{row.ownerId || "—"}</span>{" "}
                <span className="pill-default align-middle">
                  {ownerKindLabel(row.ownerKind, t, row.externalChannel)}
                </span>
              </span>
              <span className="mx-2">·</span>
              <span>
                {t("flowEditor.rowDependsOn")}:{" "}
                {shownDeps.length === 0 ? (
                  <span className="text-ink-400">
                    {t("flowEditor.rowNoDeps")}
                  </span>
                ) : (
                  <span>{shownDeps.map(subjectForId).join("、")}</span>
                )}
              </span>
            </div>
            {isSummary && (
              <div className="text-xs text-ink-500 whitespace-nowrap">
                {t("flowEditor.summaryTaskLocked")}
              </div>
            )}
            {summaryMissingDeps && (
              <div className="text-xs text-rose-700 whitespace-nowrap">
                {t("flowEditor.summaryNoDepsWarning")}
              </div>
            )}
            {(issue || violatesLeader) && (
              <div className="text-xs text-rose-700 whitespace-nowrap">
                {violatesLeader ? t("flowEditor.leaderHardConstraint") : issue}
              </div>
            )}
            {!isSummary && row.requiresHumanCheckpoint && (
              <div className="text-xs text-brand-700 whitespace-nowrap">
                {t("flowEditor.taskFields.requiresHumanCheckpointEnabled")}
              </div>
            )}
          </div>
        </div>
        <div className="shrink-0 flex flex-col items-center self-start gap-0.5 border-l border-ink-200 pl-2">
          {!isSummary ? (
            <button
              type="button"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-400 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-400"
              onClick={onRemove}
              // A branch's 出口节点 goes with its branch only.
              disabled={home?.[1].outputTaskId === row.id.trim()}
              title={home?.[1].outputTaskId === row.id.trim() ? t("flowEditor.selectors.exitLocked") : t("flowEditor.delete")}
              aria-label={t("flowEditor.delete")}
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          ) : (
            <span className="h-6 w-6" aria-hidden />
          )}
          <div className="flex flex-row items-center gap-0.5">
            <button
              type="button"
              className="btn-ghost px-2"
              onClick={() => onMove(-1)}
              disabled={!canMoveUp}
              title="↑"
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-ghost px-2"
              onClick={() => onMove(1)}
              disabled={!canMoveDown}
              title="↓"
            >
              ↓
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Task edit modal — wraps the full task form
// ──────────────────────────────────────────────────────────────────────


/**
 * Task editor modal. Holds a local draft so users can cancel without
 * dirtying parent state. Save validates required fields client-side and
 * surfaces the first violation inline. ``view`` mode disables every input.
 */
function TaskEditModal({
  mode,
  initialRow,
  tasks,
  devMode,
  openclawOptions,
  hermesOptions,
  localOwnerKinds,
  openclawIds,
  hermesIds,
  customIds,
  validationMessages,
  leaderKind,
  leaderId,
  leaderRepo,
  leaderTargetBranch,
  runInputFields,
  onRefreshOwnerKinds,
  onSave,
  onCancel,
}: {
  mode: "create" | "edit" | "view";
  initialRow: TaskRow;
  tasks: TaskRow[];
  devMode: boolean;
  openclawOptions: OpenclawAgentSummary[];
  hermesOptions: HermesAgentSummary[];
  localOwnerKinds: OwnerKind[];
  openclawIds: Set<string>;
  hermesIds: Set<string>;
  customIds: Set<string>;
  validationMessages: ValidationMessages;
  leaderKind: OwnerKindDraft;
  /** Currently-selected leader id. Excluded from sub-task agent picker
   *  (leader can only own the auto-summary task). */
  leaderId: string;
  leaderRepo: string;
  leaderTargetBranch: string;
  runInputFields: string[];
  onRefreshOwnerKinds: () => Promise<OwnerKindsAvailability>;
  onSave: (row: TaskRow) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { confirm, alert } = useDialog();
  const [draft, setDraft] = useState<TaskRow>(initialRow);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [repoChecking, setRepoChecking] = useState(false);
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const [branchEditable, setBranchEditable] = useState(
    needsRepoBranchFields(initialRow.ownerKind),
  );
  const [branchLoading, setBranchLoading] = useState(false);
  /** Repo path last committed for validation (blur / pick / select), not every keystroke. */
  const [repoToCheck, setRepoToCheck] = useState(() =>
    isOpenclawKind(initialRow.ownerKind) || isExternalKind(initialRow.ownerKind)
      ? ""
      : initialRow.ownerRepo.trim(),
  );
  /** Repo + branch before the current edit; restored on check failure. */
  const repoBeforeEditRef = useRef({ repo: "", branch: "" });
  /** The row's repo as the modal opened. Checking that path never prompts or
   *  edits the row; problems surface when the user saves. Cleared as soon as
   *  the user commits a repo themselves. */
  const openingRepoRef = useRef<string | null>(
    isOpenclawKind(initialRow.ownerKind) || isExternalKind(initialRow.ownerKind)
      ? null
      : initialRow.ownerRepo.trim() || null,
  );
  /** Workspace binding captured when entering external mode, restored when the
   *  user switches back to a persistent/temporary agent in the same modal. */
  const nonExternalWorkspaceRef = useRef({
    repo: isExternalKind(initialRow.ownerKind) ? "" : initialRow.ownerRepo,
    branch: isExternalKind(initialRow.ownerKind)
      ? ""
      : initialRow.ownerTargetBranch,
  });
  const readOnly = mode === "view";
  const isSummary = draft.isLeaderSummary;
  const [ownerMode, setOwnerMode] = useState<OwnerMode>(() =>
    initialRow.ownerKind === "external" ? "external" : "local",
  );
  const knownAgentIds = useMemo(
    () => collectKnownAgentIds(tasks, initialRow.rowKey),
    [tasks, initialRow.rowKey],
  );

  const title =
    mode === "create"
      ? t("flowEditor.newTaskModalTitle")
      : mode === "view"
      ? t("flowEditor.detailTaskModalTitle")
      : t("flowEditor.editTaskModalTitle");

  function patch(p: Partial<TaskRow>) {
    setSaveError(null);
    if (Object.prototype.hasOwnProperty.call(p, "ownerRepo")) {
      setBranchOptions([]);
      setBranchEditable(false);
    }
    setDraft((d) => {
      const next = { ...d, ...p };
      // Persistence is derived, never picked. A Hermes owner keeps its current
      // value until the registry has loaded so a slow fetch cannot demote a
      // persistent agent to ad-hoc.
      const ownerTouched =
        Object.prototype.hasOwnProperty.call(p, "ownerKind")
        || Object.prototype.hasOwnProperty.call(p, "ownerId");
      const registryPending = next.ownerKind === "hermes" && hermesOptions.length === 0;
      if (ownerTouched && !registryPending) {
        next.ownerIsTemporary = deriveOwnerIsTemporary(
          next.ownerKind,
          next.ownerId,
          hermesOptions,
        );
      }
      return next;
    });
  }

  function snapshotRepoBeforeEdit(row: Pick<TaskRow, "ownerRepo" | "ownerTargetBranch">) {
    repoBeforeEditRef.current = {
      repo: row.ownerRepo,
      branch: row.ownerTargetBranch,
    };
  }

  function revertRepoAfterEdit() {
    const snap = repoBeforeEditRef.current;
    patch({ ownerRepo: snap.repo, ownerTargetBranch: snap.branch });
    setRepoToCheck(snap.repo.trim());
  }

  function commitRepoCheck(repo: string) {
    openingRepoRef.current = null;
    setRepoToCheck(repo.trim());
  }

  useEffect(() => {
    // OpenClaw / external nodes never own a worktree — skip the repo/branch
    // probe. Skipping external is load-bearing: switching into external mode
    // clears ownerRepo but leaves the previous ``repoToCheck`` until the next
    // commit; without this guard the effect would re-hydrate the cleared
    // workspace fields and then fail the save-time branch check.
    if (isOpenclawKind(draft.ownerKind) || isExternalKind(draft.ownerKind)) {
      setBranchOptions([]);
      setBranchEditable(false);
      return;
    }
    const repo = repoToCheck.trim();
    if (!repo) {
      setBranchOptions([]);
      setBranchEditable(false);
      setDraft((prev) =>
        !prev.ownerRepo.trim() && prev.ownerTargetBranch
          ? { ...prev, ownerTargetBranch: "" }
          : prev,
      );
      return;
    }
    let cancelled = false;
    setBranchLoading(true);
    const branchBeforeCheck = draft.ownerTargetBranch;
    const silent = openingRepoRef.current === repo;
    void (async () => {
      const out = await ensureRepoAndListBranches({
        repo,
        preserveBranch: branchBeforeCheck,
        agentLabel: draft.ownerId.trim() || t("flowEditor.repoIssue.unknownAgent"),
        confirmCreate: silent ? async () => false : confirm,
        messages: repoBranchMessages(t),
      });
      if (cancelled) return;
      if (!out.ok) {
        setBranchOptions([]);
        setBranchEditable(false);
        setBranchLoading(false);
        if (silent) return;
        if (out.cancelled || out.invalidPath) {
          revertRepoAfterEdit();
          if (out.invalidPath) {
            void alert(out.error);
          }
        } else if (out.error) {
          setSaveError(out.error);
        }
        return;
      }
      setBranchOptions(out.result.branches);
      setBranchEditable(out.result.editable);
      setDraft((prev) => {
        const nextRepo = out.result.path || repo;
        const keepBranch = silent
          ? branchBeforeCheck
          : branchAfterRepoCheck(branchBeforeCheck, out.result.branches);
        if (prev.ownerRepo === nextRepo && prev.ownerTargetBranch === keepBranch) {
          return prev;
        }
        return { ...prev, ownerRepo: nextRepo, ownerTargetBranch: keepBranch };
      });
      setBranchLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // P2: the repo/branch check keys off the repo + kind only. Editing the agent
    // NAME (draft.ownerId, used solely as a confirm-dialog label) must NOT
    // re-run this check — the three owner blocks are independent.
  }, [alert, confirm, draft.ownerKind, repoToCheck, t]);

  function hasOtherSubtaskWithSameAgentDifferentBinding(row: TaskRow): boolean {
    const ownerId = row.ownerId.trim();
    if (!ownerId) return false;
    return tasks.some(
      (task) =>
        task.rowKey !== initialRow.rowKey &&
        !task.isLeaderSummary &&
        task.ownerId.trim() === ownerId &&
        !sameOwnerBinding(task, row),
    );
  }

  async function ensureNonOpenclawRepoReady(
    row: TaskRow,
  ): Promise<TaskRow | null> {
    // External nodes have no worktree; OpenClaw uses the platform main repo.
    if (isOpenclawKind(row.ownerKind) || isExternalKind(row.ownerKind)) {
      return row;
    }
    const repo = row.ownerRepo.trim();
    if (!repo) return row;
    const branch = row.ownerTargetBranch.trim();
    if (!branch) {
      setSaveError(t("flowEditor.taskFieldRequired"));
      return null;
    }
    const out = await ensureRepoAndListBranches({
      repo,
      preserveBranch: branch,
      agentLabel: row.ownerId.trim() || t("flowEditor.repoIssue.unknownAgent"),
      confirmCreate: confirm,
      messages: repoBranchMessages(t),
    });
    if (!out.ok) {
      if (out.invalidPath) {
        void alert(out.error);
      } else if (out.error) {
        setSaveError(out.error);
      }
      return null;
    }
    if (!out.result.branches.includes(branch)) {
      setSaveError(t("flowEditor.taskBranchCheck.notFound"));
      return null;
    }
    return {
      ...row,
      ownerRepo: out.result.path || repo,
      ownerTargetBranch: branch,
    };
  }

  /** The full task list AS IT WILL BE after this draft is committed — mirrors
   *  commitNewTask / applyEditedRow (binding-normalize + cross-task sync), minus
   *  the task-id rename remap (the modal never edits the hidden id). Used to run
   *  the global validator against the prospective save state. */
  function buildProspectiveRows(saved: TaskRow): TaskRow[] {
    const normalized = applyOwnerBinding(saved, normalizedOwnerBinding(saved));
    const ownerId = normalized.ownerId.trim();
    if (mode === "create") {
      const base = ownerId
        ? syncOwnerBindingAcrossSubtasks(tasks, ownerId, normalized).rows
        : tasks;
      const summaryIdx = base.findIndex((r) => r.isLeaderSummary);
      return summaryIdx === -1
        ? [...base, normalized]
        : [...base.slice(0, summaryIdx), normalized, ...base.slice(summaryIdx)];
    }
    let rows = tasks.map((r) =>
      r.rowKey === initialRow.rowKey ? { ...normalized, rowKey: initialRow.rowKey } : r,
    );
    if (ownerId) {
      rows = syncOwnerBindingAcrossSubtasks(rows, ownerId, normalized, initialRow.rowKey).rows;
    }
    return rows;
  }

  async function attemptSave() {
    if (repoChecking) return;
    const prospective = buildProspectiveRows(draft);
    const detectedNow = await onRefreshOwnerKinds();
    const ownerKindsNow = mergeOwnerKindAvailability(
      detectedNow,
      usedOwnerKinds(prospective, leaderKind),
    );
    if (!isOwnerKind(draft.ownerKind)) {
      setSaveError(validationMessages.ownerKindRequired);
      return;
    }
    if (!ownerKindAvailable(draft.ownerKind, ownerKindsNow)) {
      setSaveError(
        validationMessages.ownerKindUnavailable({
          subject: draft.subject.trim() || draft.id || t("flowEditor.rowUntitled"),
          kindLabel: ownerKindLabel(draft.ownerKind, (key) => t(key)),
        }),
      );
      return;
    }
    // P6 — comprehensive check at "保存子任务". Runs cheap field/cross-task
    // validation first (the SAME validator the Flow save uses, scoped to this
    // row), then the cross-task unity confirm, then async repo/branch existence.
    const cycle = detectTaskCycle(prospective);
    if (cycle.length > 0) {
      setSaveError(validationMessages.cycleDetected(cycle.join(" -> ")));
      return;
    }
    const rowIssue = validate(
      prospective,
      validationMessages,
      openclawIds,
      hermesIds,
      customIds,
      runInputFields,
    ).find(
      (i) => i.rowKey === draft.rowKey,
    );
    if (rowIssue) {
      setSaveError(rowIssue.message);
      return;
    }
    // A brand-new ad-hoc name may not collide with the leader's name (the
    // leader owns only the summary; a worker can never reuse it).
    if (draft.ownerIsTemporary) {
      const candidate = draft.ownerId.trim();
      if (candidate && knownAgentIds.has(candidate)) {
        const usedByOtherSubtask = tasks.some(
          (task) =>
            task.rowKey !== initialRow.rowKey &&
            task.ownerId.trim() === candidate &&
            !task.isLeaderSummary,
        );
        if (!usedByOtherSubtask) {
          setSaveError(
            t("flowEditor.validation.newAgentNameDuplicated", { agentId: candidate }),
          );
          return;
        }
      }
    }
    // P4 — cross-task binding unity: confirm once, then onSave syncs the binding
    // to every same-name subtask.
    if (hasOtherSubtaskWithSameAgentDifferentBinding(draft)) {
      const ok = await confirm(
        t("flowEditor.taskRepoCheck.confirmExistingAgentRepoBranchChange", {
          agentId: draft.ownerId.trim(),
        }),
      );
      if (!ok) return;
    }
    setRepoChecking(true);
    try {
      // remote_csflow: parse the pasted call-info blob and register the
      // outbound credential here (on "保存子任务") — no separate button.
      let working = draft;
      if (
        isExternalKind(working.ownerKind)
        && working.externalChannel === "remote_csflow"
      ) {
        const registered = await registerRemoteCallInfoOnSave(working, t);
        if (!registered.ok) {
          setSaveError(registered.error);
          return;
        }
        working = registered.row;
        setDraft(working);
      }
      const next = await ensureNonOpenclawRepoReady(working);
      if (!next) return;
      onSave(enforceOpenclawAutoMerge(next));
    } finally {
      setRepoChecking(false);
    }
  }

  return (
    <Modal open={true} onClose={onCancel} title={title} width="max-w-3xl">
      <TaskFormBody
        row={draft}
        readOnly={readOnly}
        isSummary={isSummary}
        devMode={devMode}
        runInputFields={runInputFields}
        tasks={tasks}
        ownerMode={ownerMode}
        openclawOptions={openclawOptions}
        hermesOptions={hermesOptions}
        localOwnerKinds={localOwnerKinds}
        branchOptions={branchOptions}
        branchEditable={branchEditable}
        branchLoading={branchLoading}
        onRepoPathCommit={commitRepoCheck}
        onRepoPathEditStart={() => snapshotRepoBeforeEdit(draft)}
        onOwnerKindMenuOpen={() => {
          void onRefreshOwnerKinds();
        }}
        onOwnerModeChange={(nextMode) => {
          setOwnerMode(nextMode);
          // Switching source clears kind+id so user re-picks explicitly.
          if (nextMode === "external") {
            // Snapshot the current workspace so switching back can restore it.
            // Also clear repoToCheck so the repo-probe effect cannot re-hydrate
            // the cleared fields under the still-pending previous path.
            nonExternalWorkspaceRef.current = {
              repo: draft.ownerRepo,
              branch: draft.ownerTargetBranch,
            };
            setRepoToCheck("");
            patch({
              ownerKind: "external",
              ownerId: "",
              ownerRepo: "",
              ownerTargetBranch: "",
              externalChannel: draft.externalChannel || "",
            });
          } else {
            const snap = nonExternalWorkspaceRef.current;
            setRepoToCheck(snap.repo.trim());
            patch({
              ownerKind: "",
              ownerId: "",
              ownerRepo: snap.repo,
              ownerTargetBranch: snap.branch,
            });
          }
        }}
        onChange={patch}
      />
      {saveError && (
        <div className="text-sm text-rose-700 mt-4">{saveError}</div>
      )}
      <div className="flex justify-end gap-2 mt-6">
        <button type="button" className="btn-outline" onClick={onCancel}>
          {readOnly ? t("common.close") : t("flowEditor.modalCancel")}
        </button>
        {!readOnly && (
          <button
            type="button"
            className="btn-primary"
            onClick={() => void attemptSave()}
            disabled={repoChecking}
          >
            {t("flowEditor.modalSave")}
          </button>
        )}
      </div>
    </Modal>
  );
}


/** Edit one derived flow: paste the remote Flow's call info, give a base URL
 *  this host can reach, and optionally fix / bind param values. The pairing
 *  credential is registered on OK, exactly like a remote_csflow node's. */
function DerivedFlowModal({
  initial,
  readOnly,
  runInputFields,
  takenIds,
  onSave,
  onCancel,
}: {
  initial: DerivedFlowDraft | null;
  readOnly: boolean;
  runInputFields: string[];
  /** Ids this flow must not reuse (task ids + the task's other derived flows). */
  takenIds: string[];
  onSave: (flow: DerivedFlowDraft) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<DerivedFlowDraft>(() => {
    if (initial) return initial;
    let id = `derived-${newRowKey()}`;
    while (takenIds.includes(id)) id = `derived-${newRowKey()}`;
    return {
      id,
      baseUrl: "",
      flowId: "",
      pairTokenRef: "",
      flowName: "",
      flowDescription: "",
      paramFields: [],
      inputValues: {},
      inputParamRefs: {},
    };
  });
  const wired = !!(draft.flowId && draft.pairTokenRef);
  const [pasteOpen, setPasteOpen] = useState(!wired);
  const [callInfo, setCallInfo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function applyFields(
    prev: DerivedFlowDraft,
    info: { flowName?: string; flowDescription?: string; paramFields: string[] },
  ): DerivedFlowDraft {
    return {
      ...prev,
      flowName: (info.flowName || "").trim(),
      flowDescription: (info.flowDescription || "").trim(),
      paramFields: info.paramFields,
      inputValues: reconcileExternalInputValues(info.paramFields, prev.inputValues),
      inputParamRefs: reconcileExternalInputParamRefs(info.paramFields, prev.inputParamRefs),
    };
  }

  function onCallInfoChange(raw: string) {
    setCallInfo(raw);
    setError(null);
    const parsed = parseRemoteCallInfoBlob(raw);
    if (parsed.ok) {
      setDraft((prev) => applyFields(prev, {
        flowName: parsed.info.flowName,
        flowDescription: parsed.info.flowDescription,
        paramFields: parsed.paramFields,
      }));
    }
  }

  async function save() {
    const raw = callInfo.trim();
    if (raw) {
      const parsed = parseRemoteCallInfoBlob(raw);
      if (!parsed.ok) {
        setError(
          parsed.reason === "shape"
            ? t("flowEditor.taskFields.externalRemoteCallInfoShapeInvalid")
            : t("flowEditor.taskFields.externalRemoteCallInfoInvalid"),
        );
        return;
      }
    }
    if (draft.baseUrl.trim() && !isValidExternalBaseUrl(draft.baseUrl)) {
      setError(t("flowEditor.taskFields.externalBaseUrlInvalid"));
      return;
    }
    setSaving(true);
    try {
      const out = await registerRemoteCallInfo(
        {
          raw,
          baseUrl: draft.baseUrl,
          flowId: draft.flowId,
          pairTokenRef: draft.pairTokenRef,
        },
        t,
      );
      if (!out.ok) {
        setError(out.error);
        return;
      }
      let next: DerivedFlowDraft = { ...draft, baseUrl: out.baseUrl };
      if (out.registered) {
        next = applyFields(
          {
            ...next,
            flowId: out.registered.flowId,
            pairTokenRef: out.registered.pairTokenRef,
          },
          {
            flowName: out.registered.flowName,
            flowDescription: out.registered.flowDescription,
            paramFields: out.registered.paramFields || [],
          },
        );
      }
      onSave(next);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={true}
      onClose={onCancel}
      title={t("flowEditor.taskFields.derivedFlowModalTitle")}
      width="max-w-2xl"
    >
      <p className="mb-5 text-xs text-ink-500">
        {t("flowEditor.taskFields.derivedFlowStartOnly")}
      </p>
      <label className="label mb-1.5">{t("flowEditor.taskFields.externalRemoteFlow")}</label>
      <div className="flex items-center justify-between gap-3 rounded-md border border-ink-200 bg-surface px-3 py-2.5 dark:border-ink-400">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-ink-900">
            {draft.flowName
              || draft.flowId
              || t("flowEditor.taskFields.externalRemoteNotConfigured")}
          </div>
          {draft.flowDescription && (
            <div className="mt-0.5 line-clamp-2 text-xs text-ink-500">
              {draft.flowDescription}
            </div>
          )}
        </div>
        {!readOnly && !pasteOpen && (
          <button
            type="button"
            className="btn-outline shrink-0"
            onClick={() => setPasteOpen(true)}
          >
            {t("flowEditor.taskFields.externalRemoteCallInfoUpdateAction")}
          </button>
        )}
      </div>
      {!readOnly && pasteOpen && (
        <textarea
          className="textarea mt-2 h-32 font-mono text-xs"
          value={callInfo}
          placeholder={t("flowEditor.taskFields.externalRemoteCallInfoPlaceholder")}
          onChange={(e) => onCallInfoChange(e.target.value)}
        />
      )}
      <label className="label mb-1.5 mt-6">{t("flowEditor.taskFields.externalBaseUrl")}</label>
      <input
        className="input font-mono text-xs"
        value={draft.baseUrl}
        readOnly={readOnly}
        placeholder={t("flowEditor.taskFields.externalBaseUrlPlaceholder")}
        onChange={(e) => {
          setError(null);
          setDraft((prev) => ({ ...prev, baseUrl: e.target.value }));
        }}
      />
      {draft.paramFields.length > 0 && (
        <div className="mt-6">
          <label className="label mb-1.5">{t("flowEditor.taskFields.derivedFlowParams")}</label>
          <p className="mb-2 rounded-md border border-brand-100 bg-brand-50/60 px-2.5 py-2 text-xs text-ink-600">
            {t("flowEditor.taskFields.derivedFlowParamsHint")}
          </p>
          <RemoteParamFieldInputs
            fields={draft.paramFields}
            values={draft.inputValues}
            refs={draft.inputParamRefs}
            runInputFields={runInputFields}
            readOnly={readOnly}
            required={false}
            onChange={(next) =>
              setDraft((prev) => ({
                ...prev,
                inputValues: next.values,
                inputParamRefs: next.refs,
              }))
            }
          />
        </div>
      )}
      {error && <div className="mt-4 text-sm text-rose-700">{error}</div>}
      <div className="mt-6 flex justify-end gap-2">
        <button type="button" className="btn-outline" onClick={onCancel}>
          {readOnly ? t("common.close") : t("common.cancel")}
        </button>
        {!readOnly && (
          <button
            type="button"
            className="btn-primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {t("common.confirm")}
          </button>
        )}
      </div>
    </Modal>
  );
}

/** One row per remote Flow param field: a typed fixed value, or a binding to
 *  one of THIS Flow's run params (the two are mutually exclusive per field). */
function RemoteParamFieldInputs({
  fields,
  values,
  refs,
  runInputFields,
  readOnly,
  required,
  onChange,
}: {
  fields: string[];
  values: Record<string, string>;
  refs: Record<string, string>;
  runInputFields: string[];
  readOnly: boolean;
  required: boolean;
  onChange: (next: { values: Record<string, string>; refs: Record<string, string> }) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-2 flex flex-col gap-3">
      {fields.map((field) => {
        const selectedRef = (refs[field] ?? "").trim();
        const refIsStale = selectedRef !== "" && !runInputFields.includes(selectedRef);
        const withoutRef = () => {
          const nextRefs = { ...refs };
          delete nextRefs[field];
          return nextRefs;
        };
        return (
          <div key={field}>
            <div className="flex items-center gap-3">
              <span className="shrink-0 text-sm font-bold text-brand-700">
                {field}
                {required ? " *" : ""}
              </span>
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <div className="min-w-0 flex-1">
                  {selectedRef ? (
                    <div className={`input flex items-center justify-between gap-2 ${
                      refIsStale
                        ? "border-amber-300 bg-amber-50"
                        : "border-brand-200 bg-brand-50"
                    }`}>
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
                        <span className={`shrink-0 rounded-full px-2 py-0.5 font-medium ${
                          refIsStale
                            ? "bg-amber-100 text-amber-800"
                            : "bg-brand-100 text-brand-700"
                        }`}>
                          {t("flowEditor.taskFields.externalInputPassthroughBadge")}
                        </span>
                        <span className="truncate font-medium text-ink-800">
                          {selectedRef}
                        </span>
                      </span>
                      {!readOnly && (
                        <button
                          type="button"
                          className="shrink-0 text-ink-400 hover:text-ink-700"
                          title={t("flowEditor.taskFields.externalInputPassthroughClear")}
                          onClick={() => onChange({ values, refs: withoutRef() })}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ) : (
                    <input
                      className="input"
                      value={values[field] ?? ""}
                      readOnly={readOnly}
                      placeholder={t("flowEditor.taskFields.externalInputManualPlaceholder")}
                      onChange={(e) =>
                        onChange({
                          values: { ...values, [field]: e.target.value },
                          refs: withoutRef(),
                        })
                      }
                    />
                  )}
                </div>
                {!readOnly && runInputFields.length > 0 && (
                  <select
                    className="input w-36 shrink-0 text-xs"
                    value={selectedRef}
                    title={t("flowEditor.taskFields.externalInputPassthroughSelect")}
                    onChange={(e) => {
                      const localField = e.target.value;
                      if (!localField) {
                        onChange({ values, refs: withoutRef() });
                        return;
                      }
                      onChange({
                        values: { ...values, [field]: "" },
                        refs: { ...refs, [field]: localField },
                      });
                    }}
                  >
                    <option value="">
                      {t("flowEditor.taskFields.externalInputPassthroughSelect")}
                    </option>
                    {runInputFields.map((localField) => (
                      <option key={localField} value={localField}>
                        {localField}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            {refIsStale && (
              <p className="mt-1 text-xs text-amber-700">
                {t("flowEditor.taskFields.externalInputPassthroughStale")}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TaskFormBody({
  row,
  readOnly,
  isSummary,
  devMode,
  runInputFields,
  tasks,
  ownerMode,
  openclawOptions,
  hermesOptions,
  localOwnerKinds,
  branchOptions,
  branchEditable,
  branchLoading,
  onRepoPathCommit,
  onRepoPathEditStart,
  onOwnerKindMenuOpen,
  onOwnerModeChange,
  onChange,
}: {
  row: TaskRow;
  readOnly: boolean;
  isSummary: boolean;
  devMode: boolean;
  runInputFields: string[];
  tasks: TaskRow[];
  ownerMode: OwnerMode;
  openclawOptions: OpenclawAgentSummary[];
  hermesOptions: HermesAgentSummary[];
  localOwnerKinds: OwnerKind[];
  branchOptions: string[];
  branchEditable: boolean;
  branchLoading: boolean;
  onRepoPathCommit: (repo: string) => void;
  onRepoPathEditStart: () => void;
  onOwnerKindMenuOpen: () => void;
  onOwnerModeChange: (mode: OwnerMode) => void;
  onChange: (patch: Partial<TaskRow>) => void;
}) {
  const { t } = useTranslation();
  const { alert } = useDialog();
  const [pickingRepo, setPickingRepo] = useState(false);
  const [remoteCallInfoOpen, setRemoteCallInfoOpen] = useState(false);
  /** Derived flow being edited: its index, or -1 for a new one. */
  const [derivedEditing, setDerivedEditing] = useState<number | null>(null);
  const [remoteCallInfoDraft, setRemoteCallInfoDraft] = useState("");
  const [remoteCallInfoError, setRemoteCallInfoError] = useState<string | null>(null);
  const ownerLocked = readOnly || isSummary;
  const ownerKindSelected = isOwnerKind(row.ownerKind);
  const ownerIsOpenclaw = isOpenclawKind(row.ownerKind);
  const ownerIsExternal = ownerMode === "external" || isExternalKind(row.ownerKind);
  const ownerShowsRepoFields = !ownerIsOpenclaw && !ownerIsExternal;
  const ownerKindEditable = !ownerLocked;
  const branchHelperText = branchEditable
    ? t("flowEditor.taskBranchCheck.editableHint")
    : "";

  function patchOwnerRepo(repo: string) {
    onChange({ ownerRepo: repo });
  }

  function commitRepoPath(repo: string) {
    onRepoPathCommit(repo.trim());
  }

  function openRemoteCallInfoModal() {
    setRemoteCallInfoDraft("");
    setRemoteCallInfoError(null);
    setRemoteCallInfoOpen(true);
  }

  function applyRemoteCallInfoDraft() {
    const raw = remoteCallInfoDraft.trim();
    const parsed = parseRemoteCallInfoBlob(raw);
    if (!parsed.ok) {
      setRemoteCallInfoError(
        parsed.reason === "empty"
          ? t("flowEditor.taskFields.externalRemoteCallInfoEmpty")
          : parsed.reason === "shape"
          ? t("flowEditor.taskFields.externalRemoteCallInfoShapeInvalid")
          : t("flowEditor.taskFields.externalRemoteCallInfoInvalid"),
      );
      return;
    }
    const fields = parsed.paramFields;
    onChange({
      externalRemoteCallInfo: raw,
      externalRemoteParamFields: fields,
      externalRemoteFlowName: parsed.info.flowName || "",
      externalRemoteFlowDescription: parsed.info.flowDescription || "",
      externalInputValues:
        fields.length > 0
          ? reconcileExternalInputValues(fields, row.externalInputValues)
          : {},
      externalInputParamRefs:
        fields.length > 0
          ? reconcileExternalInputParamRefs(fields, row.externalInputParamRefs)
          : {},
    });
    setRemoteCallInfoOpen(false);
    setRemoteCallInfoDraft("");
    setRemoteCallInfoError(null);
  }

  // Dependable list = every other non-summary task. Keeping summary tasks
  // out avoids summary↔summary/self dependency cycles. With 选择器: tasks of
  // its own branch, tasks outside every selector, and each other selector as
  // a whole (shown as one entry, stored as all of its branch outputs).
  const selectors = useContext(SelectorsContext);
  const ownSelectorId = branchOf(selectors).get(row.id.trim())?.[0].id;
  const dependableTasks = dependencyOptions(
    row.id.trim(),
    tasks
      .filter((r) => r.rowKey !== row.rowKey && !r.isLeaderSummary && r.id.trim())
      .map((r) => r.id),
    selectors,
  );
  const shownDeps = collapseSelectorDeps(row.dependsOn, selectors, ownSelectorId);
  // A dependency the rules no longer offer stays listed, so it can be unticked.
  for (const dep of shownDeps) if (!dependableTasks.includes(dep)) dependableTasks.push(dep);
  async function onPickRepo() {
    onRepoPathEditStart();
    setPickingRepo(true);
    try {
      const picked = await pickDirectoryHybrid(t, {
        title: t("flowEditor.taskFields.pickDirTitle"),
        initialPath: row.ownerRepo || undefined,
      });
      if (picked) {
        patchOwnerRepo(picked);
        commitRepoPath(picked);
      }
    } catch (e) {
      // Backend without a GUI display (the typical headless server case)
      // returns DIRECTORY_PICKER_UNAVAILABLE with a human-readable detail.
      // Show that detail in a popup instead of leaking the raw code into
      // the form's error rail.
      const msg =
        e instanceof ApiError
          ? e.message
          : e instanceof Error
          ? e.message
          : String(e);
      void alert(t("flowEditor.pickDirFailed", { message: msg }));
    } finally {
      setPickingRepo(false);
    }
  }

  async function onOpenRepo() {
    const target = row.ownerRepo.trim();
    if (!target) return;
    try {
      await openDirectoryHybrid(t, {
        path: target,
        title: t("flowEditor.taskFields.claudeRepoPath"),
      });
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? e.message
          : e instanceof Error
          ? e.message
          : String(e);
      void alert(t("flowEditor.taskFields.openDirFailed", { message: msg }));
    }
  }

  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-6 md:grid-cols-2 [&_.label]:mb-1.5">
      {isSummary && (
        <div className="md:col-span-2 text-xs text-ink-500 bg-ink-50 rounded-md p-2">
          ⭐ {t("flowEditor.summaryTaskLocked")}
        </div>
      )}
      <div className="md:col-span-2">
        <label className="label">
          {t("flowEditor.taskFields.subject")} *
        </label>
        <input
          className="input"
          placeholder={t("flowEditor.taskFields.subjectPlaceholder")}
          value={row.subject}
          readOnly={readOnly}
          onChange={(e) => onChange({ subject: e.target.value })}
        />
      </div>
      <div className="md:col-span-2">
        <label
          className={cn(
            "label",
            isSummary && row.dependsOn.length === 0 && "text-rose-700",
          )}
        >
          {t("flowEditor.taskFields.dependsOn")}
        </label>
        <MultiSelect
          options={dependableTasks}
          selected={shownDeps}
          disabled={readOnly}
          onChange={(v) => onChange({ dependsOn: expandSelectorDeps(v, selectors) })}
          placeholder={t("common.none")}
          renderLabel={(id) => {
            if (isSelectorDep(id)) {
              const sel = selectors.find((s) => selectorDepId(s.id) === id);
              return `⑂ ${t("flowEditor.selectors.depLabel", { name: sel?.name || sel?.id || id })}`;
            }
            const dep = tasks.find((r) => r.id === id);
            return dep?.subject.trim() || dep?.id || id;
          }}
        />
        {isSummary && row.dependsOn.length === 0 && (
          <div className="text-xs mt-1 text-rose-700">
            {t("flowEditor.summaryNoDepsWarning")}
          </div>
        )}
      </div>
      {isRemoteFlowRow(row) ? (
        <div className="md:col-span-2 rounded-md border border-ink-200 bg-ink-50 px-3 py-2 text-xs leading-relaxed text-ink-600">
          {t("flowEditor.taskFields.remoteFlowNoBrief")}
        </div>
      ) : (
        <>
        <div className="md:col-span-2">
          <label className="label">{t("flowEditor.taskFields.description")}</label>
          {runInputFields.length > 0 && (
            <div className="text-xs text-ink-600 bg-brand-50/60 border border-brand-100 rounded-md px-2.5 py-2 mb-2">
              <span>{t("flowEditor.taskFields.paramFieldsHintPrefix")}</span>
              <span className="mt-1 inline-flex flex-wrap gap-1.5">
                {runInputFields.map((field) => (
                  <span
                    key={field}
                    className="inline-flex items-center rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800"
                  >
                    {field}
                  </span>
                ))}
              </span>
            </div>
          )}
          <textarea
            className="textarea h-24"
            placeholder={t("flowEditor.taskFields.descriptionPlaceholder")}
            value={row.description}
            readOnly={readOnly}
            onChange={(e) => onChange({ description: e.target.value })}
          />
          {isSummary && (
            <div className="text-xs text-ink-500 mt-1">
              {t("flowEditor.taskFields.summaryDescriptionHint")}
            </div>
          )}
        </div>
        {rowUsesFailureCriteria(row) && (
          <div className="md:col-span-2">
            <label className="label">{t("flowEditor.taskFields.failureCriteria")}</label>
            <p className="mb-2 text-xs text-ink-500">
              {isSummary
                ? t("flowEditor.taskFields.failureCriteriaHintSummary")
                : t("flowEditor.taskFields.failureCriteriaHint")}
            </p>
            <div className="space-y-2">
              {(row.failureCriteria ?? []).map((item, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    className="input flex-1"
                    value={item}
                    readOnly={readOnly}
                    placeholder={t("flowEditor.taskFields.failureCriteriaPlaceholder")}
                    onChange={(e) => {
                      const next = [...(row.failureCriteria ?? [])];
                      next[idx] = e.target.value;
                      onChange({ failureCriteria: next });
                    }}
                  />
                  {!readOnly && (
                    <button
                      type="button"
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-400 hover:bg-rose-50 hover:text-rose-600"
                      title={t("flowEditor.taskFields.failureCriteriaRemove")}
                      aria-label={t("flowEditor.taskFields.failureCriteriaRemove")}
                      onClick={() =>
                        onChange({
                          failureCriteria: (row.failureCriteria ?? []).filter(
                            (_, i) => i !== idx,
                          ),
                        })
                      }
                    >
                      <CloseIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ))}
              {!readOnly && (
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() =>
                    onChange({ failureCriteria: [...(row.failureCriteria ?? []), ""] })
                  }
                >
                  {t("flowEditor.taskFields.failureCriteriaAdd")}
                </button>
              )}
            </div>
          </div>
        )}
        <div className="md:col-span-2">
          <label className="label">
            {t("flowEditor.taskFields.outputSummary")}{" "}
            <span className="text-ink-500 text-xs">
              {isSummary
                ? t("flowEditor.taskFields.outputSummaryHintSummary")
                : t("flowEditor.taskFields.outputSummaryHint")}
            </span>
          </label>
          <textarea
            className="textarea h-20"
            placeholder={
              isSummary
                ? t("flowEditor.taskFields.outputSummaryPlaceholderSummary")
                : t("flowEditor.taskFields.outputSummaryPlaceholder")
            }
            value={row.outputSummaryRequirement}
            readOnly={readOnly}
            onChange={(e) => onChange({ outputSummaryRequirement: e.target.value })}
          />
        </div>
        </>
      )}

      <div className="md:col-span-2 border-t border-ink-100 dark:border-ink-400" aria-hidden />

      {/* Owner picker */}
      <div>
        <label className="label">{t("flowEditor.taskFields.ownerSource")}</label>
        <select
          className="select"
          value={ownerMode}
          disabled={ownerLocked}
          onChange={(e) => onOwnerModeChange(e.target.value as OwnerMode)}
        >
          <option value="local">{t("flowEditor.taskFields.ownerSourceLocal")}</option>
          {/* External execution node — never selectable for the leader summary. */}
          {!isSummary && (
            <option value="external">{t("flowEditor.taskFields.ownerSourceExternal")}</option>
          )}
        </select>
      </div>

      {/* Owner type (kind). For external source this dropdown enumerates the
          three external channels (人工 / 远程ClawsomeFlow / 通用接口); otherwise
          it lists every locally-available agent platform. */}
      <div>
        <label className="label">{t("flowEditor.taskFields.ownerKind")}</label>
        {ownerIsExternal ? (
          <select
            className="select"
            value={row.externalChannel}
            disabled={!ownerKindEditable}
            onChange={(e) =>
              onChange({
                ownerKind: "external",
                externalChannel: e.target.value as ExternalChannelDraft,
              })
            }
          >
            <option value="">{t("flowEditor.taskFields.ownerKindPlaceholder")}</option>
            {EXTERNAL_CHANNEL_OPTIONS.map((ch) => (
              <option key={ch} value={ch}>
                {externalChannelLabel(ch, (key) => t(key))}
              </option>
            ))}
          </select>
        ) : (
          <select
            className="select"
            value={row.ownerKind || ""}
            disabled={!ownerKindEditable}
            onFocus={onOwnerKindMenuOpen}
            onMouseDown={onOwnerKindMenuOpen}
            onChange={(e) => {
              const nextKind = e.target.value as OwnerKindDraft;
              const nextOwnerId = ownerIdAfterPlatformChange({
                previousKind: row.ownerKind,
                nextKind,
                ownerId: row.ownerId,
                openclawOptions,
                hermesOptions,
              });
              onChange({
                ownerKind: nextKind,
                ownerId: nextOwnerId,
                autoMerge: nextKind === "openclaw" ? true : row.autoMerge,
              });
            }}
          >
            <option value="">{t("flowEditor.taskFields.ownerKindPlaceholder")}</option>
            {isOwnerKind(row.ownerKind) && !localOwnerKinds.includes(row.ownerKind) && (
              <option value={row.ownerKind}>{ownerKindLabel(row.ownerKind, (key) => t(key))}</option>
            )}
            {localOwnerKinds.map((k) => (
              <option key={k} value={k}>
                {ownerKindLabel(k, (key) => t(key))}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Agent identity. OpenClaw has no ad-hoc agents, so it stays a plain
          "pick a registered agent" dropdown. Every other local platform gets
          one combobox that both free-types a brand-new agent name and lists the
          agents already available for it — those defined elsewhere in THIS flow
          plus the platform's registered (persistent) ones. External → free-typed
          node agent name. */}
      <div>
        <label className="label">
          {ownerIsOpenclaw
            ? t("flowEditor.taskFields.existingAgent")
            : t("flowEditor.taskFields.newAgentName")}
        </label>
        {ownerIsExternal ? (
          // External node: free-typed node name (the FlowAgent id in the DAG).
          <input
            className="input"
            value={row.ownerId}
            readOnly={ownerLocked}
            placeholder={t("flowEditor.taskFields.externalNamePlaceholder")}
            onChange={(e) => onChange({ ownerId: e.target.value })}
          />
        ) : !ownerKindSelected ? (
          <input
            className="input"
            value={row.ownerId}
            disabled
            placeholder={t("flowEditor.taskFields.pickOwnerKindFirst")}
            onChange={(e) => onChange({ ownerId: e.target.value })}
          />
        ) : ownerIsOpenclaw ? (
          <>
            <select
              className="select"
              value={row.ownerId}
              disabled={ownerLocked}
              onChange={(e) => onChange({ ownerId: e.target.value })}
            >
              <option value="">{t("flowEditor.taskFields.existingAgentPlaceholder")}</option>
              {row.ownerId && !openclawOptions.some((a) => a.id === row.ownerId) && (
                <option value={row.ownerId}>{row.ownerId}</option>
              )}
              {openclawOptions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.id})
                </option>
              ))}
            </select>
            {openclawOptions.length === 0 && (
              <div className="text-xs text-ink-500 mt-1">
                {t("flowEditor.taskFields.existingAgentEmpty")}
              </div>
            )}
          </>
        ) : (
          // Free-TYPE to create a brand-new ad-hoc agent (name only —
          // repo/branch stay independent, P2). Or open the dropdown and SELECT
          // an agent already defined in another task of THIS flow: that adopts
          // its exact id + repo + target branch (the user-confirmed exception —
          // selecting an enumerated definition overwrites repo/branch). A
          // registered agent that this flow does not bind yet carries no
          // workspace, so picking it leaves repo/branch alone.
          (() => {
            const opts = isNonOpenclawKind(row.ownerKind)
              ? agentPickOptions(row.ownerKind, tasks, hermesOptions, {
                  excludeRowKey: row.rowKey,
                })
              : [];
            return (
              <AgentCombobox
                value={row.ownerId}
                options={opts}
                disabled={ownerLocked}
                placeholder={t("flowEditor.taskFields.newAgentNamePlaceholder")}
                onType={(text) => onChange({ ownerId: text })}
                onPick={(sel) => {
                  const binding = sel.hasBinding
                    ? { repo: sel.repo, targetBranch: sel.targetBranch }
                    : findFlowOwnerWorkspace(
                        tasks,
                        { ownerKind: row.ownerKind, ownerId: sel.id },
                        row.rowKey,
                      );
                  onChange({
                    ownerId: sel.id,
                    ...(binding
                      ? {
                          ownerRepo: binding.repo,
                          ownerTargetBranch: binding.targetBranch,
                        }
                      : {}),
                  });
                  if (binding) commitRepoPath(binding.repo);
                }}
              />
            );
          })()
        )}
      </div>

      {ownerIsExternal && (
        <div className="md:col-span-2">
          <div className="grid gap-x-4 gap-y-5 md:grid-cols-2">
            {row.externalChannel === "human" && (
              <>
                <div>
                  <label className="label">{t("flowEditor.taskFields.externalAssignee")}</label>
                  <input
                    className="input"
                    value={row.externalAssignee}
                    readOnly={ownerLocked}
                    placeholder={t("flowEditor.taskFields.externalAssigneePlaceholder")}
                    onChange={(e) => onChange({ externalAssignee: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">
                    {t("flowEditor.taskFields.externalReplyBaseUrl")}
                  </label>
                  <input
                    className="input font-mono text-xs"
                    value={row.externalReplyBaseUrl}
                    readOnly={ownerLocked}
                    placeholder="http://x.x.x.x:17017"
                    onChange={(e) =>
                      onChange({ externalReplyBaseUrl: e.target.value })
                    }
                    onBlur={(e) => {
                      if (ownerLocked) return;
                      const raw = e.target.value.trim();
                      if (raw && !/^https?:\/\//.test(raw)) {
                        void alert(
                          t("flowEditor.taskFields.externalReplyBaseUrlInvalid"),
                        );
                      }
                    }}
                  />
                  <p className="mt-1 text-xs text-ink-500">
                    {t("flowEditor.taskFields.externalReplyBaseUrlHint")}
                  </p>
                </div>
                <div>
                  <label className="label">
                    {t("flowEditor.taskFields.externalNotifyWebhookUrl")}
                  </label>
                  <input
                    className="input font-mono text-xs"
                    value={row.externalNotifyWebhookUrl}
                    readOnly={ownerLocked}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    onChange={(e) =>
                      onChange({ externalNotifyWebhookUrl: e.target.value })
                    }
                  />
                  <p className="mt-1 text-xs text-ink-500">
                    {t("flowEditor.taskFields.externalNotifyWebhookUrlHint")}
                  </p>
                </div>
                <div>
                  <label className="label">
                    {t("flowEditor.taskFields.externalDispatchCommand")}
                  </label>
                  <textarea
                    className="textarea h-20 font-mono text-xs"
                    value={row.externalDispatchCommand}
                    readOnly={ownerLocked}
                    placeholder={t(
                      "flowEditor.taskFields.externalDispatchCommandPlaceholder",
                    )}
                    onChange={(e) =>
                      onChange({ externalDispatchCommand: e.target.value })
                    }
                  />
                  <p className="mt-1 text-xs text-ink-500">
                    {t("flowEditor.taskFields.externalDispatchCommandHint")}
                  </p>
                </div>
              </>
            )}
            {row.externalChannel === "webhook" && (
              <div>
                <label className="label">{t("flowEditor.taskFields.externalEndpointUrl")}</label>
                <input
                  className="input"
                  value={row.externalEndpointUrl}
                  readOnly={ownerLocked}
                  placeholder="https://example.com/csflow-tasks"
                  onChange={(e) => onChange({ externalEndpointUrl: e.target.value })}
                />
              </div>
            )}
            {row.externalChannel === "remote_csflow" && (
              <>
                <div className="md:col-span-2">
                  <label className="label">
                    {t("flowEditor.taskFields.externalRemoteFlow")}
                  </label>
                  <div className="flex items-center justify-between gap-3 rounded-md border border-ink-200 bg-surface px-3 py-2.5 dark:border-ink-400">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-ink-900">
                        {row.externalRemoteFlowName
                          || row.externalFlowId
                          || t("flowEditor.taskFields.externalRemoteNotConfigured")}
                      </div>
                      {row.externalRemoteFlowDescription && (
                        <div className="mt-0.5 line-clamp-2 text-xs text-ink-500">
                          {row.externalRemoteFlowDescription}
                        </div>
                      )}
                    </div>
                    {!ownerLocked && (
                      <button
                        type="button"
                        className="btn-outline shrink-0"
                        onClick={openRemoteCallInfoModal}
                      >
                        {row.externalRemoteFlowName
                          || row.externalFlowId
                          || row.externalRemoteCallInfo
                          ? t("flowEditor.taskFields.externalRemoteCallInfoUpdateAction")
                          : t("flowEditor.taskFields.externalRemoteCallInfoAction")}
                      </button>
                    )}
                  </div>
                </div>
                <div className="md:col-span-2">
                  <label className="label">
                    {t("flowEditor.taskFields.externalBaseUrl")}
                  </label>
                  <input
                    className="input font-mono text-xs"
                    value={row.externalBaseUrl}
                    readOnly={ownerLocked}
                    placeholder={t(
                      "flowEditor.taskFields.externalBaseUrlPlaceholder",
                    )}
                    onChange={(e) =>
                      onChange({ externalBaseUrl: e.target.value })
                    }
                    onBlur={(e) => {
                      if (ownerLocked) return;
                      const raw = e.target.value.trim();
                      if (!raw) {
                        void alert(
                          t("flowEditor.taskFields.externalBaseUrlRequired"),
                        );
                        return;
                      }
                      if (!isValidExternalBaseUrl(raw)) {
                        void alert(
                          t("flowEditor.taskFields.externalBaseUrlInvalid"),
                        );
                      }
                    }}
                  />
                </div>
                {row.externalRemoteParamFields.length > 0 && (
                  <div className="md:col-span-2">
                    <label className="label">
                      {row.dependsOn.length === 0
                        ? t("flowEditor.taskFields.externalInputsRequired")
                        : t("flowEditor.taskFields.externalInputs")}
                    </label>
                    {row.dependsOn.length === 0 && (
                      <p className="mb-2 text-xs text-ink-600">
                        {t("flowEditor.taskFields.externalInputsNoUpstreamHint")}
                      </p>
                    )}
                    <p className="mb-2 rounded-md border border-brand-100 bg-brand-50/60 px-2.5 py-2 text-xs text-ink-600">
                      {t("flowEditor.taskFields.externalInputsPassthroughHint")}
                    </p>
                    <RemoteParamFieldInputs
                      fields={row.externalRemoteParamFields}
                      values={row.externalInputValues}
                      refs={row.externalInputParamRefs}
                      runInputFields={runInputFields}
                      readOnly={ownerLocked}
                      required={row.dependsOn.length === 0}
                      onChange={(next) =>
                        onChange({
                          externalInputValues: next.values,
                          externalInputParamRefs: next.refs,
                        })
                      }
                    />
                  </div>
                )}
              </>
            )}
          </div>
          {row.externalChannel && (
            <div className="text-xs text-ink-500 mt-1">
              {row.externalChannel === "webhook"
                ? t("flowEditor.taskFields.externalWebhookHint")
                : row.externalChannel === "remote_csflow"
                ? (
                  row.externalRemoteParamFields.length > 0
                    ? row.dependsOn.length === 0
                      ? t("flowEditor.taskFields.externalRemoteHintParamsNoUpstream")
                      : t("flowEditor.taskFields.externalRemoteHintWithParams")
                    : t("flowEditor.taskFields.externalRemoteHint")
                )
                : t("flowEditor.taskFields.externalHumanHint")}
            </div>
          )}
        </div>
      )}

      {ownerShowsRepoFields && (
        <div className="md:col-span-2">
          <div className="grid gap-x-4 gap-y-5 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
            <div>
              <label className="label">
                {t("flowEditor.taskFields.claudeRepoPath")}
              </label>
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  placeholder={t("flowEditor.taskFields.claudeRepoPlaceholder")}
                  value={row.ownerRepo}
                  readOnly={ownerLocked}
                  onChange={(e) => patchOwnerRepo(e.target.value)}
                  onFocus={onRepoPathEditStart}
                  onBlur={(e) => commitRepoPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-outline whitespace-nowrap"
                  onClick={onPickRepo}
                  disabled={pickingRepo || ownerLocked}
                >
                  {t("flowEditor.taskFields.pickDirButton")}
                </button>
                <button
                  type="button"
                  className="btn-outline whitespace-nowrap"
                  onClick={() => void onOpenRepo()}
                  disabled={!row.ownerRepo.trim()}
                >
                  {t("flowEditor.taskFields.openDirButton")}
                </button>
              </div>
            </div>
            <div>
              <label className="label">
                {t("flowEditor.taskFields.targetBranch")}
              </label>
              <select
                className="select"
                value={row.ownerTargetBranch}
                disabled={ownerLocked || !branchEditable || branchLoading || !row.ownerRepo.trim()}
                onChange={(e) => onChange({ ownerTargetBranch: e.target.value })}
              >
                {!row.ownerTargetBranch && (
                  <option value="">
                    {t("flowEditor.taskFields.pickBranch")}
                  </option>
                )}
                {row.ownerTargetBranch &&
                  !branchOptions.includes(row.ownerTargetBranch) && (
                  <option value={row.ownerTargetBranch}>{row.ownerTargetBranch}</option>
                )}
                {branchOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              {branchHelperText && (
                <div className="text-xs text-ink-500 mt-1">{branchHelperText}</div>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="md:col-span-2 border-t border-ink-100 dark:border-ink-400" aria-hidden />

      <div className="md:col-span-2">
        <label className="label">{t("flowEditor.taskFields.derivedFlows")}</label>
        <p className="mb-2 text-xs text-ink-500">
          {t("flowEditor.taskFields.derivedFlowsHint")}
        </p>
        <div className="space-y-2">
          {(row.derivedFlows ?? []).map((flow, idx) => (
            <div
              key={flow.id}
              className="flex items-center gap-2 rounded-md border border-ink-200 bg-surface px-3 py-2 dark:border-ink-400"
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                onClick={() => setDerivedEditing(idx)}
              >
                <div className="truncate text-sm font-medium text-ink-900">
                  {flow.flowName || flow.flowId}
                </div>
                <div className="truncate text-xs text-ink-500">
                  {flow.baseUrl}
                  {flow.paramFields.length > 0
                    ? ` · ${t("flowEditor.taskFields.derivedFlowParamSummary", {
                        fields: flow.paramFields.join(", "),
                      })}`
                    : ""}
                </div>
              </button>
              {!readOnly && (
                <button
                  type="button"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-400 hover:bg-rose-50 hover:text-rose-600"
                  title={t("flowEditor.taskFields.derivedFlowRemove")}
                  aria-label={t("flowEditor.taskFields.derivedFlowRemove")}
                  onClick={() =>
                    onChange({
                      derivedFlows: (row.derivedFlows ?? []).filter((_, i) => i !== idx),
                    })
                  }
                >
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
          {!readOnly && (
            <button
              type="button"
              className="btn-outline"
              onClick={() => setDerivedEditing(-1)}
            >
              {t("flowEditor.taskFields.derivedFlowAdd")}
            </button>
          )}
        </div>
      </div>

      {derivedEditing !== null && (
        <DerivedFlowModal
          initial={
            derivedEditing >= 0 ? (row.derivedFlows ?? [])[derivedEditing] ?? null : null
          }
          readOnly={readOnly}
          runInputFields={runInputFields}
          takenIds={[
            ...tasks.map((r) => r.id),
            ...(row.derivedFlows ?? [])
              .filter((_, i) => i !== derivedEditing)
              .map((f) => f.id),
          ]}
          onCancel={() => setDerivedEditing(null)}
          onSave={(flow) => {
            const list = [...(row.derivedFlows ?? [])];
            if (derivedEditing >= 0) list[derivedEditing] = flow;
            else list.push(flow);
            onChange({ derivedFlows: list });
            setDerivedEditing(null);
          }}
        />
      )}

      <Modal
        open={remoteCallInfoOpen}
        onClose={() => setRemoteCallInfoOpen(false)}
        title={t("flowEditor.taskFields.externalRemoteCallInfoModalTitle")}
        width="max-w-2xl"
      >
        <textarea
          className="textarea h-44 font-mono text-xs"
          value={remoteCallInfoDraft}
          placeholder={t("flowEditor.taskFields.externalRemoteCallInfoPlaceholder")}
          onChange={(e) => {
            setRemoteCallInfoDraft(e.target.value);
            setRemoteCallInfoError(null);
          }}
        />
        {remoteCallInfoError && (
          <div className="mt-2 text-sm text-rose-700">{remoteCallInfoError}</div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="btn-outline"
            onClick={() => setRemoteCallInfoOpen(false)}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={applyRemoteCallInfoDraft}
          >
            {t("flowEditor.taskFields.externalRemoteCallInfoApply")}
          </button>
        </div>
      </Modal>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Multi-select dropdown for dependsOn
// ──────────────────────────────────────────────────────────────────────


function MultiSelect({
  options,
  selected,
  onChange,
  placeholder,
  disabled,
  renderLabel,
}: {
  options: string[];
  selected: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Optional label resolver. Defaults to the option value itself. */
  renderLabel?: (value: string) => string;
}) {
  const labelFor = (v: string) => (renderLabel ? renderLabel(v) : v);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  function toggle(v: string) {
    onChange(
      selected.includes(v)
        ? selected.filter((x) => x !== v)
        : [...selected, v],
    );
    setOpen(false);
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="input text-left flex items-center justify-between"
        disabled={disabled}
        onClick={() => setOpen((x) => !x)}
      >
        <span className="truncate">
          {selected.length === 0
            ? placeholder ?? "Select…"
            : selected.map(labelFor).join(", ")}
        </span>
        <span className="text-ink-400">▾</span>
      </button>
      {open && (
        <div className="absolute z-10 mt-1 w-full max-h-48 overflow-auto rounded-md border border-ink-200 bg-surface shadow-card dark:border-ink-400 dark:bg-ink-200 dark:shadow-lg">
          {options.length === 0 ? (
            <div className="px-3 py-2 text-xs text-ink-500">
              (no other tasks yet)
            </div>
          ) : (
            options.map((o) => (
              <label
                key={o}
                className="flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-ink-50 dark:hover:bg-white/5 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={selected.includes(o)}
                  onChange={() => toggle(o)}
                />
                <span>{labelFor(o)}</span>
              </label>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────
// Dependency graph
// ──────────────────────────────────────────────────────────────────────

/**
 * Compact SVG visualization of the task DAG: layered (Sugiyama-lite)
 * columns by longest-path depth, barycenter row order, content-centered
 * in the viewBox. Summary pins to the rightmost column. Hovering a dot
 * reveals the full subject in a floating tooltip.
 *
 * Pure-DOM SVG keeps the bundle lean (no D3 / Cytoscape). Layout is
 * deterministic and shared with the Run task board via ``layoutDagLayered``.
 */
/** SVG node/edge colors for the dependency graph. SVG attributes can't read
 *  Tailwind utility classes, so we switch the literal palette by theme. The
 *  dark variant mirrors the legend chips (deep tinted fills + light strokes/
 *  text) so the graph reads on the dark canvas instead of glowing white. */
interface GraphPalette {
  edge: string;
  edgeSummary: string;
  workerFill: string;
  workerStroke: string;
  hoverFill: string;
  hoverStroke: string;
  summaryFill: string;
  summaryStroke: string;
  summaryGlyph: string;
  rootFill: string;
  rootStroke: string;
  rootGlyph: string;
  glowSummary: string;
  glowNode: string;
  checkpointFill: string;
  checkpointStroke: string;
  checkpointGlyph: string;
  externalFill: string;
  externalStroke: string;
  externalGlyph: string;
  /** Always-on node subject label under each dot. */
  label: string;
  labelDim: string;
  /** Dot color of the faint canvas grid. */
  grid: string;
}

const GRAPH_PALETTE_LIGHT: GraphPalette = {
  edge: "#475569",
  edgeSummary: "#ea580c",
  workerFill: "#ffffff",
  workerStroke: "#111827",
  hoverFill: "#f0f9ff",
  hoverStroke: "#0f172a",
  summaryFill: "#fff7ed",
  summaryStroke: "#ea580c",
  summaryGlyph: "#ea580c",
  rootFill: "#ecfeff",
  rootStroke: "#0891b2",
  rootGlyph: "#0891b2",
  glowSummary: "#fdba74",
  glowNode: "#67e8f9",
  checkpointFill: "#fbbf24",
  checkpointStroke: "#92400e",
  checkpointGlyph: "#78350f",
  externalFill: "#f5f3ff",
  externalStroke: "#7c3aed",
  externalGlyph: "#6d28d9",
  label: "#475569",
  labelDim: "#a8b3c4",
  grid: "rgba(15, 23, 42, 0.10)",
};

const GRAPH_PALETTE_DARK: GraphPalette = {
  edge: "#94a3b8",
  edgeSummary: "#fb923c",
  workerFill: "#1f2632",
  workerStroke: "#cbd5e1",
  hoverFill: "#10212b",
  hoverStroke: "#e2e8f0",
  summaryFill: "#3a1e0b",
  summaryStroke: "#fb923c",
  summaryGlyph: "#fdba74",
  rootFill: "#08313d",
  rootStroke: "#22d3ee",
  rootGlyph: "#67e8f9",
  glowSummary: "#fb923c",
  glowNode: "#22d3ee",
  checkpointFill: "#fbbf24",
  checkpointStroke: "#78350f",
  checkpointGlyph: "#451a03",
  externalFill: "#2e1065",
  externalStroke: "#a78bfa",
  externalGlyph: "#ddd6fe",
  label: "#94a3b8",
  labelDim: "#4b5a6e",
  grid: "rgba(148, 163, 184, 0.14)",
};

/** Trim a task subject for the always-on label under a graph node.
 *  CJK glyphs count double so mixed-language labels stay near-equal width. */
function graphNodeLabel(subject: string): string {
  const text = subject.trim();
  if (!text) return "";
  let width = 0;
  let out = "";
  for (const ch of text) {
    width += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1;
    if (width > 14) return `${out}…`;
    out += ch;
  }
  return out;
}

function DependencyGraph({ tasks }: { tasks: TaskRow[] }) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<string | null>(null);
  const C = useTheme() === "dark" ? GRAPH_PALETTE_DARK : GRAPH_PALETTE_LIGHT;

  const layout = useMemo(() => computeGraphLayout(tasks), [tasks]);
  if (layout.nodes.length === 0) return null;

  const { nodes, edges, width, height, baseRadius, colCount, fitWidth } = layout;
  const hovered = nodes.find((n) => n.id === hover);
  // Radius tracks layered gaps but stays hard-capped — sparse graphs must
  // not balloon dots just to fill the card.
  const nodeRadius = (node: Pick<GraphNode, "isSummary" | "degree">, isHover = false) => {
    const worker = Math.min(baseRadius + Math.min(1.6, node.degree * 0.35), 11);
    const scaled = node.isSummary ? Math.min(worker + 2.2, 13) : worker;
    return isHover ? scaled + 1.4 : scaled;
  };
  // Past 5 columns, lock the on-screen scale to a 5-column fit and scroll
  // the overflow instead of shrinking nodes/edges further.
  const needsHScroll = colCount > DAG_HSCROLL_COL_THRESHOLD;
  const scrollContentWidthPct = needsHScroll
    ? `${(width / Math.max(1, fitWidth)) * 100}%`
    : undefined;
  const hoveredLeft = hovered
    ? `${Math.max(2, Math.min(98, (hovered.x / Math.max(1, width)) * 100))}%`
    : "0%";
  const hoveredTop = hovered
    ? `${Math.max(2, Math.min(98, (hovered.y / Math.max(1, height)) * 100))}%`
    : "0%";

  return (
    <div className="w-full min-w-0 lg:flex-[2]">
      <div className="text-xs text-ink-500 mb-2">
        {t("flowEditor.graphTitle")}
      </div>
      <div className="min-w-0 w-full min-h-[320px] overflow-x-auto overflow-y-hidden rounded-md border border-ink-200 bg-gradient-to-br from-ink-50/40 to-surface">
        <div
          className="relative min-w-full"
          style={scrollContentWidthPct ? { width: scrollContentWidthPct } : undefined}
        >
          {/* Faint dotted grid — matches the Run board canvas for a cohesive
              "blueprint" feel across orchestration and execution views. */}
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(circle at 1px 1px, ${C.grid} 1px, transparent 0) 0 0 / 20px 20px`,
            }}
            aria-hidden
          />
          <svg
            className="relative w-full h-auto block"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="xMidYMid meet"
          >
          <defs>
            {/* Arrow markers — slim *chevron* (two-stroke open arrow), not
                a filled triangle. ``markerUnits=userSpaceOnUse`` keeps the
                stroke a constant 1.4 px regardless of the parent path's
                stroke-width. */}
            <marker
              id="csflow-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="9"
              markerHeight="9"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path
                d="M 1 2 L 9 5 L 1 8"
                fill="none"
                stroke={C.edge}
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
            <marker
              id="csflow-arrow-summary"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="10"
              markerHeight="10"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path
                d="M 1 2 L 9 5 L 1 8"
                fill="none"
                stroke={C.edgeSummary}
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
            {/* Soft brand-tinted glow used on hover + summary node. */}
            <filter id="csflow-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          {edges.map((e, i) => {
            const summaryEdge = e.toSummary;
            const stroke = summaryEdge ? C.edgeSummary : C.edge;
            const marker = summaryEdge
              ? "url(#csflow-arrow-summary)"
              : "url(#csflow-arrow)";
            // Pull the path endpoint back to the rim of the destination
            // node so the arrowhead doesn't disappear under the circle.
            const target = nodes.find((n) => n.id === e.to);
            const targetR = target ? nodeRadius(target) : 10;
            const dx = e.x2 - e.x1;
            const dy = e.y2 - e.y1;
            const dist = Math.sqrt(dx * dx + dy * dy) || 1;
            const offset = targetR + 3; // tiny gap so arrow doesn't kiss the circle
            const x2 = e.x2 - (dx / dist) * offset;
            const y2 = e.y2 - (dy / dist) * offset;
            const dim = hover && hover !== e.from && hover !== e.to;
            return (
              <path
                key={i}
                d={cubicPath(e.x1, e.y1, x2, y2)}
                stroke={stroke}
                strokeWidth={summaryEdge ? 2 : 1.8}
                fill="none"
                markerEnd={marker}
                opacity={dim ? 0.25 : 0.95}
              />
            );
          })}
          {nodes.map((n) => {
            const summary = n.isSummary;
            const external = !summary && n.isExternal;
            const root = !summary && !external && n.isRoot;
            const checkpoint = !summary && n.requiresHumanCheckpoint;
            const isHover = hover === n.id;
            // Dim nodes outside the hovered node's direct neighbourhood so a
            // dependency chain pops out (edges already dim the same way).
            const dimNode = hover !== null
              && hover !== n.id
              && !edges.some(
                (e) =>
                  (e.from === hover && e.to === n.id)
                  || (e.to === hover && e.from === n.id),
              );
            // Node radius scales gently with degree so hub tasks stand out
            // in busier networks without dwarfing the leaves.
            const r = nodeRadius(n, isHover);
            // Palette:
            //   - Summary: warm orange (action / terminal)
            //   - Root:    cyan-teal   (entry points — "start here")
            //   - Worker:  neutral grey (intermediate steps)
            const fill = summary
              ? C.summaryFill
              : external
              ? C.externalFill
              : root
              ? C.rootFill
              : isHover
              ? C.hoverFill
              : C.workerFill;
            const stroke = summary
              ? C.summaryStroke
              : external
              ? C.externalStroke
              : root
              ? C.rootStroke
              : isHover
              ? C.hoverStroke
              : C.workerStroke;
            return (
              <g
                key={n.id}
                transform={`translate(${n.x}, ${n.y})`}
                onMouseEnter={() => setHover(n.id)}
                onMouseLeave={() =>
                  setHover((cur) => (cur === n.id ? null : cur))
                }
                style={{ cursor: "default" }}
                className="transition-opacity duration-200"
                opacity={dimNode ? 0.3 : 1}
              >
                {(isHover || summary) && (
                  <circle
                    r={r + 6}
                    fill={summary ? C.glowSummary : C.glowNode}
                    opacity={summary ? 0.25 : 0.35}
                    filter="url(#csflow-glow)"
                  />
                )}
                <circle
                  r={r}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={summary ? 2.4 : external ? 2 : root ? 2 : 1.8}
                />
                {summary && (
                  <text
                    y={4}
                    textAnchor="middle"
                    fontSize={11}
                    fontWeight="700"
                    fill={C.summaryGlyph}
                  >
                    ★
                  </text>
                )}
                {root && (
                  <text
                    y={4}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight="700"
                    fill={C.rootGlyph}
                  >
                    ▶
                  </text>
                )}
                {external && (
                  <text
                    y={4}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight="700"
                    fill={C.externalGlyph}
                  >
                    ⎔
                  </text>
                )}
                {checkpoint && (
                  <g>
                    <circle
                      cx={r * 0.74}
                      cy={-r * 0.74}
                      r={3.6}
                      fill={C.checkpointFill}
                      stroke={C.checkpointStroke}
                      strokeWidth={1}
                    />
                    <text
                      x={r * 0.74}
                      y={-r * 0.74 + 1.5}
                      textAnchor="middle"
                      fontSize={5.5}
                      fontWeight="700"
                      fill={C.checkpointGlyph}
                    >
                      !
                    </text>
                  </g>
                )}
                {/* Always-on subject snippet so the DAG is readable without
                    hovering every node (full subject stays in the tooltip). */}
                <text
                  y={r + 12}
                  textAnchor="middle"
                  fontSize={9}
                  fill={dimNode ? C.labelDim : C.label}
                  pointerEvents="none"
                >
                  {graphNodeLabel(n.subject) || t("flowEditor.rowUntitled")}
                </text>
              </g>
            );
          })}
          </svg>
          {hovered && (
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md bg-ink-900 px-2 py-1 text-xs text-ink-50 shadow-md whitespace-nowrap"
              style={{ left: hoveredLeft, top: hoveredTop }}
            >
              {hovered.subject || t("flowEditor.rowUntitled")}
            </div>
          )}
        </div>
      </div>
      <div className="mt-2 flex items-center gap-4 text-[11px] text-ink-500">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-cyan-600 bg-cyan-50" />
          {t("flowEditor.graphLegendRoot")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-ink-900 bg-surface" />
          {t("flowEditor.graphLegendTask")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-flex h-3 w-3 items-center justify-center rounded-full border border-amber-700 bg-amber-300 text-[9px] font-bold text-amber-900">
            !
          </span>
          {t("flowEditor.graphLegendCheckpoint")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-flex h-3 w-3 items-center justify-center rounded-full border-2 border-violet-600 bg-violet-50 text-[8px] font-bold text-violet-700">
            ⎔
          </span>
          {t("flowEditor.graphLegendExternal")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-orange-500 bg-orange-50" />
          {t("flowEditor.graphLegendSummary")}
        </span>
      </div>
    </div>
  );
}


interface GraphNode {
  id: string;
  subject: string;
  isSummary: boolean;
  requiresHumanCheckpoint: boolean;
  /** True iff this task has no incoming dependencies (root of the DAG).
   *  Used to tint the node so the user can tell where execution begins. */
  isRoot: boolean;
  /** External execution node (human / webhook / remote ClawsomeFlow). */
  isExternal: boolean;
  x: number;
  y: number;
  /** Connection count (in + out). Drives node size. */
  degree: number;
}
interface GraphEdge {
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  toSummary: boolean;
}

/**
 * Layered DAG layout (Sugiyama-lite) via ``layoutDagLayered`` — shared with
 * the Run task board so editor preview and live board stay visually aligned.
 * ``DependencyGraph`` already wraps this in ``useMemo``.
 */
function computeGraphLayout(tasks: TaskRow[]): {
  nodes: GraphNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
  baseRadius: number;
  colCount: number;
  fitWidth: number;
} {
  const usableTasks = tasks.filter((r) => r.id.trim());
  if (usableTasks.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      baseRadius: 8,
      colCount: 0,
      fitWidth: 0,
    };
  }
  const byId = new Map<string, TaskRow>();
  for (const r of usableTasks) byId.set(r.id, r);

  const degree = new Map<string, number>();
  for (const r of usableTasks) degree.set(r.id, 0);
  for (const r of usableTasks) {
    for (const dep of r.dependsOn) {
      if (!byId.has(dep)) continue;
      degree.set(dep, (degree.get(dep) ?? 0) + 1);
      degree.set(r.id, (degree.get(r.id) ?? 0) + 1);
    }
  }

  const laid = layoutDagLayered(
    usableTasks.map((r) => ({
      id: r.id,
      dependsOn: r.dependsOn,
      isSummary: r.isLeaderSummary,
    })),
    {
      minWidth: 320,
      minHeight: 280,
      padX: 56,
      padY: 48,
      // Lock on-screen node scale to a 4-column-wide layout even when sparse.
      minDisplayCols: 4,
    },
  );

  const outNodes: GraphNode[] = usableTasks.map((r) => {
    const pos = laid.positions.get(r.id)!;
    const deps = r.dependsOn.filter((d) => byId.has(d));
    return {
      id: r.id,
      subject: r.subject.trim(),
      isSummary: r.isLeaderSummary,
      requiresHumanCheckpoint: !r.isLeaderSummary && !!r.requiresHumanCheckpoint,
      isRoot: !r.isLeaderSummary && deps.length === 0,
      isExternal: isExternalKind(r.ownerKind),
      x: pos.x,
      y: pos.y,
      degree: degree.get(r.id) ?? 0,
    };
  });
  const positions = new Map(outNodes.map((n2) => [n2.id, n2] as const));
  const outEdges: GraphEdge[] = [];
  for (const r of usableTasks) {
    for (const dep of r.dependsOn) {
      const from = positions.get(dep);
      const to = positions.get(r.id);
      if (!from || !to) continue;
      outEdges.push({
        from: dep,
        to: r.id,
        x1: from.x,
        y1: from.y,
        x2: to.x,
        y2: to.y,
        toSummary: !!byId.get(r.id)?.isLeaderSummary,
      });
    }
  }

  return {
    nodes: outNodes,
    edges: outEdges,
    width: laid.width,
    height: laid.height,
    baseRadius: laid.suggestedNodeRadius,
    colCount: laid.colCount,
    fitWidth: laid.fitWidth,
  };
}

/**
 * Gently bowed cubic edge from (x1,y1) to (x2,y2): leaves the source and
 * enters the target horizontally so the DAG reads left→right as "flow".
 * The bend scales with the horizontal span and is capped so short edges
 * stay near-straight (arrow-marker orientation remains correct).
 */
function cubicPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = x2 - x1;
  const bend = Math.max(14, Math.min(60, Math.abs(dx) * 0.4));
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}


// ── Validation ───────────────────────────────────────────────────────


function validate(
  rows: TaskRow[],
  messages: ValidationMessages,
  openclawIds: Set<string>,
  hermesIds: Set<string>,
  customIds: Set<string>,
  runInputFields: string[] = [],
): { rowKey?: string; message: string }[] {
  const issues: { rowKey?: string; message: string }[] = [];
  const validRunInputFields = new Set(
    runInputFields.map((f) => f.trim()).filter(Boolean),
  );
  const ids = new Set<string>();
  const ownerRepoBranch = new Map<string, { repo: string; branch: string }>();
  const ownerConflictReported = new Set<string>();
  // A FlowAgent id is global within a flow regardless of platform: rowsToSpec
  // keys agents by ownerId alone, so two rows sharing an id but with different
  // kinds would silently collapse into one agent. Surface that as an error
  // instead (mirrors the backend DUPLICATE_AGENT_ID cross-platform check).
  const ownerKindById = new Map<string, string>();
  const crossKindReported = new Set<string>();
  const summary = rows.filter((r) => r.isLeaderSummary);
  if (summary.length === 0) {
    issues.push({ message: messages.pickOneSummary });
  }
  if (summary.length > 1) {
    issues.push({ message: messages.onlyOneSummary });
  }
  // The summary must depend on at least one upstream task (it reviews and
  // reports on them). Global (not per-row) so it blocks save without
  // duplicating the row-level summaryNoDepsWarning hint. Backend enforces this
  // too (SUMMARY_NO_DEPENDENCY).
  if (summary.length === 1 && summary[0].dependsOn.length === 0) {
    issues.push({ message: messages.summaryNeedsDependency });
  }
  const leaderKey = summary[0] ? ownerKey(summary[0]) : null;
  // Only flag stale OpenClaw refs once we've actually loaded the list —
  // otherwise the first render would mark every reference broken.
  const checkOpenclawExistence = openclawIds.size > 0;
  const checkHermesExistence = hermesIds.size > 0;
  const checkCustomExistence = customIds.size > 0;

  for (const r of rows) {
    if (!r.id.trim()) {
      issues.push({ rowKey: r.rowKey, message: messages.taskIdRequired });
    } else if (!ID_PATTERN.test(r.id)) {
      issues.push({ rowKey: r.rowKey, message: messages.taskIdPattern });
    } else if (ids.has(r.id)) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.duplicateTaskId(r.id),
      });
    } else {
      ids.add(r.id);
    }
    const subjectLabel = r.subject.trim() || r.id;
    if (!r.subject.trim()) {
      issues.push({ rowKey: r.rowKey, message: messages.subjectRequired });
    }
    // Description must contain an instruction body — without one the
    // worker / leader dispatch prompt has nothing to act on. A remote Flow
    // node carries none (the remote Flow follows its own instructions).
    if (!isRemoteFlowRow(r) && !r.description.trim()) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.descriptionRequired(subjectLabel),
      });
    }
    if (!isOwnerKind(r.ownerKind)) {
      issues.push({ rowKey: r.rowKey, message: messages.ownerKindRequired });
      continue;
    }
    if (
      !isExternalKind(r.ownerKind)
      && r.ownerIsTemporary
      && !isNonOpenclawKind(r.ownerKind)
    ) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.ownerKindUnavailable({
          subject: subjectLabel,
          kindLabel: r.ownerKind,
        }),
      });
      continue;
    }
    if (
      !isExternalKind(r.ownerKind)
      && !r.ownerIsTemporary
      && !isPersistentOwnerKind(r.ownerKind)
    ) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.ownerKindUnavailable({
          subject: subjectLabel,
          kindLabel: r.ownerKind,
        }),
      });
      continue;
    }
    if (isExternalKind(r.ownerKind)) {
      if (!r.externalChannel) {
        issues.push({
          rowKey: r.rowKey,
          message: messages.externalChannelRequired(subjectLabel),
        });
      } else if (r.externalChannel === "webhook" && !r.externalEndpointUrl.trim()) {
        issues.push({
          rowKey: r.rowKey,
          message: messages.externalEndpointRequired(subjectLabel),
        });
      } else if (
        r.externalChannel === "remote_csflow"
        && (
          !r.externalBaseUrl.trim()
          || (!remoteCsflowConfigured(r) && !r.externalRemoteCallInfo.trim())
        )
      ) {
        // Need a reachable base URL (operator-typed) plus a pasted call-info
        // blob when not yet wired. Already-wired rows keep flowId/pairTokenRef.
        issues.push({
          rowKey: r.rowKey,
          message: messages.externalRemoteFieldsRequired(subjectLabel),
        });
      } else if (
        r.externalChannel === "remote_csflow"
        && r.externalRemoteParamFields.length > 0
        && r.dependsOn.length === 0
        && r.externalRemoteParamFields.some((f) => {
          const literal = (r.externalInputValues[f] ?? "").trim();
          const ref = (r.externalInputParamRefs[f] ?? "").trim();
          return !literal && (!ref || !validRunInputFields.has(ref));
        })
      ) {
        issues.push({
          rowKey: r.rowKey,
          message: messages.externalRemoteParamsRequiredWhenRoot(subjectLabel),
        });
      }
    }
    if (!r.ownerId.trim()) {
      issues.push({
        rowKey: r.rowKey,
        message:
          r.ownerKind === "openclaw"
            ? messages.pickOpenclawAgent
            : messages.ownerAgentNameRequired,
      });
    } else if (!ID_PATTERN.test(r.ownerId.trim())) {
      issues.push({ rowKey: r.rowKey, message: messages.ownerAgentIdPattern });
    } else if (
      r.ownerKind === "openclaw" &&
      checkOpenclawExistence &&
      !openclawIds.has(r.ownerId.trim())
    ) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.openclawAgentMissing(subjectLabel, r.ownerId.trim()),
      });
    } else if (
      // Persistent Hermes owner must reference a real Hermes profile. Temporary
      // agents are ad-hoc (no managed store) and skip this check.
      r.ownerKind === "hermes" &&
      !r.ownerIsTemporary &&
      checkHermesExistence &&
      !hermesIds.has(r.ownerId.trim())
    ) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.hermesAgentMissing(subjectLabel, r.ownerId.trim()),
      });
    } else if (
      // Custom owner must reference a live registry row (same loaded-yet
      // guard as the OpenClaw/Hermes checks above). Only EXISTENCE is checked:
      // whether the registered command actually runs is the user's own
      // responsibility, so there is no availability gate anywhere.
      isCustomKind(r.ownerKind) &&
      checkCustomExistence &&
      !customIds.has(customRefOf(r.ownerKind))
    ) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.customAgentMissing(
          subjectLabel,
          customRefOf(r.ownerKind),
        ),
      });
    }
    if (r.ownerId.trim() && ID_PATTERN.test(r.ownerId.trim())) {
      const oid = r.ownerId.trim();
      const prevKind = ownerKindById.get(oid);
      if (prevKind === undefined) {
        ownerKindById.set(oid, r.ownerKind);
      } else if (prevKind !== r.ownerKind && !crossKindReported.has(oid)) {
        crossKindReported.add(oid);
        issues.push({
          rowKey: r.rowKey,
          message: messages.duplicateAgentIdCrossKind(oid),
        });
      }
    }
    if (isNonOpenclawKind(r.ownerKind) && !r.ownerRepo.trim()) {
      issues.push({ rowKey: r.rowKey, message: messages.claudeRepoRequired });
    }
    if (isNonOpenclawKind(r.ownerKind) && !r.ownerTargetBranch.trim()) {
      issues.push({ rowKey: r.rowKey, message: messages.claudeTargetBranchRequired });
    }
    if (isNonOpenclawKind(r.ownerKind) && r.ownerId.trim()) {
      const ownerKey = `${r.ownerKind}:${r.ownerId.trim()}`;
      const repo = r.ownerRepo.trim();
      const branch = r.ownerTargetBranch.trim();
      const prev = ownerRepoBranch.get(ownerKey);
      if (!prev) {
        ownerRepoBranch.set(ownerKey, { repo, branch });
      } else if (
        (!sameRepoPathForCompare(prev.repo, repo) || prev.branch !== branch)
        && !ownerConflictReported.has(ownerKey)
      ) {
        ownerConflictReported.add(ownerKey);
        issues.push({
          rowKey: r.rowKey,
          message: messages.ownerRepoBranchMismatch(r.ownerId.trim()),
        });
      }
    }
    if (leaderKey && !r.isLeaderSummary && ownerKey(r) === leaderKey) {
      issues.push({
        rowKey: r.rowKey,
        message: messages.leaderCannotOwnNonSummary,
      });
    }
  }
  const cycle = detectTaskCycle(rows);
  if (cycle.length > 0) {
    issues.push({ message: messages.cycleDetected(cycle.join(" -> ")) });
  }
  return issues;
}


function detectTaskCycle(rows: TaskRow[]): string[] {
  const graph = new Map<string, string[]>();
  const allIds = new Set(
    rows
      .map((r) => r.id.trim())
      .filter((id) => ID_PATTERN.test(id)),
  );
  for (const r of rows) {
    const id = r.id.trim();
    if (!id || !allIds.has(id) || graph.has(id)) continue;
    graph.set(id, r.dependsOn.filter((d) => allIds.has(d)));
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  function visit(node: string): string[] | null {
    visiting.add(node);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      if (visiting.has(dep)) {
        const start = stack.indexOf(dep);
        const cycle = stack.slice(start);
        cycle.push(dep);
        return cycle;
      }
      if (!visited.has(dep) && graph.has(dep)) {
        const hit = visit(dep);
        if (hit) return hit;
      }
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
    return null;
  }

  for (const node of graph.keys()) {
    if (visited.has(node)) continue;
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return [];
}

// ── rowsToSpec / specToRows ──────────────────────────────────────────


/** Placeholder stamped into the reconstructed call-info blob when reloading
 *  an already-wired remote_csflow node. Must NOT be re-posted to
 *  /api/flows/remote-targets (would overwrite the real secret). */
const REMOTE_CALL_INFO_SECRET_PLACEHOLDER =
  "(已注册，如需更新请粘贴新的调用信息)";

/** A remote ClawsomeFlow node runs another Flow on that Flow's own goal and
 *  node instructions, so it takes no description / output-summary text. */
function isRemoteFlowRow(row: Pick<TaskRow, "ownerKind" | "externalChannel">): boolean {
  return row.ownerKind === "external" && row.externalChannel === "remote_csflow";
}

/** Failure criteria are for agent executors only: a person judges for
 *  themselves and a remote Flow takes no instructions. On the leader summary
 *  they mean the whole Flow failed (the run ends "failed" instead of pausing). */
function rowUsesFailureCriteria(
  row: Pick<TaskRow, "ownerKind" | "externalChannel" | "isLeaderSummary">,
): boolean {
  return !(
    row.ownerKind === "external"
    && (row.externalChannel === "human" || row.externalChannel === "remote_csflow")
  );
}

function remoteCsflowConfigured(row: TaskRow): boolean {
  return !!(
    row.externalBaseUrl.trim()
    && row.externalFlowId.trim()
    && row.externalPairTokenRef.trim()
  );
}

function isPlaceholderPairSecret(secret: string | undefined | null): boolean {
  const s = (secret || "").trim();
  if (!s) return true;
  if (s === REMOTE_CALL_INFO_SECRET_PLACEHOLDER) return true;
  // Reconstructed / display-only secrets are wrapped in parentheses.
  return s.startsWith("(") && s.endsWith(")");
}

/** Sync format check for the pasted remote-call-info blob (blur / save). */
function parseRemoteCallInfoBlob(
  raw: string,
):
  | { ok: true; info: RemoteCallInfo; paramFields: string[] }
  | { ok: false; reason: "empty" | "json" | "shape" } {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "empty" };
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "json" };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "json" };
  }
  const flowId = String(parsed.flowId ?? parsed.flow_id ?? "").trim();
  const pairTokenName = String(
    parsed.pairTokenName ?? parsed.pair_token_name ?? "",
  ).trim();
  const pairSecret = String(
    parsed.pairSecret ?? parsed.pair_secret ?? "",
  ).trim();
  if (!flowId || !pairTokenName || !pairSecret) {
    return { ok: false, reason: "shape" };
  }
  const rawFields = parsed.paramFields ?? parsed.param_fields;
  const paramFields = Array.isArray(rawFields)
    ? rawFields.map((f) => String(f ?? "").trim()).filter(Boolean)
    : [];
  return {
    ok: true,
    info: {
      schemaVersion: Number(parsed.schemaVersion ?? parsed.schema_version ?? 1) || 1,
      kind: String(parsed.kind ?? "csflow.remote_call_info"),
      baseUrl: String(parsed.baseUrl ?? parsed.base_url ?? ""),
      flowId,
      flowName: String(parsed.flowName ?? parsed.flow_name ?? ""),
      flowDescription: String(
        parsed.flowDescription ?? parsed.flow_description ?? "",
      ),
      paramFields,
      pairTokenName,
      pairSecret,
    },
    paramFields,
  };
}

/** True when *url* looks like an absolute http(s) base the scheduler can use. */
function isValidExternalBaseUrl(url: string): boolean {
  const raw = url.trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * On "保存子任务": if the operator pasted a fresh remote-call-info blob,
 * register the outbound credential and fill flowId/pairTokenRef/
 * remoteParamFields. The reachable base URL is ALWAYS taken from the
 * operator-typed ``externalBaseUrl`` field (paste blob baseUrl is ignored
 * when empty / untrusted). Already-wired rows with a placeholder secret
 * skip re-register but still accept a base URL edit.
 */
async function registerRemoteCallInfoOnSave(
  row: TaskRow,
  t: (key: string, opts?: Record<string, string>) => string,
): Promise<{ ok: true; row: TaskRow } | { ok: false; error: string }> {
  const out = await registerRemoteCallInfo(
    {
      raw: row.externalRemoteCallInfo,
      baseUrl: row.externalBaseUrl,
      flowId: row.externalFlowId,
      pairTokenRef: row.externalPairTokenRef,
    },
    t,
  );
  if (!out.ok) return out;
  if (!out.registered) {
    return { ok: true, row: { ...row, externalBaseUrl: out.baseUrl } };
  }
  // Target Flow with no param fields → clear any leftover manual inputs;
  // the param hand-off UI/protocol is skipped entirely in that case.
  const fields = out.registered.paramFields || [];
  return {
    ok: true,
    row: {
      ...row,
      externalBaseUrl: out.baseUrl,
      externalFlowId: out.registered.flowId,
      externalPairTokenRef: out.registered.pairTokenRef,
      externalRemoteParamFields: fields,
      externalRemoteFlowName: (out.registered.flowName || "").trim(),
      externalRemoteFlowDescription: (out.registered.flowDescription || "").trim(),
      externalInputValues:
        fields.length > 0
          ? reconcileExternalInputValues(fields, row.externalInputValues)
          : {},
      externalInputParamRefs:
        fields.length > 0
          ? reconcileExternalInputParamRefs(fields, row.externalInputParamRefs)
          : {},
    },
  };
}

/**
 * Register a pasted remote-call-info blob (remote_csflow node or derived
 * flow). ``registered`` is null when nothing new was pasted and the existing
 * wiring (flowId + pairTokenRef) is kept — only a base-URL correction applies.
 */
async function registerRemoteCallInfo(
  input: { raw: string; baseUrl: string; flowId: string; pairTokenRef: string },
  t: (key: string, opts?: Record<string, string>) => string,
): Promise<
  | {
      ok: true;
      baseUrl: string;
      registered: Awaited<ReturnType<typeof api.registerRemoteTarget>> | null;
    }
  | { ok: false; error: string }
> {
  const userBaseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  if (!userBaseUrl) {
    return {
      ok: false,
      error: t("flowEditor.taskFields.externalBaseUrlRequired"),
    };
  }
  const wired = !!(input.flowId.trim() && input.pairTokenRef.trim());
  const raw = input.raw.trim();
  if (!raw) {
    if (wired) return { ok: true, baseUrl: userBaseUrl, registered: null };
    return {
      ok: false,
      error: t("flowEditor.taskFields.externalRemoteCallInfoEmpty"),
    };
  }
  let parsed: RemoteCallInfo;
  try {
    parsed = JSON.parse(raw) as RemoteCallInfo;
  } catch {
    return {
      ok: false,
      error: t("flowEditor.taskFields.externalRemoteCallInfoInvalid"),
    };
  }
  if (isPlaceholderPairSecret(parsed.pairSecret)) {
    // Display-only blob from a previous save — keep the already-registered
    // wiring (credential) and accept a base-URL correction.
    if (wired) return { ok: true, baseUrl: userBaseUrl, registered: null };
    return {
      ok: false,
      error: t("flowEditor.taskFields.externalRemoteCallInfoEmpty"),
    };
  }
  try {
    // Operator-typed URL wins — blob baseUrl is often empty or an SSH-tunnel
    // Host that the origin process cannot reach.
    const registered = await api.registerRemoteTarget({
      ...parsed,
      baseUrl: userBaseUrl,
    });
    return { ok: true, baseUrl: userBaseUrl, registered };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof ApiError ? e.message : String(e),
    };
  }
}

/** Keep operator-entered values when remote param-field names change. */
function reconcileExternalInputValues(
  fields: string[],
  existing: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    out[f] = existing[f] ?? "";
  }
  return out;
}

/** Keep passthrough bindings whose remote field still exists. */
function reconcileExternalInputParamRefs(
  fields: string[],
  existing: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const source = (existing[f] ?? "").trim();
    if (source) out[f] = source;
  }
  return out;
}

/** Build FlowAgent.external.inputs from per-field draft values (non-empty only). */
function buildExternalInputs(
  values: Record<string, string>,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    const trimmed = (v ?? "").trim();
    if (!k.trim() || !trimmed) continue;
    out[k] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Build FlowAgent.external.inputParamRefs (non-empty bindings only). */
function buildExternalInputParamRefs(
  refs: Record<string, string>,
  allowedLocalFields: string[],
): Record<string, string> | null {
  const allowed = new Set(allowedLocalFields.map((f) => f.trim()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [remoteField, localField] of Object.entries(refs)) {
    const remote = remoteField.trim();
    const local = (localField ?? "").trim();
    if (!remote || !allowed.has(local)) continue;
    out[remote] = local;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function rowsToSpec(
  rows: TaskRow[],
  runInputFields: string[] = [],
  baseVariables: Record<string, string> = {},
  customOptions: CustomAgentSummary[] = [],
): FlowSpec {
  const customById = new Map(customOptions.map((a) => [a.id, a]));
  const byKey = new Map<string, FlowAgent>();
  for (const r of rows) {
    const k = r.ownerId.trim();
    if (!k) continue;
    if (!isOwnerKind(r.ownerKind)) continue;
    if (byKey.has(k)) continue;
    const isLeader = r.isLeaderSummary;
    const agent: FlowAgent =
      r.ownerKind === "openclaw"
        ? {
            id: r.ownerId.trim(),
            kind: "openclaw" as AgentKind,
            isLeader,
            repo: null,
            targetBranch: null,
            // OpenClaw is always a persistent agent.
            isTemporary: false,
          }
        : r.ownerKind === "external"
        ? {
            id: r.ownerId.trim(),
            kind: "external" as AgentKind,
            // External nodes can never lead; no worktree/branch either.
            isLeader: false,
            repo: null,
            targetBranch: null,
            isTemporary: false,
            external: {
              channel: (r.externalChannel || "human") as ExternalChannel,
              endpointUrl: r.externalEndpointUrl.trim() || null,
              baseUrl: r.externalBaseUrl.trim() || null,
              flowId: r.externalFlowId.trim() || null,
              pairTokenRef: r.externalPairTokenRef.trim() || null,
              inputs: buildExternalInputs(r.externalInputValues),
              inputParamRefs:
                r.externalChannel === "remote_csflow"
                  ? buildExternalInputParamRefs(
                      r.externalInputParamRefs,
                      runInputFields,
                    )
                  : null,
              remoteParamFields:
                r.externalChannel === "remote_csflow"
                && r.externalRemoteParamFields.length > 0
                  ? r.externalRemoteParamFields
                  : null,
              remoteFlowName:
                r.externalChannel === "remote_csflow"
                  ? r.externalRemoteFlowName.trim() || null
                  : null,
              remoteFlowDescription:
                r.externalChannel === "remote_csflow"
                  ? r.externalRemoteFlowDescription.trim() || null
                  : null,
              assignee: r.externalAssignee.trim() || null,
              replyBaseUrl:
                r.externalChannel === "human"
                  ? r.externalReplyBaseUrl.trim().replace(/\/+$/, "") || null
                  : null,
              notifyWebhookUrl:
                r.externalChannel === "human"
                  ? r.externalNotifyWebhookUrl.trim() || null
                  : null,
              dispatchCommand:
                r.externalChannel === "human"
                  ? parseDispatchCommandLines(r.externalDispatchCommand)
                  : null,
            },
          }
        : isCustomKind(r.ownerKind)
        ? (() => {
            // Dual write (reference + snapshot): customAgentRef points at the
            // registry row (the backend re-resolves argv from it at run time)
            // while command/resumeCommand carry the save-time argv snapshot so
            // an older backend — which ignores customAgentRef — still runs the
            // spec via the pre-existing inline kind=custom path.
            const ref = customRefOf(r.ownerKind);
            const reg = customById.get(ref);
            return {
              id: r.ownerId.trim(),
              kind: "custom" as AgentKind,
              isLeader,
              customAgentRef: ref,
              command: reg ? [...reg.spawnArgv] : [],
              resumeCommand:
                reg && reg.resumeArgv.length > 0 ? [...reg.resumeArgv] : null,
              repo: r.ownerRepo.trim(),
              targetBranch: r.ownerTargetBranch.trim(),
              // Custom agents reuse the temporary (ad-hoc) validation path —
              // persistent platforms stay OpenClaw/Hermes only.
              isTemporary: true,
            } satisfies FlowAgent;
          })()
        : {
            id: r.ownerId.trim(),
            kind: r.ownerKind as AgentKind,
            isLeader,
            repo: r.ownerRepo.trim(),
            targetBranch: r.ownerTargetBranch.trim(),
            isTemporary: !!r.ownerIsTemporary,
          };
    byKey.set(k, agent);
  }
  const summary = rows.find((r) => r.isLeaderSummary);
  if (summary) {
    const leaderKey = summary.ownerId.trim();
    for (const [k, a] of byKey) {
      a.isLeader = k === leaderKey;
    }
  }

  const tasks: FlowTask[] = rows.map((r) => ({
    id: r.id.trim(),
    ownerAgentId: r.ownerId.trim(),
    subject: r.subject.trim(),
    description: isRemoteFlowRow(r) ? "" : r.description,
    outputSummaryRequirement: isRemoteFlowRow(r)
      ? null
      : r.outputSummaryRequirement.trim() || null,
    requiresHumanCheckpoint: !r.isLeaderSummary && !!r.requiresHumanCheckpoint,
    // Developer-mode per-task auto-merge (default true). OpenClaw is forced
    // on; external nodes have no worktree so the flag is meaningless — keep
    // it true so no "pending PR" style logic can ever consider them.
    // "提交PR" (submitPr) is fully independent (both on = merge + PR).
    devAutoMerge:
      r.ownerKind === "openclaw" || r.ownerKind === "external"
        ? true
        : r.autoMerge !== false,
    devSubmitPr:
      r.ownerKind === "openclaw" || r.ownerKind === "external"
        ? false
        : !!r.submitPr,
    failureCriteria: rowUsesFailureCriteria(r)
      ? (r.failureCriteria ?? []).map((c) => c.trim()).filter(Boolean)
      : [],
    derivedFlows: (r.derivedFlows ?? []).map(derivedFlowToSpec),
    dependsOn: r.dependsOn,
    isLeaderSummary: r.isLeaderSummary,
    timeoutSeconds: r.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  }));

  // Seed variables from the Flow's persisted spec so keys owned by OTHER
  // surfaces survive an editor save (e.g. csflow.notify_webhooks written by
  // the Flow-list notify dialog, or keys added by a newer backend). The
  // editor-owned keys (param_fields / easy_mode / dev_mode) are re-derived on
  // top by setRunInputFields / setEasyMode / setDevMode.
  return setRunInputFields(
    { agents: Array.from(byKey.values()), tasks, variables: { ...baseVariables } },
    runInputFields,
  );
}


// ──────────────────────────────────────────────────────────────────────
// AI Decompose modal — auto-starts on open (no input form).
// ──────────────────────────────────────────────────────────────────────


interface DecomposeProposal {
  agents: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
}

const DECOMPOSE_MODAL_TIMEOUT_SECONDS = 1800;


function DecomposeModal({
  open,
  goal,
  leaderKind,
  leaderId,
  leaderRepo,
  leaderTargetBranch,
  existingRows,
  openclawAgents,
  onCancellingChange,
  onClose,
  onApply,
}: {
  open: boolean;
  goal: string;
  leaderKind: OwnerKindDraft;
  leaderId: string;
  leaderRepo: string;
  leaderTargetBranch: string;
  existingRows: TaskRow[];
  openclawAgents: OpenclawAgentSummary[];
  onCancellingChange?: (cancelling: boolean) => void;
  onClose: () => void;
  onApply: (proposal: DecomposeProposal) => void;
}) {
  const { t, i18n } = useTranslation();
  const [requestId, setRequestId] = useSessionBackedState<string | null>(
    "flow-editor:decompose-request-id",
    null,
    { isClosed: (value) => value === null },
  );
  const [status, setStatus] = useState<DecomposeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [localTimeout, setLocalTimeout] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => {
    onCancellingChange?.(open && cancelling);
  }, [cancelling, onCancellingChange, open]);
  const [applying, setApplying] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [dispatchStarted, setDispatchStarted] = useState(false);
  /** Wall-clock seconds since the modal opened. Drives the "elapsed
   *  N s" counter so the user can see the wait is alive. Stops as soon
   *  as the request hits a terminal state. */
  const [elapsedSec, setElapsedSec] = useState(0);
  const startRunKeyRef = useRef<string | null>(null);
  const statusTerminal =
    status !== null
    && (
      status.status === "succeeded"
      || status.status === "failed"
      || status.status === "timed_out"
    );
  const timedOutLocally = localTimeout && !statusTerminal;

  // Auto-start a decompose request as soon as the modal opens.
  useEffect(() => {
    if (!open) {
      startRunKeyRef.current = null;
      setRequestId(null);
      setStatus(null);
      setError(null);
      setLocalTimeout(false);
      setCancelling(false);
      setConfirmCloseOpen(false);
      setDispatchStarted(false);
      setElapsedSec(0);
      return;
    }
    const normalizedGoal = goal.trim();
    const normalizedLeaderId = leaderId.trim();
    const normalizedLeaderRepo = leaderRepo.trim();
    const normalizedLeaderTargetBranch = leaderTargetBranch.trim();
    // Refresh restore path: if a request id is already persisted and this
    // isn't an explicit retry, re-attach polling instead of starting again.
    if (requestId && retrySeq === 0) return;
    // Flow data may hydrate asynchronously after refresh; avoid firing a
    // doomed request before required fields are ready.
    if (!normalizedGoal || !normalizedLeaderId) {
      startRunKeyRef.current = null;
      return;
    }
    if (isNonOpenclawKind(leaderKind) && !normalizedLeaderRepo) {
      startRunKeyRef.current = null;
      return;
    }
    // React StrictMode replays effects in development. Guard by logical
    // run-key so a single open/retry cycle only starts one backend request.
    const runKey = [
      `retry:${retrySeq}`,
      `goal:${normalizedGoal}`,
      `leader:${leaderKind}:${normalizedLeaderId}`,
      `repo:${normalizedLeaderRepo}`,
      `target:${normalizedLeaderTargetBranch}`,
    ].join("|");
    if (startRunKeyRef.current === runKey) return;
    startRunKeyRef.current = runKey;
    setRequestId(null);
    setStatus(null);
    setError(null);
    setLocalTimeout(false);
    setCancelling(false);
    setDispatchStarted(true);
    setElapsedSec(0);
    const resultLanguage = i18n.resolvedLanguage?.startsWith("zh") ? "zh" : "en";
    let cancelled = false;
    (async () => {
      try {
        const r = await api.startDecompose({
          goal: normalizedGoal,
          leaderAgentId: normalizedLeaderId,
          // Custom composite kinds never reach here (decomposeDisabledReason
          // blocks the modal), but narrow the type for the API payload anyway.
          leaderKind:
            isOwnerKind(leaderKind) && !isCustomKind(leaderKind)
              ? leaderKind
              : undefined,
          leaderRepo: isNonOpenclawKind(leaderKind) ? normalizedLeaderRepo : null,
          leaderTargetBranch: isNonOpenclawKind(leaderKind)
            ? normalizedLeaderTargetBranch
            : null,
          existingAgents: rowsToHintAgents(existingRows),
          existingTasks: rowsToHintTasks(existingRows),
          resultLanguage,
        });
        if (cancelled) return;
        setRequestId(r.requestId);
      } catch (e) {
        if (cancelled) return;
        setDispatchStarted(false);
        setError(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    goal,
    leaderKind,
    leaderId,
    leaderRepo,
    leaderTargetBranch,
    requestId,
    retrySeq,
    setRequestId,
  ]);

  // 1-Hz elapsed counter — visible feedback that the wait is alive.
  // Tied to ``open`` + terminal status so it doesn't keep ticking once
  // the leader's response has landed (or failed / timed out).
  useEffect(() => {
    if (!open) return;
    if (statusTerminal || localTimeout) return;
    const id = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [localTimeout, open, statusTerminal]);

  // Client-side guardrail: if the request still has no terminal result
  // after 30 minutes, stop waiting and surface a retry action.
  useEffect(() => {
    if (!open || !requestId) return;
    if (localTimeout || statusTerminal) return;
    if (elapsedSec < DECOMPOSE_MODAL_TIMEOUT_SECONDS) return;
    setLocalTimeout(true);
  }, [elapsedSec, localTimeout, open, requestId, statusTerminal]);

  // Poll status while a request is in flight.
  useEffect(() => {
    if (!requestId || localTimeout) return;
    let cancelled = false;
    async function tick() {
      try {
        const s = await api.decomposeStatus(requestId!);
        if (cancelled) return;
        setStatus(s);
        if (
          s.status === "succeeded" ||
          s.status === "failed" ||
          s.status === "timed_out"
        ) {
          return;
        }
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof ApiError ? e.message : String(e));
        return;
      }
      setTimeout(tick, 1000);
    }
    tick();
    return () => {
      cancelled = true;
    };
  }, [localTimeout, requestId]);

  function applyProposal() {
    if (!requestId || !status?.resultAgents || !status?.resultTasks) return;
    setApplying(true);
    setError(null);
    void api
      .applyDecompose(requestId)
      .then((r) => {
        onApply({ agents: r.agents, tasks: r.tasks });
      })
      .catch((e) => {
        setError(e instanceof ApiError ? `${e.code}: ${e.message}` : String(e));
      })
      .finally(() => {
        setApplying(false);
      });
  }

  function retryDecompose() {
    setRequestId(null);
    setStatus(null);
    setError(null);
    setLocalTimeout(false);
    setCancelling(false);
    setConfirmCloseOpen(false);
    setDispatchStarted(false);
    setElapsedSec(0);
    startRunKeyRef.current = null;
    setRetrySeq((v) => v + 1);
  }

  async function cancelDecompose() {
    if (!requestId) return;
    if (cancelling) return;
    setCancelling(true);
    try {
      await api.cancelDecompose(requestId);
      onClose();
      return;
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : String(e);
      setError(t("flowEditor.decompose.cancelFailed", { message: msg }));
    }
    setCancelling(false);
  }

  const badgeStatus = timedOutLocally ? "timed_out" : status?.status ?? null;
  const cancelActionVisible = (dispatchStarted || Boolean(requestId)) && !statusTerminal;
  const cancelActionEnabled = cancelActionVisible && Boolean(requestId) && !cancelling;
  const shouldConfirmClose = cancelActionVisible;

  function requestModalClose() {
    if (!shouldConfirmClose) {
      onClose();
      return;
    }
    setConfirmCloseOpen(true);
  }

  async function confirmModalClose() {
    setConfirmCloseOpen(false);
    if (!cancelActionEnabled) {
      onClose();
      return;
    }
    await cancelDecompose();
  }

  return (
    <Modal
      open={open}
      onClose={requestModalClose}
      title={t("flowEditor.decompose.title")}
      width="max-w-2xl"
    >
      <div className="space-y-3">
        <p className="text-sm text-ink-600">{t("flowEditor.decompose.hint")}</p>
        {leaderKind === "openclaw" && openclawAgents.length === 0 && (
          <ErrorBox>{t("flowEditor.decompose.leaderEmpty")}</ErrorBox>
        )}
        {error && <ErrorBox>{error}</ErrorBox>}

        {!status && !error && !timedOutLocally && (
          <div className="space-y-2">
            <Loading
              label={t("flowEditor.decompose.polling", { seconds: elapsedSec })}
            />
            <p className="text-xs text-ink-500">
              {t("flowEditor.decompose.waitingHint")}
            </p>
          </div>
        )}

        {badgeStatus && (
          <div className="flex items-center gap-2 text-sm">
            {requestId && (
              <code className="text-xs font-mono text-ink-500">{requestId}</code>
            )}
            <StatusPill status={badgeStatus} />
          </div>
        )}

        {status?.status === "succeeded" && status.resultTasks && (
          <>
            <div className="text-sm text-ink-700">
              ✅ {t("flowEditor.decompose.result")}:{" "}
              {t("flowEditor.decompose.resultCounts", {
                taskCount: status.resultTasks.length,
                agentCount: status.resultAgents?.length ?? 0,
              })}
            </div>
            <pre className="text-xs bg-ink-900 text-ink-100 rounded-md p-3 overflow-auto max-h-72">
{JSON.stringify({ agents: status.resultAgents, tasks: status.resultTasks }, null, 2)}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                className="btn-outline"
                onClick={requestModalClose}
              >
                {t("common.close")}
              </button>
              <button
                className="btn-primary"
                onClick={applyProposal}
                disabled={applying}
              >
                ⬇ {applying ? t("flowEditor.decompose.applying") : t("flowEditor.decompose.apply")}
              </button>
            </div>
          </>
        )}

        {(timedOutLocally
          || (status && (status.status === "failed" || status.status === "timed_out"))) && (
            <>
              <ErrorBox>
                {timedOutLocally
                  ? t("flowEditor.decompose.timeoutFailed")
                  : t("flowEditor.decompose.failed", {
                    message:
                      status?.errorMessage?.trim() ||
                      status?.errorCode ||
                      t("common.failed"),
                  })}
              </ErrorBox>
              <div className="flex justify-end gap-2">
                <button
                  className="btn-outline"
                  onClick={requestModalClose}
                >
                  {t("common.close")}
                </button>
                {(timedOutLocally || status?.status === "timed_out") && (
                  <button className="btn-primary" onClick={retryDecompose}>
                    {t("flowEditor.decompose.retry")}
                  </button>
                )}
              </div>
            </>
          )}

        {status &&
          !timedOutLocally &&
          !["succeeded", "failed", "timed_out"].includes(status.status) && (
            <div className="space-y-2">
              <Loading
                label={t("flowEditor.decompose.polling", {
                  seconds: elapsedSec,
                })}
              />
              <p className="text-xs text-ink-500">
                {t("flowEditor.decompose.waitingHint")}
              </p>
            </div>
          )}

        {confirmCloseOpen && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3">
            <p className="text-sm text-amber-900">
              {t("flowEditor.decompose.confirmCancelClose")}
            </p>
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                className="btn-outline"
                onClick={() => setConfirmCloseOpen(false)}
              >
                {t("common.no")}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => {
                  void confirmModalClose();
                }}
              >
                {t("flowEditor.decompose.confirmCancel")}
              </button>
            </div>
          </div>
        )}

        {cancelActionVisible && (
          <div className="flex justify-end pt-2">
            <button
              type="button"
              className="btn-outline"
              onClick={() => setConfirmCloseOpen(true)}
              disabled={!cancelActionEnabled}
            >
              {cancelling ? t("flowEditor.decompose.cancelling") : t("flowEditor.decompose.cancelDecompose")}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}


/** Convert task rows → minimal hint dicts the decomposer skill can read. */
/** Carry each existing task's derived flows over to the proposed task with the
 *  same id; every other proposed task starts with none. */
function keepDerivedFlowsById(proposed: TaskRow[], existing: TaskRow[]): TaskRow[] {
  const byId = new Map(existing.map((r) => [r.id.trim(), r.derivedFlows ?? []]));
  return proposed.map((r) => ({ ...r, derivedFlows: byId.get(r.id.trim()) ?? [] }));
}

function derivedFlowFromSpec(flow: DerivedFlow): DerivedFlowDraft {
  const paramFields = flow.remoteParamFields ?? [];
  return {
    id: flow.id,
    baseUrl: flow.baseUrl ?? "",
    flowId: flow.flowId ?? "",
    pairTokenRef: flow.pairTokenRef ?? "",
    flowName: flow.remoteFlowName ?? "",
    flowDescription: flow.remoteFlowDescription ?? "",
    paramFields,
    inputValues: reconcileExternalInputValues(paramFields, flow.inputs ?? {}),
    inputParamRefs: reconcileExternalInputParamRefs(paramFields, flow.inputParamRefs ?? {}),
  };
}

function derivedFlowToSpec(flow: DerivedFlowDraft): DerivedFlow {
  const inputs: Record<string, string> = {};
  const refs: Record<string, string> = {};
  for (const field of flow.paramFields) {
    const ref = (flow.inputParamRefs[field] ?? "").trim();
    const value = (flow.inputValues[field] ?? "").trim();
    if (ref) refs[field] = ref;
    else if (value) inputs[field] = value;
  }
  return {
    id: flow.id,
    baseUrl: flow.baseUrl.trim(),
    flowId: flow.flowId.trim(),
    pairTokenRef: flow.pairTokenRef.trim(),
    remoteFlowName: flow.flowName.trim() || null,
    remoteFlowDescription: flow.flowDescription.trim() || null,
    remoteParamFields: flow.paramFields.length > 0 ? flow.paramFields : null,
    inputs: Object.keys(inputs).length > 0 ? inputs : null,
    inputParamRefs: Object.keys(refs).length > 0 ? refs : null,
  };
}

function rowsToHintTasks(rows: TaskRow[]): Record<string, unknown>[] {
  return rows
    .filter((r) => r.id || r.subject)
    .map((r) => ({
      id: r.id,
      subject: r.subject,
      ownerAgentId: r.ownerId,
      dependsOn: r.dependsOn,
      isLeaderSummary: r.isLeaderSummary,
      derivedFlows: (r.derivedFlows ?? []).map(derivedFlowToSpec),
    }));
}


/** Squash duplicate (kind, id) tuples into hint agents. */
function rowsToHintAgents(rows: TaskRow[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    if (!r.ownerId.trim()) continue;
    const key = ownerKey(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: r.ownerId,
      kind: r.ownerKind,
      repo: isNonOpenclawKind(r.ownerKind) ? r.ownerRepo : null,
      targetBranch: isNonOpenclawKind(r.ownerKind)
        ? r.ownerTargetBranch.trim()
        : null,
      isLeader: r.isLeaderSummary,
    });
  }
  return out;
}


/** Hydrate a decomposer proposal into editor TaskRow[]. */
function proposalToRows(
  proposal: DecomposeProposal,
  openclawOptions: OpenclawAgentSummary[],
  hermesOptions: HermesAgentSummary[],
  leaderContext?: {
    id: string;
    kind: OwnerKindDraft;
    repo: string;
    targetBranch: string;
  },
): TaskRow[] {
  const registeredOpenclawIds = new Set(openclawOptions.map((agent) => agent.id));
  const byId = new Map<
    string,
    {
      kind: OwnerKind;
      repo: string;
      targetBranch: string;
      isTemporary: boolean;
      externalChannel: ExternalChannelDraft;
      externalAssignee: string;
    }
  >();
  for (const a of proposal.agents) {
    const aid = String(a.id ?? "").trim();
    if (!aid) continue;
    const kind: OwnerKind = toOwnerKind(a.kind);
    if (kind === "openclaw" && !registeredOpenclawIds.has(aid)) {
      continue;
    }
    // External execution nodes: the AI decomposer only ever proposes the "human"
    // channel (webhook / remote_csflow need endpoints + secrets it lacks). Ignore
    // any other channel defensively so a bad proposal can't smuggle one in.
    if (kind === "external") {
      const ext = (a.external ?? {}) as Record<string, unknown>;
      const channel = String(ext.channel ?? "").trim();
      if (channel !== "human") continue;
      byId.set(aid, {
        kind: "external",
        repo: "",
        targetBranch: "",
        isTemporary: false,
        externalChannel: "human",
        externalAssignee: String(ext.assignee ?? "").trim(),
      });
      continue;
    }
    const repo = String(a.repo ?? "");
    const rawBranch = a.targetBranch ?? a.target_branch;
    const targetBranch =
      rawBranch === null || rawBranch === undefined
        ? ""
        : String(rawBranch).trim();
    // Temporariness is derived from the registry, NOT from the decomposer's
    // self-reported flag (which it often gets wrong). A Hermes agent is
    // persistent ONLY when it matches a registered managed Hermes profile; an
    // unregistered Hermes id (e.g. one the decomposer invented) is temporary —
    // exactly like Claude/Codex/Cursor — so it never trips the managed-existence
    // check on save. OpenClaw is persistent only when registered in runtime.
    const isTemporary =
      kind === "openclaw"
        ? false
        : kind === "hermes"
        ? !hermesOptions.some((h) => h.id === aid)
        : true;
    byId.set(aid, {
      kind,
      repo,
      targetBranch,
      isTemporary,
      externalChannel: "",
      externalAssignee: "",
    });
  }
  for (const a of openclawOptions) {
    if (!byId.has(a.id)) {
      byId.set(a.id, {
        kind: "openclaw",
        repo: "",
        targetBranch: "",
        isTemporary: false,
        externalChannel: "",
        externalAssignee: "",
      });
    }
  }

  const normalizedLeaderId = leaderContext?.id.trim() ?? "";
  if (leaderContext && normalizedLeaderId && isOwnerKind(leaderContext.kind)) {
    const ctxKind = leaderContext.kind;
    if (needsRepoBranchFields(ctxKind)) {
      const existing = byId.get(normalizedLeaderId);
      byId.set(normalizedLeaderId, {
        kind: ctxKind,
        // Backend apply restores editor bindings into proposal.agents — those
        // win over the leader picker snapshot passed as fallback context.
        repo: (existing?.repo ?? "").trim() || leaderContext.repo.trim(),
        targetBranch:
          (existing?.targetBranch ?? "").trim() || leaderContext.targetBranch.trim(),
        isTemporary:
          ctxKind !== "openclaw"
          && !hermesOptions.some((h) => h.id === normalizedLeaderId),
        externalChannel: "",
        externalAssignee: "",
      });
    }
  }

  return proposal.tasks.map((tk) => {
    let ownerId = String(tk.ownerAgentId ?? tk.owner_agent_id ?? "").trim();
    if (ownerId && !byId.has(ownerId)) {
      ownerId = "";
    }
    const meta = ownerId
      ? byId.get(ownerId) ?? {
          kind: "claude" as OwnerKind,
          repo: "",
          targetBranch: "",
          isTemporary: true,
          externalChannel: "" as ExternalChannelDraft,
          externalAssignee: "",
        }
      : {
          kind: "claude" as OwnerKind,
          repo: "",
          targetBranch: "",
          isTemporary: true,
          externalChannel: "" as ExternalChannelDraft,
          externalAssignee: "",
        };
    const dependsOn = Array.isArray(tk.dependsOn ?? tk.depends_on)
      ? ((tk.dependsOn ?? tk.depends_on) as unknown[]).map(String)
      : [];
    return {
      rowKey: newRowKey(),
      id: String(tk.id ?? "").trim(),
      subject: String(tk.subject ?? "").trim(),
      description: String(tk.description ?? ""),
      outputSummaryRequirement: String(
        tk.outputSummaryRequirement ?? tk.output_summary_requirement ?? "",
      ),
      requiresHumanCheckpoint: !!(
        tk.requiresHumanCheckpoint ?? tk.requires_human_checkpoint
      ),
      autoMerge: meta.kind === "openclaw"
        ? true
        : (tk.devAutoMerge ?? tk.dev_auto_merge) !== false,
      submitPr: meta.kind === "openclaw"
        ? false
        : !!(tk.devSubmitPr ?? tk.dev_submit_pr),
      failureCriteria: Array.isArray(tk.failureCriteria ?? tk.failure_criteria)
        ? ((tk.failureCriteria ?? tk.failure_criteria) as unknown[]).map(String)
        : [],
      // Never taken from the AI: restored from the editor's own task with the
      // same id when the proposal is applied (the AI holds no credentials).
      derivedFlows: [],
      ownerKind: meta.kind,
      ownerId,
      ownerRepo: isNonOpenclawKind(meta.kind) ? meta.repo : "",
      ownerTargetBranch: isNonOpenclawKind(meta.kind)
        ? meta.targetBranch
        : "",
      ownerIsTemporary: meta.kind !== "openclaw" && meta.isTemporary,
      // The AI decomposer may propose a "human" external node; the other two
      // channels (webhook / remote_csflow) it never proposes (no endpoints/secrets).
      externalChannel: meta.externalChannel,
      externalEndpointUrl: "",
      externalBaseUrl: "",
      externalFlowId: "",
      externalPairTokenRef: "",
      externalRemoteCallInfo: "",
      externalRemoteParamFields: [],
      externalRemoteFlowName: "",
      externalRemoteFlowDescription: "",
      externalInputValues: {},
      externalInputParamRefs: {},
      externalAssignee: meta.externalAssignee,
      externalReplyBaseUrl: "",
      externalNotifyWebhookUrl: "",
      externalDispatchCommand: "",
      dependsOn,
      isLeaderSummary: !!(tk.isLeaderSummary ?? tk.is_leader_summary),
      timeoutSeconds: Number(
        tk.timeoutSeconds ?? tk.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
      ),
    };
  });
}


function specToRows(spec: FlowSpec): TaskRow[] {
  const byId = new Map<string, FlowAgent>();
  for (const a of spec.agents) byId.set(a.id, a);
  return spec.tasks.map((tk) => {
    const a = byId.get(tk.ownerAgentId);
    // kind=custom maps to the composite `custom:{ref}` owner kind. A legacy
    // inline custom agent (no ref — never UI-authored) falls back to using its
    // own agent id as the ref; validate() will flag it as unregistered so the
    // user re-picks a registered custom agent.
    // A task whose agent is missing (an imported, incomplete Flow) has no
    // platform yet — leave it unpicked rather than guessing one.
    const ownerKind: OwnerKindDraft =
      a === undefined
        ? ""
        : a.kind === "custom"
        ? customKindOf((a.customAgentRef ?? "").trim() || a.id)
        : toOwnerKind(a.kind);
    return {
      rowKey: newRowKey(),
      id: tk.id,
      subject: tk.subject,
      description: tk.description ?? "",
      outputSummaryRequirement: tk.outputSummaryRequirement ?? "",
      requiresHumanCheckpoint: !!tk.requiresHumanCheckpoint,
      autoMerge: ownerKind === "openclaw"
        ? true
        : tk.devAutoMerge !== false,
      submitPr: ownerKind === "openclaw" ? false : !!tk.devSubmitPr,
      failureCriteria: tk.failureCriteria ?? [],
      derivedFlows: (tk.derivedFlows ?? []).map(derivedFlowFromSpec),
      ownerKind,
      ownerId: tk.ownerAgentId,
      ownerRepo: isNonOpenclawKind(ownerKind) ? a?.repo ?? "" : "",
      ownerTargetBranch: isNonOpenclawKind(ownerKind)
        ? (a?.targetBranch ?? "")
        : "",
      // OpenClaw is never temporary; otherwise honor the persisted flag. A
      // MISSING flag (legacy pre-0.1.13 spec) defaults to temporary — matching
      // proposalToRows — so an unregistered legacy agent renders as a text input
      // instead of a blank managed dropdown. The 0.1.13b7 upgrade migration
      // backfills explicit values, so this only matters before that runs.
      ownerIsTemporary:
        ownerKind !== "openclaw"
        && ownerKind !== "external"
        && (a?.isTemporary ?? true),
      externalChannel: (
        ownerKind === "external" ? a?.external?.channel ?? "" : ""
      ) as ExternalChannelDraft,
      externalEndpointUrl: a?.external?.endpointUrl ?? "",
      externalBaseUrl: a?.external?.baseUrl ?? "",
      externalFlowId: a?.external?.flowId ?? "",
      externalPairTokenRef: a?.external?.pairTokenRef ?? "",
      // Reconstruct a (secret-free) display blob from the saved node so the
      // operator can see what's wired without re-pasting; a new paste
      // re-registers with a fresh secret on "保存子任务".
      externalRemoteCallInfo:
        ownerKind === "external"
        && a?.external?.channel === "remote_csflow"
        && (a?.external?.baseUrl || a?.external?.flowId)
          ? JSON.stringify(
              {
                kind: "csflow.remote_call_info",
                flowId: a?.external?.flowId ?? "",
                flowName: a?.external?.remoteFlowName ?? "",
                flowDescription: a?.external?.remoteFlowDescription ?? "",
                paramFields: a?.external?.remoteParamFields ?? [],
                pairTokenName: a?.external?.pairTokenRef ?? "",
                pairSecret: REMOTE_CALL_INFO_SECRET_PLACEHOLDER,
              },
              null,
              2,
            )
          : "",
      externalRemoteParamFields: a?.external?.remoteParamFields ?? [],
      externalRemoteFlowName: a?.external?.remoteFlowName ?? "",
      externalRemoteFlowDescription: a?.external?.remoteFlowDescription ?? "",
      externalInputValues: reconcileExternalInputValues(
        a?.external?.remoteParamFields ?? [],
        a?.external?.inputs ?? {},
      ),
      externalInputParamRefs: reconcileExternalInputParamRefs(
        a?.external?.remoteParamFields ?? [],
        a?.external?.inputParamRefs ?? {},
      ),
      externalAssignee: a?.external?.assignee ?? "",
      externalReplyBaseUrl: a?.external?.replyBaseUrl ?? "",
      externalNotifyWebhookUrl: a?.external?.notifyWebhookUrl ?? "",
      externalDispatchCommand: (a?.external?.dispatchCommand ?? []).join("\n"),
      dependsOn: tk.dependsOn ?? [],
      isLeaderSummary: !!tk.isLeaderSummary,
      timeoutSeconds: tk.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
    };
  });
}


// ──────────────────────────────────────────────────────────────────────
// Merge-existing-flows modal
// ──────────────────────────────────────────────────────────────────────


interface ConflictHit {
  flowName: string;
  taskSubject: string;
  taskId: string;
  agentId: string;
}

/**
 * Multi-select picker over the user's existing Flows. On confirm:
 *   1. Fetch each selected Flow's full detail.
 *   2. Refuse if any non-summary task in the source set is owned by an
 *      OpenClaw agent whose id equals the current leader (the source
 *      flow would violate the "leader-only-owns-summary" invariant once
 *      imported under this leader).
 *   3. Hand the validated details to the parent for the actual merge.
 */
function MergeFlowsModal({
  currentFlowId,
  leaderId,
  onCancel,
  onMerge,
}: {
  /** Flow currently being edited — excluded from the candidate list to
   *  prevent "merge a flow into itself". ``null`` while creating a new
   *  flow (in that case every existing flow is a candidate). */
  currentFlowId: string | null;
  leaderId: string;
  onCancel: () => void;
  onMerge: (details: FlowDetail[]) => void;
}) {
  const { t } = useTranslation();
  const { alert } = useDialog();
  const [items, setItems] = useState<FlowSummary[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  useEffect(() => {
    api
      .listFlows()
      .then((r) => setItems(r.items))
      .catch((e) => {
        setLoadError(e instanceof ApiError ? e.message : String(e));
      });
  }, []);

  function toggle(id: string) {
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function onMergeClick() {
    if (selected.size === 0) {
      setMergeError(t("flowEditor.mergeModal.noSelection"));
      return;
    }
    setMergeError(null);
    setMerging(true);
    try {
      // Fetch all selected flow details in parallel; preserve user
      // selection order via the items list (newest-first per backend).
      const ids = Array.from(selected);
      const settled = await Promise.allSettled(ids.map((id) => api.getFlow(id)));
      const details: FlowDetail[] = [];
      const failed: { id: string; name: string }[] = [];
      for (let i = 0; i < ids.length; i += 1) {
        const result = settled[i];
        if (result.status === "fulfilled") {
          details.push(result.value);
        } else {
          const meta = (items ?? []).find((f) => f.id === ids[i]);
          failed.push({ id: ids[i], name: meta?.name ?? ids[i] });
        }
      }
      if (failed.length > 0) {
        setMergeError(
          t("flowEditor.mergeModal.partialFailure", {
            count: failed.length,
            names: failed.map((f) => f.name).join(", "),
          }),
        );
        return;
      }

      // Conflict check: aggregate ALL conflicts across selected flows so
      // the user can fix everything at once instead of playing whack-a-
      // mole one Flow at a time.
      const hits: ConflictHit[] = [];
      for (const flow of details) {
        const tasks = flow.spec?.tasks ?? [];
        const agents = flow.spec?.agents ?? [];
        const openclawAgentIds = new Set(
          agents
            .filter((a) => a.kind === "openclaw")
            .map((a) => a.id),
        );
        for (const tk of tasks) {
          if (tk.isLeaderSummary) continue;
          if (!openclawAgentIds.has(tk.ownerAgentId)) continue;
          if (tk.ownerAgentId === leaderId) {
            hits.push({
              flowName: flow.name,
              taskSubject: tk.subject || tk.id,
              taskId: tk.id,
              agentId: tk.ownerAgentId,
            });
          }
        }
      }
      if (hits.length > 0) {
        const lines = [t("flowEditor.mergeModal.conflictHeader")];
        for (const h of hits) {
          lines.push(
            "• " +
              t("flowEditor.mergeModal.conflictDetail", {
                flow: h.flowName,
                task: h.taskSubject,
                agent: h.agentId,
              }),
          );
        }
        void alert(lines.join("\n"));
        return;
      }

      onMerge(details);
    } finally {
      setMerging(false);
    }
  }

  const candidates = (items ?? []).filter((f) => f.id !== currentFlowId);

  return (
    <Modal
      open={true}
      onClose={() => {
        if (merging) return;
        onCancel();
      }}
      title={t("flowEditor.mergeModal.title")}
      width="max-w-3xl"
    >
      <p className="text-sm text-ink-600 mb-3">
        {t("flowEditor.mergeModal.hint")}
      </p>

      {loadError && <ErrorBox>{loadError}</ErrorBox>}
      {!items && !loadError && <Loading />}

      {items && candidates.length === 0 && (
        <div className="text-sm text-ink-500 border border-dashed border-ink-200 rounded-md px-4 py-6 text-center">
          {t("flowEditor.mergeModal.empty")}
        </div>
      )}

      {items && candidates.length > 0 && (
        <div className="border border-ink-200 rounded-md max-h-[420px] overflow-auto">
          <table className="w-full text-sm">
            <thead className="bg-ink-50 text-ink-500 sticky top-0">
              <tr>
                <th className="w-10 px-3 py-2"></th>
                <th className="text-left px-3 py-2 font-medium">
                  {t("flowEditor.mergeModal.columnName")}
                </th>
                <th className="text-left px-3 py-2 font-medium">
                  {t("flowEditor.mergeModal.columnLeader")}
                </th>
                <th className="text-left px-3 py-2 font-medium">
                  {t("flowEditor.mergeModal.columnUpdated")}
                </th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((f) => {
                const checked = selected.has(f.id);
                return (
                  <tr
                    key={f.id}
                    className="border-t border-ink-100 hover:bg-ink-50 cursor-pointer"
                    onClick={() => toggle(f.id)}
                  >
                    <td className="px-3 py-2 align-middle">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(f.id)}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </td>
                    <td className="px-3 py-2 align-middle">
                      <div className="font-medium text-ink-900">{f.name}</div>
                      {f.description && (
                        <div className="text-xs text-ink-500 mt-0.5 line-clamp-1">
                          {f.description}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 align-middle">
                      {f.leaderAgentId ? (
                        <span className="font-mono text-xs text-ink-700">
                          {f.leaderAgentId}
                        </span>
                      ) : (
                        <span className="text-xs text-ink-400">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2 align-middle text-xs text-ink-500">
                      {new Date(f.updatedAt).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {mergeError && (
        <div className="mt-3">
          <ErrorBox>{mergeError}</ErrorBox>
        </div>
      )}

      <div className="flex justify-end gap-2 mt-4">
        <button
          type="button"
          className="btn-outline"
          onClick={onCancel}
          disabled={merging}
        >
          {t("flowEditor.mergeModal.cancel")}
        </button>
        <button
          type="button"
          className="btn-primary"
          onClick={onMergeClick}
          disabled={merging || !items || selected.size === 0}
        >
          {merging
            ? t("flowEditor.mergeModal.merging")
            : t("flowEditor.mergeModal.merge")}
        </button>
      </div>
    </Modal>
  );
}
