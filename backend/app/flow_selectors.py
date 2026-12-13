"""选择器 (selectors) — the single source of truth for their structure and for
which tasks a run leaves out.

A selector packs two or more branches. Each branch is a group of ordinary
``FlowSpec.tasks`` rows with exactly one output task. Once every task of the
selector's ``depends_on`` has completed, exactly ONE branch is chosen (by the
leader, headless, or by a person); the tasks of every other branch are
*excluded*: forced to ClawTeam ``completed`` and treated as if they did not
exist (never dispatched, no completion side effects, no report handed on).
Whatever depends on the selector depends on the output task of EVERY branch,
so the chosen branch's output is the one it receives.

Structure rules (``selector_structure_errors``, enforced at save time and again
before a run starts):

* selector ids unique; at least 2 branches; branch ids unique per selector;
* every branch has at least one task, all existing, and its output task is one
  of them; no task belongs to two branches (or two selectors — no nesting);
  the leader summary is never in a branch;
* in ``ai`` mode every branch states its condition;
* a branch is sealed: a task of a branch depends only on tasks of the same
  branch. What comes before the selector reaches a branch through the
  selector's ``depends_on`` only: every *start* task of a branch (no task of
  its branch before it) waits for — and is handed the output of — those tasks
  (:func:`with_entry_dependencies` writes this into the spec a run executes);
* anything depending on a branch task of selector X from outside that branch
  (a downstream task, the summary, another selector's entry or branch) must
  depend on the output task of EVERY branch of X and on no other task of X;
* the selector's own ``depends_on`` lists existing tasks outside its branches.

Which branch a run took lives in ``run.inputs[SELECTOR_STATE_KEY]`` (see
``app.scheduler.run_metadata``); derive everything else from there with
:func:`excluded_task_ids`.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from app.models import FlowSelector, FlowSpec, SelectorMode

#: RunEvent types (on-disk contract strings — never rename).
SELECTOR_DECIDED_EVENT = "selector_decided"
SELECTOR_WAITING_EVENT = "selector_waiting"

_REPLY_RE = re.compile(r"csflow-selector\s*:\s*`?([A-Za-z0-9_-]+)`?\s+`?([A-Za-z0-9_-]+)`?", re.IGNORECASE)
_REASON_RE = re.compile(r"^\s*`?reason\s*:\s*(.+?)`?\s*$", re.IGNORECASE | re.MULTILINE)


def parse_selector_reply(output: str, selector_id: str, branch_ids: Iterable[str]) -> tuple[str | None, str]:
    """The branch a leader reply names, or None.

    Only ``csflow-selector: <selector_id> <branch_id>`` lines for THIS selector
    with a real branch id count; when the reply names more than one distinct
    branch it is ambiguous (None) — a run never guesses.
    """
    valid = set(branch_ids)
    named = [
        m.group(2) for m in _REPLY_RE.finditer(output or "")
        if m.group(1) == selector_id and m.group(2) in valid
    ]
    if not named or len(set(named)) != 1:
        return None, ""
    reasons = _REASON_RE.findall(output or "")
    return named[-1], (reasons[-1].strip() if reasons else "")[:500]


@dataclass(frozen=True)
class SelectorIndex:
    """Lookups over a spec's selectors (built once per controller / request)."""

    selectors: dict[str, FlowSelector] = field(default_factory=dict)
    #: task id → (selector id, branch id)
    branch_of: dict[str, tuple[str, str]] = field(default_factory=dict)
    #: task id → its own depends_on (as stored)
    deps: dict[str, tuple[str, ...]] = field(default_factory=dict)

    @property
    def empty(self) -> bool:
        return not self.selectors

    def outputs(self, selector_id: str) -> set[str]:
        sel = self.selectors.get(selector_id)
        return {b.output_task_id for b in sel.branches} if sel else set()

    def branch_tasks(self, selector_id: str, branch_id: str) -> set[str]:
        sel = self.selectors.get(selector_id)
        if sel is None:
            return set()
        for b in sel.branches:
            if b.id == branch_id:
                return set(b.task_ids)
        return set()

    def selector_tasks(self, selector_id: str) -> set[str]:
        sel = self.selectors.get(selector_id)
        return {t for b in sel.branches for t in b.task_ids} if sel else set()


def build_index(spec: FlowSpec) -> SelectorIndex:
    selectors: dict[str, FlowSelector] = {}
    branch_of: dict[str, tuple[str, str]] = {}
    for sel in spec.selectors or []:
        if sel.id in selectors:
            continue
        selectors[sel.id] = sel
        for b in sel.branches:
            for tid in b.task_ids:
                branch_of.setdefault(tid, (sel.id, b.id))
    return SelectorIndex(
        selectors=selectors, branch_of=branch_of,
        deps={t.id: tuple(t.depends_on) for t in spec.tasks},
    )


def selector_structure_errors(spec: FlowSpec) -> list[str]:
    """Every structural problem of the spec's selectors (empty = fine)."""
    errors: list[str] = []
    if not spec.selectors:
        return errors
    tasks = {t.id: t for t in spec.tasks}
    seen_selectors: set[str] = set()
    owner: dict[str, tuple[str, str]] = {}
    for sel in spec.selectors:
        label = f"selector {sel.id!r}"
        if sel.id in seen_selectors:
            errors.append(f"{label}: duplicate selector id")
            continue
        seen_selectors.add(sel.id)
        if sel.id in tasks:
            errors.append(f"{label}: selector id collides with a task id")
        if len(sel.branches) < 2:
            errors.append(f"{label}: needs at least 2 branches")
        branch_ids: set[str] = set()
        for b in sel.branches:
            blabel = f"{label} branch {b.id!r}"
            if b.id in branch_ids:
                errors.append(f"{blabel}: duplicate branch id")
            branch_ids.add(b.id)
            if not b.task_ids:
                errors.append(f"{blabel}: has no task")
            if b.output_task_id not in b.task_ids:
                errors.append(f"{blabel}: output task {b.output_task_id!r} is not one of its tasks")
            if sel.mode == SelectorMode.ai and not b.condition.strip():
                errors.append(f"{blabel}: the leader decides by the branch condition, which is empty")
            if len(set(b.task_ids)) != len(b.task_ids):
                errors.append(f"{blabel}: lists a task twice")
            for tid in b.task_ids:
                if tid not in tasks:
                    errors.append(f"{blabel}: unknown task {tid!r}")
                    continue
                if tasks[tid].is_leader_summary:
                    errors.append(f"{blabel}: the leader summary task {tid!r} cannot be in a branch")
                if tid in owner and owner[tid] != (sel.id, b.id):
                    errors.append(f"task {tid!r} is in more than one branch")
                owner.setdefault(tid, (sel.id, b.id))
        for dep in sel.depends_on:
            if dep not in tasks:
                errors.append(f"{label}: depends on unknown task {dep!r}")
    if errors:
        return errors

    index = build_index(spec)
    # A branch task also waits for its selector's entry (the choice is made after it).
    deps_of = {t.id: set(t.depends_on) for t in spec.tasks}
    for tid, (sid, _bid) in index.branch_of.items():
        if tid in deps_of:
            deps_of[tid] |= set(index.selectors[sid].depends_on)

    def upstream_of(start: Iterable[str]) -> set[str]:
        seen: set[str] = set()
        stack = list(start)
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            stack.extend(deps_of.get(cur, ()))
        return seen

    for sel in spec.selectors:
        own = index.selector_tasks(sel.id)
        for dep in sel.depends_on:
            if dep in own:
                errors.append(f"selector {sel.id!r}: depends on its own branch task {dep!r}")
        # The entry must be able to finish before the choice is made.
        if not set(sel.depends_on) & own and upstream_of(sel.depends_on) & own:
            errors.append(f"selector {sel.id!r}: its entry waits for one of its own branches (a loop)")
        errors.extend(_outside_dependency_errors(index, f"selector {sel.id!r}", sel.depends_on, inside=None))
    for t in spec.tasks:
        home = index.branch_of.get(t.id)
        if home is not None:
            sid, bid = home
            for dep in t.depends_on:
                dep_home = index.branch_of.get(dep)
                if dep_home is not None and dep_home[0] == sid and dep_home[1] != bid:
                    errors.append(f"task {t.id!r} (branch {bid!r}) depends on {dep!r} of another branch of selector {sid!r}")
                elif dep_home != home:
                    errors.append(
                        f"task {t.id!r} (branch {bid!r} of selector {sid!r}) depends on {dep!r} outside its branch: "
                        "what comes before a selector reaches its branches through the selector's depends_on only"
                    )
            continue
        errors.extend(_outside_dependency_errors(index, f"task {t.id!r}", t.depends_on, inside=home))
    return errors


def branch_start_ids(index: SelectorIndex, selector_id: str, branch_id: str) -> set[str]:
    """Tasks of a branch no task of the same branch comes before."""
    own = index.branch_tasks(selector_id, branch_id)
    by_id = {t: deps for t, deps in index.deps.items() if t in own}
    return {t for t in own if not any(d in own for d in by_id.get(t, ()))}


def with_entry_dependencies(spec: FlowSpec) -> FlowSpec:
    """The spec a run executes: every start task of a branch also depends on its
    selector's ``depends_on``.

    A branch is sealed (see :func:`selector_structure_errors`), so this is how
    what comes before the selector reaches it — through the ONE ordinary path
    every task kind already uses (ClawTeam ``blocked_by`` at compile time,
    first-level upstream outputs in the dispatch, remote param hand-off,
    external task sheets). Idempotent; the stored spec is left as it is.
    """
    if not spec.selectors:
        return spec
    index = build_index(spec)
    extra: dict[str, list[str]] = {}
    for sid, sel in index.selectors.items():
        for b in sel.branches:
            for tid in branch_start_ids(index, sid, b.id):
                extra[tid] = list(sel.depends_on)
    if not extra:
        return spec
    tasks = []
    for t in spec.tasks:
        add = [d for d in extra.get(t.id, []) if d not in t.depends_on and d != t.id]
        tasks.append(t.model_copy(update={"depends_on": [*t.depends_on, *add]}) if add else t)
    return spec.model_copy(update={"tasks": tasks})


def _outside_dependency_errors(
    index: SelectorIndex, label: str, depends_on: Iterable[str], *, inside: tuple[str, str] | None,
) -> list[str]:
    """A dependency on another selector's branches is all of its outputs, nothing else."""
    errors: list[str] = []
    deps = set(depends_on)
    for sid in sorted({index.branch_of[d][0] for d in deps if d in index.branch_of}):
        if inside is not None and inside[0] == sid:
            continue
        on = {d for d in deps if index.branch_of.get(d, ("", ""))[0] == sid}
        outputs = index.outputs(sid)
        if on != outputs:
            errors.append(
                f"{label}: depends on selector {sid!r} — it must depend on the output task of every branch "
                f"({', '.join(sorted(outputs))}) and on no other task of it"
            )
    return errors


def excluded_task_ids(spec_or_index: FlowSpec | SelectorIndex, decisions: Mapping[str, str]) -> set[str]:
    """Tasks of every branch NOT taken by a decided selector."""
    index = spec_or_index if isinstance(spec_or_index, SelectorIndex) else build_index(spec_or_index)
    out: set[str] = set()
    for sid, bid in decisions.items():
        sel = index.selectors.get(sid)
        if sel is None or not any(b.id == bid for b in sel.branches):
            continue
        for b in sel.branches:
            if b.id != bid:
                out.update(b.task_ids)
    return out


def undecided_task_ids(index: SelectorIndex, decisions: Mapping[str, str]) -> set[str]:
    """Tasks of selectors that have not taken a branch yet (never dispatched before that)."""
    out: set[str] = set()
    for sid, sel in index.selectors.items():
        bid = decisions.get(sid)
        if bid is None or not any(b.id == bid for b in sel.branches):
            out.update(index.selector_tasks(sid))
    return out


def excluded_agent_ids(spec: FlowSpec, excluded: set[str]) -> set[str]:
    """Agents whose every task is excluded: they never run in this run."""
    if not excluded:
        return set()
    owned: dict[str, set[str]] = {}
    for t in spec.tasks:
        owned.setdefault(t.owner_agent_id, set()).add(t.id)
    return {aid for aid, tids in owned.items() if tids and tids <= excluded}


def run_excluded_task_ids(spec: FlowSpec, run: Any) -> set[str]:
    """The tasks a run left out (from its recorded selector decisions)."""
    if not spec.selectors:
        return set()
    from app.scheduler.run_metadata import read_selector_decisions

    return excluded_task_ids(spec, read_selector_decisions(run))


__all__ = [
    "SELECTOR_DECIDED_EVENT",
    "SELECTOR_WAITING_EVENT",
    "parse_selector_reply",
    "SelectorIndex",
    "branch_start_ids",
    "build_index",
    "with_entry_dependencies",
    "excluded_agent_ids",
    "excluded_task_ids",
    "run_excluded_task_ids",
    "selector_structure_errors",
    "undecided_task_ids",
]
