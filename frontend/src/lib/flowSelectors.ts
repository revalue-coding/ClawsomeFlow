/**
 * 选择器 (selectors) on the editor side. Mirrors backend `app/flow_selectors.py`.
 *
 * A selector packs ≥2 branches of ordinary tasks; each branch names one of its
 * tasks as its output. Whatever depends on the selector depends on the output
 * task of EVERY branch — in the editor that is shown (and picked) as one
 * dependency entry `selector:<id>`, expanded to the real ids on save.
 */
import type { FlowSelector, SelectorBranch } from "@/lib/api";

/** Dependency-list entry standing for "the whole selector". Task ids never contain ':'. */
export const SELECTOR_DEP_PREFIX = "selector:";

export const selectorDepId = (selectorId: string) => `${SELECTOR_DEP_PREFIX}${selectorId}`;

export const isSelectorDep = (id: string) => id.startsWith(SELECTOR_DEP_PREFIX);

export function selectorOutputs(sel: FlowSelector): string[] {
  return [...new Set(sel.branches.map((b) => b.outputTaskId).filter(Boolean))];
}

/** task id → [selector, branch] */
export function branchOf(selectors: FlowSelector[]): Map<string, [FlowSelector, SelectorBranch]> {
  const out = new Map<string, [FlowSelector, SelectorBranch]>();
  for (const sel of selectors) {
    for (const b of sel.branches) {
      for (const tid of b.taskIds) if (!out.has(tid)) out.set(tid, [sel, b]);
    }
  }
  return out;
}

/** Real dependency ids → display form: the full output set of a selector becomes one entry. */
export function collapseSelectorDeps(dependsOn: string[], selectors: FlowSelector[], ownSelectorId?: string): string[] {
  let out = [...dependsOn];
  for (const sel of selectors) {
    if (sel.id === ownSelectorId) continue;
    const outputs = selectorOutputs(sel);
    if (outputs.length < 2 || !outputs.every((o) => out.includes(o))) continue;
    const first = out.findIndex((d) => outputs.includes(d));
    out = out.filter((d) => !outputs.includes(d));
    out.splice(first, 0, selectorDepId(sel.id));
  }
  return out;
}

/** Display form → real dependency ids (every branch's output for a selector entry). */
export function expandSelectorDeps(ids: string[], selectors: FlowSelector[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (isSelectorDep(id)) {
      const sel = selectors.find((s) => selectorDepId(s.id) === id);
      for (const o of sel ? selectorOutputs(sel) : []) if (!out.includes(o)) out.push(o);
    } else if (!out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

/**
 * What a task may depend on, in display form. A task of a branch: only tasks of its own
 * branch (a branch is sealed; what comes before the selector arrives through its entry).
 * Any other task: tasks outside every selector, and each selector as a whole.
 */
export function dependencyOptions(
  taskId: string,
  candidates: string[],
  selectors: FlowSelector[],
): string[] {
  const homes = branchOf(selectors);
  const home = homes.get(taskId);
  if (home) {
    return candidates.filter((id) => {
      const at = homes.get(id);
      return Boolean(at && at[0].id === home[0].id && at[1].id === home[1].id);
    });
  }
  const plain = candidates.filter((id) => !homes.get(id));
  return [...plain, ...selectors.map((s) => selectorDepId(s.id))];
}

/**
 * A selector whose branch tasks still depend on something outside their branch: those
 * dependencies move to the selector's entry (where they belong), the tasks keep only
 * dependencies inside their branch.
 */
export function sealBranches<T extends { id: string; dependsOn: string[] }>(
  sel: FlowSelector,
  tasks: T[],
  selectors: FlowSelector[],
): { selector: FlowSelector; tasks: T[]; moved: boolean } {
  const homeOf = new Map(sel.branches.flatMap((b) => b.taskIds.map((id) => [id, b.id] as const)));
  const others = branchOf(selectors.filter((s) => s.id !== sel.id));
  const entry = [...sel.dependsOn];
  let moved = false;
  const next = tasks.map((t) => {
    const lane = homeOf.get(t.id.trim());
    if (!lane) return t;
    const kept = t.dependsOn.filter((d) => homeOf.get(d) === lane);
    const outside = t.dependsOn.filter((d) => !homeOf.has(d));
    if (kept.length === t.dependsOn.length) return t;
    moved = true;
    for (const d of outside) {
      // A task of another selector means that selector as a whole: all of its outputs.
      const at = others.get(d);
      for (const id of at ? selectorOutputs(at[0]) : [d]) if (!entry.includes(id)) entry.push(id);
    }
    return { ...t, dependsOn: kept };
  });
  return { selector: { ...sel, dependsOn: entry }, tasks: next, moved };
}

/**
 * Dependencies as a run executes them: every start task of a branch (no task of its
 * branch before it) also waits for the selector's entry — the backend does the same.
 */
export function withEntryDependencies<T extends { id: string; dependsOn?: string[] }>(tasks: T[], selectors: FlowSelector[]): T[] {
  if (!selectors.length) return tasks;
  const extra = new Map<string, string[]>();
  for (const sel of selectors) {
    for (const b of sel.branches) {
      const own = new Set(b.taskIds);
      for (const id of b.taskIds) {
        const task = tasks.find((t) => t.id === id);
        if (task && !(task.dependsOn ?? []).some((d) => own.has(d))) extra.set(id, sel.dependsOn);
      }
    }
  }
  return tasks.map((t) => {
    const add = (extra.get(t.id) ?? []).filter((d) => !(t.dependsOn ?? []).includes(d) && d !== t.id);
    return add.length ? { ...t, dependsOn: [...(t.dependsOn ?? []), ...add] } : t;
  });
}

/** A selector after a task id changed (rename) or went away (null). */
export function renameSelectorTask(sel: FlowSelector, from: string, to: string | null): FlowSelector {
  const swap = (ids: string[]) =>
    ids.flatMap((id) => (id === from ? (to ? [to] : []) : [id]));
  return {
    ...sel,
    dependsOn: swap(sel.dependsOn),
    branches: sel.branches.map((b) => ({
      ...b,
      taskIds: swap(b.taskIds),
      outputTaskId: b.outputTaskId === from ? (to ?? "") : b.outputTaskId,
    })),
  };
}

/** Selectors after the task set changed wholesale (AI decompose): references to gone tasks are dropped. */
export function pruneSelectors(selectors: FlowSelector[], taskIds: Set<string>): FlowSelector[] {
  return selectors.map((sel) => ({
    ...sel,
    dependsOn: sel.dependsOn.filter((id) => taskIds.has(id)),
    branches: sel.branches.map((b) => ({
      ...b,
      taskIds: b.taskIds.filter((id) => taskIds.has(id)),
      outputTaskId: taskIds.has(b.outputTaskId) ? b.outputTaskId : "",
    })),
  }));
}

export interface SelectorIssueMessages {
  nameRequired: (name: string) => string;
  twoBranches: (name: string) => string;
  branchEmpty: (name: string, branch: string) => string;
  outputMissing: (name: string, branch: string) => string;
  conditionRequired: (name: string, branch: string) => string;
  taskInTwoBranches: (subject: string) => string;
  summaryInBranch: (name: string) => string;
  crossBranchDependency: (subject: string) => string;
  outsideDependency: (subject: string, name: string) => string;
  partialDependency: (subject: string, name: string) => string;
  entryInsideItself: (name: string) => string;
}

interface TaskLike {
  id: string;
  subject: string;
  dependsOn: string[];
  isLeaderSummary: boolean;
}

/** Problems that block saving (same rules as the backend; it re-checks everything). */
export function selectorIssues(
  tasks: TaskLike[],
  selectors: FlowSelector[],
  m: SelectorIssueMessages,
): { taskId?: string; message: string }[] {
  const issues: { taskId?: string; message: string }[] = [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const label = (s: FlowSelector) => s.name.trim() || s.id;
  const seen = new Map<string, string>();
  for (const sel of selectors) {
    if (!sel.name.trim()) issues.push({ message: m.nameRequired(sel.id) });
    if (sel.branches.length < 2) issues.push({ message: m.twoBranches(label(sel)) });
    for (const b of sel.branches) {
      const bl = b.name.trim() || b.id;
      const live = b.taskIds.filter((id) => byId.has(id));
      if (!live.length) issues.push({ message: m.branchEmpty(label(sel), bl) });
      else if (!live.includes(b.outputTaskId)) issues.push({ message: m.outputMissing(label(sel), bl) });
      if (sel.mode === "ai" && !b.condition.trim()) issues.push({ message: m.conditionRequired(label(sel), bl) });
      for (const id of live) {
        const t = byId.get(id)!;
        if (t.isLeaderSummary) issues.push({ message: m.summaryInBranch(label(sel)) });
        const key = `${sel.id}/${b.id}`;
        if (seen.has(id) && seen.get(id) !== key) issues.push({ taskId: id, message: m.taskInTwoBranches(t.subject || id) });
        seen.set(id, key);
      }
    }
    const own = new Set(sel.branches.flatMap((b) => b.taskIds));
    if (sel.dependsOn.some((d) => own.has(d))) issues.push({ message: m.entryInsideItself(label(sel)) });
  }
  const homes = branchOf(selectors);
  for (const t of tasks) {
    const home = homes.get(t.id);
    // A branch is sealed: what comes before the selector arrives through its entry only.
    if (home && t.dependsOn.some((d) => !homes.has(d) || homes.get(d)![0].id !== home[0].id)) {
      issues.push({ taskId: t.id, message: m.outsideDependency(t.subject || t.id, home[0].name.trim() || home[0].id) });
    }
    for (const sel of selectors) {
      const on = t.dependsOn.filter((d) => homes.get(d)?.[0].id === sel.id);
      if (!on.length) continue;
      if (home && home[0].id === sel.id) {
        if (on.some((d) => homes.get(d)?.[1].id !== home[1].id)) {
          issues.push({ taskId: t.id, message: m.crossBranchDependency(t.subject || t.id) });
        }
        continue;
      }
      if (home) continue;
      const outputs = selectorOutputs(sel);
      if (on.length !== outputs.length || !outputs.every((o) => on.includes(o))) {
        issues.push({ taskId: t.id, message: m.partialDependency(t.subject || t.id, label(sel)) });
      }
    }
  }
  return issues;
}

/** Tasks a run leaves out, from the decisions it recorded (branchId per selector). */
export function excludedTaskIds(
  selectors: FlowSelector[] | undefined,
  decisions: { selectorId: string; branchId: string }[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const d of decisions ?? []) {
    if (!d.branchId) continue;
    const sel = (selectors ?? []).find((s) => s.id === d.selectorId);
    if (!sel || !sel.branches.some((b) => b.id === d.branchId)) continue;
    for (const b of sel.branches) if (b.id !== d.branchId) b.taskIds.forEach((id) => out.add(id));
  }
  return out;
}

export function newSelectorId(existing: string[]): string {
  for (let i = 1; ; i++) {
    const id = `selector-${i}`;
    if (!existing.includes(id)) return id;
  }
}

export function newBranchId(existing: string[]): string {
  for (let i = 1; ; i++) {
    const id = `branch-${i}`;
    if (!existing.includes(id)) return id;
  }
}
