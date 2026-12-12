/**
 * 选择器 editing in the Flow editor: the list under the tasks and the edit
 * modal. Rules live in lib/flowSelectors.ts (mirrors the backend).
 */
import { createContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FlowSelector, SelectorBranch } from "@/lib/api";
import { Modal } from "@/components/ui";
import { cn } from "@/lib/cn";
import {
  branchOf,
  collapseSelectorDeps,
  expandSelectorDeps,
  isSelectorDep,
  newBranchId,
  selectorDepId,
} from "@/lib/flowSelectors";

/** The Flow's selectors, for every task form / row that renders dependencies. */
export const SelectorsContext = createContext<FlowSelector[]>([]);

interface TaskLike {
  id: string;
  subject: string;
  isLeaderSummary: boolean;
  dependsOn: string[];
}

/** Tasks that come after the selector (they wait for it, directly or further down): never its entry or branch. */
function downstreamOf(tasks: TaskLike[], sel: FlowSelector): Set<string> {
  const outputs = new Set(sel.branches.map((b) => b.outputTaskId).filter(Boolean));
  const own = new Set(sel.branches.flatMap((b) => b.taskIds));
  const out = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of tasks) {
      const id = r.id.trim();
      if (out.has(id) || own.has(id)) continue;
      if (r.dependsOn.some((d) => outputs.has(d) || out.has(d))) {
        out.add(id);
        grew = true;
      }
    }
  }
  return out;
}

const titleOf = (tasks: TaskLike[], id: string) => {
  const task = tasks.find((r) => r.id.trim() === id);
  return task?.subject.trim() || id;
};

export function SelectorList({
  selectors,
  tasks,
  onEdit,
}: {
  selectors: FlowSelector[];
  tasks: TaskLike[];
  onEdit: (sel: FlowSelector) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-4 space-y-2">
      <div className="text-sm font-medium text-ink-800">{t("flowEditor.selectors.title")}</div>
      {selectors.map((sel) => (
        <button
          key={sel.id}
          type="button"
          className="block w-full rounded-md border border-ink-200 px-3 py-2 text-left hover:bg-ink-50/60"
          onClick={() => onEdit(sel)}
        >
          <div className="flex items-center gap-2 text-sm">
            <span className="font-medium text-ink-900">⑂ {sel.name || sel.id}</span>
            <span className="pill-default">
              {sel.mode === "human" ? t("flowEditor.selectors.modeHuman") : t("flowEditor.selectors.modeAi")}
            </span>
            <span className="text-xs text-ink-500">
              {t("flowEditor.selectors.entry")}：
              {sel.dependsOn.length ? sel.dependsOn.map((id) => titleOf(tasks, id)).join("、") : t("common.none")}
            </span>
          </div>
          <div className="mt-1 space-y-0.5 text-xs text-ink-600">
            {sel.branches.map((b) => (
              <div key={b.id}>
                <span className="font-medium">{b.name || b.id}</span>
                {b.condition.trim() && <span className="text-ink-500">（{b.condition.trim()}）</span>}：
                {b.taskIds.map((id) => titleOf(tasks, id)).join(" → ") || "—"}
                {b.outputTaskId && (
                  <span className="text-ink-500">
                    {" "}
                    · {t("flowEditor.selectors.output")}：{titleOf(tasks, b.outputTaskId)}
                  </span>
                )}
              </div>
            ))}
          </div>
        </button>
      ))}
    </div>
  );
}

export function SelectorEditModal({
  initial,
  isNew,
  selectors,
  tasks,
  onCancel,
  onSave,
  onRemove,
}: {
  initial: FlowSelector;
  isNew: boolean;
  selectors: FlowSelector[];
  tasks: TaskLike[];
  onCancel: () => void;
  onSave: (sel: FlowSelector) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<FlowSelector>(() => structuredClone(initial));
  const [error, setError] = useState<string | null>(null);
  const others = useMemo(() => selectors.filter((s) => s.id !== draft.id), [selectors, draft.id]);
  const takenElsewhere = useMemo(() => {
    const homes = branchOf(others);
    return new Set(homes.keys());
  }, [others]);
  // The tasks after this selector (as saved) stay out of its entry and branches.
  const after = useMemo(() => downstreamOf(tasks, initial), [tasks, initial]);
  const candidates = tasks.filter((r) => r.id.trim() && !r.isLeaderSummary && !after.has(r.id.trim()));
  const inBranch = (id: string) => draft.branches.some((b) => b.taskIds.includes(id));

  // Entry: plain tasks outside every selector (and not in this one), or another selector as a whole.
  const entryOptions = [
    ...candidates.map((r) => r.id.trim()).filter((id) => !takenElsewhere.has(id) && !inBranch(id)),
    ...others.map((s) => selectorDepId(s.id)),
  ];
  const entryShown = collapseSelectorDeps(draft.dependsOn, others);

  function patchBranch(idx: number, patch: Partial<SelectorBranch>) {
    setDraft((d) => ({ ...d, branches: d.branches.map((b, i) => (i === idx ? { ...b, ...patch } : b)) }));
  }

  function toggleBranchTask(idx: number, id: string) {
    setDraft((d) => {
      const branches = d.branches.map((b, i) => {
        if (i === idx) {
          const has = b.taskIds.includes(id);
          const taskIds = has ? b.taskIds.filter((x) => x !== id) : [...b.taskIds, id];
          const outputTaskId = taskIds.includes(b.outputTaskId) ? b.outputTaskId : taskIds[taskIds.length - 1] ?? "";
          return { ...b, taskIds, outputTaskId };
        }
        // A task sits in one branch only.
        if (!b.taskIds.includes(id)) return b;
        const taskIds = b.taskIds.filter((x) => x !== id);
        return { ...b, taskIds, outputTaskId: taskIds.includes(b.outputTaskId) ? b.outputTaskId : taskIds[taskIds.length - 1] ?? "" };
      });
      return { ...d, branches, dependsOn: d.dependsOn.filter((x) => x !== id) };
    });
  }

  function toggleEntry(id: string) {
    const shown = entryShown.includes(id) ? entryShown.filter((x) => x !== id) : [...entryShown, id];
    setDraft((d) => ({ ...d, dependsOn: expandSelectorDeps(shown, others) }));
  }

  function save() {
    if (!draft.name.trim()) return setError(t("flowEditor.selectors.issues.nameRequired"));
    if (draft.branches.length < 2) return setError(t("flowEditor.selectors.issues.twoBranches", { name: draft.name }));
    for (const b of draft.branches) {
      const branch = b.name.trim() || b.id;
      if (!b.name.trim()) return setError(t("flowEditor.selectors.branchNameRequired"));
      if (!b.taskIds.length) return setError(t("flowEditor.selectors.issues.branchEmpty", { name: draft.name, branch }));
      if (!b.taskIds.includes(b.outputTaskId)) return setError(t("flowEditor.selectors.issues.outputMissing", { name: draft.name, branch }));
      if (draft.mode === "ai" && !b.condition.trim()) {
        return setError(t("flowEditor.selectors.issues.conditionRequired", { name: draft.name, branch }));
      }
    }
    onSave({
      ...draft,
      name: draft.name.trim(),
      branches: draft.branches.map((b) => ({ ...b, name: b.name.trim(), condition: b.condition.trim() })),
    });
  }

  return (
    <Modal open onClose={onCancel} title={isNew ? t("flowEditor.selectors.modalTitleNew") : t("flowEditor.selectors.modalTitleEdit")} width="max-w-3xl">
      <div className="space-y-5">
        <div className="text-xs text-ink-600 bg-ink-50 rounded-md p-2 leading-relaxed">{t("flowEditor.selectors.hint")}</div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="label">{t("flowEditor.selectors.name")} *</label>
            <input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div>
            <label className="label">{t("flowEditor.selectors.mode")}</label>
            <select
              className="input"
              value={draft.mode}
              onChange={(e) => setDraft({ ...draft, mode: e.target.value === "human" ? "human" : "ai" })}
            >
              <option value="ai">{t("flowEditor.selectors.modeAi")}</option>
              <option value="human">{t("flowEditor.selectors.modeHuman")}</option>
            </select>
            <div className="mt-1 text-xs text-ink-500">
              {draft.mode === "human" ? t("flowEditor.selectors.modeHumanHint") : t("flowEditor.selectors.modeAiHint")}
            </div>
          </div>
        </div>

        <div>
          <label className="label">{t("flowEditor.selectors.entry")}</label>
          <div className="text-xs text-ink-500 mb-1">{t("flowEditor.selectors.entryHint")}</div>
          <div className="flex flex-wrap gap-2">
            {entryOptions.map((id) => (
              <label key={id} className={cn("inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs", entryShown.includes(id) ? "border-brand-400 bg-brand-50" : "border-ink-200")}>
                <input type="checkbox" checked={entryShown.includes(id)} onChange={() => toggleEntry(id)} />
                {isSelectorDep(id)
                  ? `⑂ ${others.find((s) => selectorDepId(s.id) === id)?.name || id}`
                  : titleOf(tasks, id)}
              </label>
            ))}
            {entryOptions.length === 0 && <span className="text-xs text-ink-400">{t("common.none")}</span>}
          </div>
        </div>

        <div className="space-y-3">
          {draft.branches.map((b, idx) => (
            <div key={b.id} className="rounded-md border border-ink-200 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-ink-800">{t("flowEditor.selectors.branchN", { n: idx + 1 })}</span>
                {draft.branches.length > 2 && (
                  <button
                    type="button"
                    className="ml-auto text-xs text-rose-600 hover:underline"
                    onClick={() => setDraft((d) => ({ ...d, branches: d.branches.filter((_, i) => i !== idx) }))}
                  >
                    {t("flowEditor.selectors.removeBranch")}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                <input
                  className="input"
                  placeholder={t("flowEditor.selectors.branchName")}
                  value={b.name}
                  onChange={(e) => patchBranch(idx, { name: e.target.value })}
                />
                <input
                  className="input"
                  placeholder={
                    draft.mode === "ai" ? t("flowEditor.selectors.conditionAi") : t("flowEditor.selectors.conditionHuman")
                  }
                  value={b.condition}
                  onChange={(e) => patchBranch(idx, { condition: e.target.value })}
                />
              </div>
              <div>
                <div className="text-xs text-ink-500 mb-1">{t("flowEditor.selectors.branchTasks")}</div>
                <div className="flex flex-wrap gap-2">
                  {candidates
                    .map((r) => r.id.trim())
                    .filter((id) => !takenElsewhere.has(id) && !draft.dependsOn.includes(id))
                    .map((id) => (
                      <label
                        key={id}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
                          b.taskIds.includes(id) ? "border-brand-400 bg-brand-50" : "border-ink-200",
                        )}
                      >
                        <input type="checkbox" checked={b.taskIds.includes(id)} onChange={() => toggleBranchTask(idx, id)} />
                        {titleOf(tasks, id)}
                      </label>
                    ))}
                </div>
              </div>
              {b.taskIds.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-ink-500">{t("flowEditor.selectors.output")}</span>
                  <select
                    className="input !w-auto !py-1 text-xs"
                    value={b.outputTaskId}
                    onChange={(e) => patchBranch(idx, { outputTaskId: e.target.value })}
                  >
                    {b.taskIds.map((id) => (
                      <option key={id} value={id}>
                        {titleOf(tasks, id)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          ))}
          <button
            type="button"
            className="btn-outline text-xs"
            onClick={() =>
              setDraft((d) => ({
                ...d,
                branches: [
                  ...d.branches,
                  { id: newBranchId(d.branches.map((x) => x.id)), name: "", condition: "", taskIds: [], outputTaskId: "" },
                ],
              }))
            }
          >
            {t("flowEditor.selectors.addBranch")}
          </button>
        </div>

        {error && <div className="text-sm text-rose-700">{error}</div>}
        <div className="flex items-center justify-between gap-2">
          {!isNew ? (
            <button type="button" className="btn-danger" onClick={onRemove}>
              {t("flowEditor.selectors.remove")}
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" className="btn-outline" onClick={onCancel}>
              {t("common.cancel")}
            </button>
            <button type="button" className="btn-primary" onClick={save}>
              {t("common.save")}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
