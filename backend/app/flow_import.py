"""Lenient Flow import + the "incomplete Flow" state it can produce.

The WebUI "导入 Flow" accepts files that are not ready to run yet: required
fields may be empty. Every field is checked on its own — a value of the wrong
shape is imported as empty (its default), never as an error — so the user can
finish the Flow in the editor, where the normal save-time validation applies.

An imported Flow that does not pass full validation is stored with the
:data:`INCOMPLETE_VAR` marker in ``spec.variables`` (``"true"``). Its spec may
not parse as a strict :class:`FlowSpec`, so:

* every run entry point calls :func:`ensure_flow_runnable` first;
* readers that need the spec of such a Flow use :func:`lenient_spec`;
* a successful editor save (strict validation) drops the marker
  (:func:`clear_incomplete_marker`).

The marker string is a persisted on-disk contract — never rename it. Older
versions ignore it (an unknown variable), so their Flow list keeps working.
"""

from __future__ import annotations

import json
import re
from typing import Any

from pydantic import BaseModel, TypeAdapter, ValidationError

from app.models import (
    AgentKind,
    DerivedFlow,
    ExternalChannel,
    ExternalNodeConfig,
    Flow,
    FlowAgent,
    FlowSelector,
    FlowSpec,
    FlowTask,
    SelectorBranch,
    _new_id,
    split_description,
)

INCOMPLETE_VAR = "csflow.import_incomplete"

PARAM_FIELDS_VAR = "csflow.runtime.param_fields"
_LEGACY_REQUIREMENT_VAR = "csflow.runtime.requirement"

_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")

#: Upper bound on Flows created from one imported document.
MAX_IMPORT_FLOWS = 200


# ──────────────────────────────────────────────────────────────────────
# Incomplete marker
# ──────────────────────────────────────────────────────────────────────


def _variables_of(spec: Any) -> dict[str, Any]:
    if isinstance(spec, FlowSpec):
        return spec.variables or {}
    if isinstance(spec, dict):
        raw = spec.get("variables")
        return raw if isinstance(raw, dict) else {}
    return {}


def is_flow_incomplete(flow: Flow) -> bool:
    return str(_variables_of(flow.spec).get(INCOMPLETE_VAR) or "").lower() == "true"


def ensure_flow_runnable(flow: Flow) -> None:
    """Refuse to start a run of a Flow that was imported incomplete."""
    from app.api.errors import ApiError

    if is_flow_incomplete(flow):
        raise ApiError(
            "FLOW_INCOMPLETE",
            f"flow {flow.id!r} was imported with missing or invalid fields; "
            "open it in the editor, complete it and save before running",
            status_code=409,
        )
    # A 选择器 that cannot be followed would run every branch (or none): never start one.
    from app.flow_selectors import selector_structure_errors

    try:
        spec = FlowSpec.model_validate(flow.spec)
    except Exception:
        return
    problems = selector_structure_errors(spec)
    if problems:
        raise ApiError(
            "INVALID_SELECTOR",
            f"flow {flow.id!r} has a selector that cannot run: {problems[0]}",
            status_code=409,
            details={"problems": problems},
        )


def clear_incomplete_marker(spec: FlowSpec) -> FlowSpec:
    """Drop the marker from a spec that just passed full validation."""
    if INCOMPLETE_VAR in (spec.variables or {}):
        spec.variables = {k: v for k, v in spec.variables.items() if k != INCOMPLETE_VAR}
    return spec


# ──────────────────────────────────────────────────────────────────────
# Param fields (dict-level, works on any stored spec)
# ──────────────────────────────────────────────────────────────────────


def spec_param_fields(spec: Any) -> list[str]:
    """Declared run-param field names of a stored spec, de-duplicated.

    JSON array in ``variables[csflow.runtime.param_fields]``, with comma/newline
    and legacy single-requirement fallbacks (same reading as the run dialog).
    """
    try:
        variables = _variables_of(spec)
        raw = variables.get(PARAM_FIELDS_VAR)
        fields: list[str] = []
        if isinstance(raw, str) and raw.strip():
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    fields = [str(x) for x in parsed]
            except Exception:
                fields = re.split(r"[\r\n,]+", raw)
        if not fields:
            legacy = variables.get(_LEGACY_REQUIREMENT_VAR)
            if isinstance(legacy, str) and legacy.strip():
                fields = [legacy]
        seen: set[str] = set()
        out: list[str] = []
        for f in fields:
            c = (f or "").strip()
            if c and c not in seen:
                seen.add(c)
                out.append(c)
        return out
    except Exception:
        return []


# ──────────────────────────────────────────────────────────────────────
# Field-by-field sanitising
# ──────────────────────────────────────────────────────────────────────


def _pick(raw: dict[str, Any], name: str, alias: str | None) -> tuple[bool, Any]:
    if name in raw:
        return True, raw[name]
    if alias and alias in raw:
        return True, raw[alias]
    return False, None


def _valid_id(value: Any) -> str:
    return value if isinstance(value, str) and _ID_RE.match(value) else ""


def _sanitize_fields(
    model: type[BaseModel],
    raw: dict[str, Any],
    *,
    skip: set[str],
) -> dict[str, Any]:
    """Keep every field of ``model`` whose value has the declared type.

    A missing or mistyped value is left out, so it falls back to the field's
    default (or stays absent when the field is required).
    """
    out: dict[str, Any] = {}
    for name, info in model.model_fields.items():
        if name in skip:
            continue
        found, value = _pick(raw, name, info.alias)
        if not found:
            continue
        # Strict JSON validation: the value must already have the JSON type the
        # field declares ("yes" is not a boolean, "30" is not a number).
        adapter = TypeAdapter(info.annotation)
        try:
            parsed = adapter.validate_json(json.dumps(value), strict=True)
            out[name] = adapter.dump_python(parsed, mode="json")
        except (ValidationError, ValueError, TypeError):
            continue
    return out


def _sanitize_external(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out = _sanitize_fields(ExternalNodeConfig, raw, skip=set())
    if "channel" not in out:
        return None
    reply = str(out.get("reply_base_url") or "").strip()
    if reply and not reply.startswith(("http://", "https://")):
        out.pop("reply_base_url", None)
    cmd = out.get("dispatch_command")
    if cmd is not None and not [p for p in cmd if str(p).strip()]:
        out.pop("dispatch_command", None)
    return out


def _sanitize_agent(raw: Any) -> dict[str, Any] | None:
    """One agent, or None when it has no usable id or kind."""
    if not isinstance(raw, dict):
        return None
    agent_id = _valid_id(raw.get("id"))
    try:
        kind = AgentKind(str(raw.get("kind") or "")).value
    except ValueError:
        kind = ""
    if not agent_id or not kind:
        return None
    out = _sanitize_fields(FlowAgent, raw, skip={"id", "kind", "external"})
    out["id"] = agent_id
    out["kind"] = kind
    branch = out.get("target_branch")
    if isinstance(branch, str) and any(ch.isspace() for ch in branch.strip()):
        out.pop("target_branch")
    if kind == AgentKind.external.value:
        found, ext_raw = _pick(raw, "external", "external")
        ext = _sanitize_external(ext_raw) if found else None
        if ext is not None:
            out["external"] = ext
    return out


def _sanitize_task(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out = _sanitize_fields(FlowTask, raw, skip={"id", "owner_agent_id", "subject"})
    out["id"] = raw.get("id")  # resolved (and re-numbered if needed) by the caller
    for name in ("owner_agent_id", "subject"):
        found, value = _pick(raw, name, FlowTask.model_fields[name].alias)
        out[name] = value if found and isinstance(value, str) else ""
    if isinstance(out.get("timeout_seconds"), int) and out["timeout_seconds"] < 0:
        out.pop("timeout_seconds")
    if not out.get("output_summary_requirement") and isinstance(out.get("description"), str):
        body, requirement = split_description(out["description"])
        out["description"] = body
        if requirement:
            out["output_summary_requirement"] = requirement
    return out


def sanitize_spec(raw: Any) -> dict[str, Any]:
    """Return a snake_case spec dict in which every field has a valid shape.

    The result may still break business rules (no leader, empty repo, …) and
    may even fail strict :class:`FlowSpec` parsing (e.g. a webhook node without
    an endpoint) — that is what "incomplete" means.
    """
    src = raw if isinstance(raw, dict) else {}

    agents: list[dict[str, Any]] = []
    seen_agents: set[str] = set()
    raw_agents = src.get("agents")
    for item in raw_agents if isinstance(raw_agents, list) else []:
        agent = _sanitize_agent(item)
        if agent is None or agent["id"] in seen_agents:
            continue
        seen_agents.add(agent["id"])
        agents.append(agent)

    # Task ids are hidden from the user, so a missing / invalid / duplicate id
    # is re-numbered (and the dependencies pointing at it follow) rather than
    # left for a save-time error the user could not fix.
    tasks: list[dict[str, Any]] = []
    id_map: dict[str, str] = {}
    used: set[str] = set()
    raw_tasks = src.get("tasks")
    for item in raw_tasks if isinstance(raw_tasks, list) else []:
        task = _sanitize_task(item)
        if task is None:
            continue
        original = task["id"]
        task_id = _valid_id(original)
        if not task_id or task_id in used:
            task_id = _new_id("task")
        if isinstance(original, str) and original and original not in id_map:
            id_map[original] = task_id
        used.add(task_id)
        task["id"] = task_id
        if not _valid_id(task["owner_agent_id"]):
            task["owner_agent_id"] = ""
        tasks.append(task)
    for task in tasks:
        deps: list[str] = []
        for dep in task.get("depends_on") or []:
            mapped = id_map.get(dep, dep)
            if mapped in used and mapped != task["id"] and mapped not in deps:
                deps.append(mapped)
        task["depends_on"] = deps

    variables: dict[str, str] = {}
    raw_vars = src.get("variables")
    if isinstance(raw_vars, dict):
        variables = {
            k: v for k, v in raw_vars.items() if isinstance(k, str) and isinstance(v, str)
        }
    out: dict[str, Any] = {"agents": agents, "tasks": tasks, "variables": variables}
    selectors = _sanitize_selectors(src.get("selectors"), id_map)
    if selectors:
        out["selectors"] = selectors
    return out


def _sanitize_selectors(raw: Any, id_map: dict[str, str]) -> list[dict[str, Any]]:
    """Selectors with a valid shape; their task references follow re-numbered ids.

    References are NOT dropped when they point nowhere: a selector that cannot
    be followed fails the save-time check, so the Flow is stored incomplete
    (and cannot run) instead of quietly running every branch.
    """
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    mapped = lambda tid: id_map.get(tid, tid) if isinstance(tid, str) else ""  # noqa: E731
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        sel = _sanitize_fields(FlowSelector, item, skip={"id", "branches"})
        sel_id = _valid_id(item.get("id"))
        if not sel_id or sel_id in seen:
            sel_id = _new_id("selector")
        seen.add(sel_id)
        sel["id"] = sel_id
        sel["depends_on"] = [mapped(d) for d in sel.get("depends_on") or [] if mapped(d)]
        branches: list[dict[str, Any]] = []
        found, raw_branches = _pick(item, "branches", "branches")
        branch_ids: set[str] = set()
        for b in raw_branches if found and isinstance(raw_branches, list) else []:
            if not isinstance(b, dict):
                continue
            branch = _sanitize_fields(SelectorBranch, b, skip={"id"})
            bid = _valid_id(b.get("id"))
            if not bid or bid in branch_ids:
                bid = _new_id("branch")
            branch_ids.add(bid)
            branch["id"] = bid
            branch["task_ids"] = [mapped(t) for t in branch.get("task_ids") or [] if mapped(t)]
            branch["output_task_id"] = mapped(branch.get("output_task_id") or "")
            branches.append(branch)
        sel["branches"] = branches
        out.append(sel)
    return out


def _camel_keys(model: type[BaseModel], data: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in data.items():
        info = model.model_fields.get(key)
        out[(info.alias if info and info.alias else key)] = value
    return out


def lenient_spec(raw: Any, *, by_alias: bool = True) -> dict[str, Any]:
    """Wire form of a stored spec: strict when it parses, sanitised otherwise."""
    try:
        return FlowSpec.model_validate(raw).model_dump(mode="json", by_alias=by_alias)
    except (ValidationError, ValueError, TypeError):
        pass
    spec = sanitize_spec(raw)
    if not by_alias:
        return spec
    agents = []
    for agent in spec["agents"]:
        converted = _camel_keys(FlowAgent, agent)
        if isinstance(agent.get("external"), dict):
            converted["external"] = _camel_keys(ExternalNodeConfig, agent["external"])
        agents.append(converted)
    tasks = []
    for task in spec["tasks"]:
        converted = _camel_keys(FlowTask, task)
        derived = task.get("derived_flows")
        if isinstance(derived, list):
            converted["derivedFlows"] = [
                _camel_keys(DerivedFlow, item) if isinstance(item, dict) else item
                for item in derived
            ]
        tasks.append(converted)
    out: dict[str, Any] = {
        "agents": agents,
        "tasks": tasks,
        "variables": spec["variables"],
    }
    if spec.get("selectors"):
        out["selectors"] = [
            {**_camel_keys(FlowSelector, sel), "branches": [_camel_keys(SelectorBranch, b) for b in sel.get("branches") or []]}
            for sel in spec["selectors"]
        ]
    return out


# ──────────────────────────────────────────────────────────────────────
# Imported documents
# ──────────────────────────────────────────────────────────────────────


class ImportCandidate:
    """One Flow found in an imported document, already sanitised."""

    def __init__(self, *, flow_id: str, name: str, description: str, spec: dict[str, Any]):
        self.flow_id = flow_id
        self.name = name
        self.description = description
        self.spec = spec


def _entry_to_candidate(entry: dict[str, Any], fallback_name: str) -> ImportCandidate:
    name = entry.get("name")
    description = entry.get("description")
    spec_raw = entry.get("spec")
    return ImportCandidate(
        flow_id=_valid_id(entry.get("id")),
        name=name.strip() if isinstance(name, str) and name.strip() else fallback_name,
        description=description if isinstance(description, str) else "",
        spec=sanitize_spec(spec_raw),
    )


def _looks_like_spec(doc: dict[str, Any]) -> bool:
    return "agents" in doc or "tasks" in doc


def candidates_from_document(doc: Any, *, fallback_name: str = "") -> list[ImportCandidate]:
    """Find the Flows in an imported JSON document.

    Accepted shapes: a single-Flow export (``{"flow": {...}}``), a collection
    export (``{"flows": [...]}``), a bare Flow (``{"name", "spec", ...}``, e.g.
    the Flow detail API response), a bare spec (``{"agents", "tasks", ...}``),
    or a list of any of these. Raises ``ApiError(UNRECOGNIZED_FLOW_FILE)`` when
    the document holds no Flow at all.
    """
    from app.api.errors import ApiError

    fallback = (fallback_name or "").strip()
    entries: list[dict[str, Any]] = []

    def collect(node: Any, depth: int) -> None:
        if depth > 2 or len(entries) >= MAX_IMPORT_FLOWS:
            return
        if isinstance(node, list):
            for item in node:
                collect(item, depth + 1)
            return
        if not isinstance(node, dict):
            return
        if isinstance(node.get("flow"), dict):
            collect(node["flow"], depth + 1)
        elif isinstance(node.get("flows"), list):
            for item in node["flows"]:
                collect(item, depth + 1)
        elif "spec" in node:
            entries.append(node)
        elif _looks_like_spec(node):
            entries.append({"spec": node})

    collect(doc, 0)
    if not entries:
        raise ApiError(
            "UNRECOGNIZED_FLOW_FILE",
            "the file does not contain a Flow (expected a Flow export, "
            "a Flow definition or a Flow spec)",
            status_code=400,
        )
    return [_entry_to_candidate(e, fallback) for e in entries]


def strict_spec_or_none(spec: dict[str, Any]) -> FlowSpec | None:
    try:
        return FlowSpec.model_validate(spec)
    except (ValidationError, ValueError, TypeError):
        return None


def remote_flow_task_ids(spec: dict[str, Any]) -> set[str]:
    """Task ids owned by remote_csflow nodes in a sanitised spec."""
    remote_agents = {
        a["id"]
        for a in spec.get("agents") or []
        if a.get("kind") == AgentKind.external.value
        and (a.get("external") or {}).get("channel") == ExternalChannel.remote_csflow.value
    }
    return {t["id"] for t in spec.get("tasks") or [] if t.get("owner_agent_id") in remote_agents}


def drop_remote_flow_briefs(spec: dict[str, Any]) -> dict[str, Any]:
    """Same rule as ``FlowSpec`` applies on parse, for specs that may not parse."""
    remote = remote_flow_task_ids(spec)
    for task in spec.get("tasks") or []:
        if task.get("id") in remote:
            task["description"] = ""
            task.pop("output_summary_requirement", None)
            task.pop("failure_criteria", None)
    return spec


# ──────────────────────────────────────────────────────────────────────
# Same-name imports: rename or overwrite
# ──────────────────────────────────────────────────────────────────────


def unique_flow_name(base: str, taken: set[str]) -> str:
    """``base`` if free, else ``base（2）``, ``base（3）``…"""
    if base not in taken:
        return base
    n = 2
    while f"{base}（{n}）" in taken:
        n += 1
    return f"{base}（{n}）"


#: Execution settings a design file cannot express (hyFlow Studio has no field
#: for them). On overwrite an imported value wins only when it is filled in;
#: otherwise the existing Flow's value is kept.
_KEEP_AGENT_FIELDS_SAME_KIND = (
    "profile", "command", "custom_agent_ref", "resume_command", "merge_strategy",
    "on_failure", "max_retries", "dispose_after_done", "is_temporary",
)
_KEEP_AGENT_FIELDS_WORKTREE = ("repo", "target_branch")
_KEEP_TASK_FIELDS = (
    "dev_auto_merge", "dev_submit_pr", "failure_criteria", "derived_flows", "timeout_seconds",
)
_NO_WORKTREE_KINDS = {AgentKind.openclaw.value, AgentKind.external.value}


def _unset(data: dict[str, Any], key: str) -> bool:
    if key not in data or data[key] is None:
        return True
    value = data[key]
    return isinstance(value, (str, list, dict)) and not value


def _merge_agent(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    out = dict(new)
    old_kind, new_kind = old.get("kind"), new.get("kind")
    if old_kind not in _NO_WORKTREE_KINDS and new_kind not in _NO_WORKTREE_KINDS:
        for key in _KEEP_AGENT_FIELDS_WORKTREE:
            if _unset(out, key) and not _unset(old, key):
                out[key] = old[key]
    if old_kind == new_kind:
        for key in _KEEP_AGENT_FIELDS_SAME_KIND:
            if _unset(out, key) and not _unset(old, key):
                out[key] = old[key]
    old_ext, new_ext = old.get("external"), new.get("external")
    if (
        isinstance(old_ext, dict) and isinstance(new_ext, dict)
        and old_ext.get("channel") == new_ext.get("channel")
    ):
        # Same channel: keep the wiring (endpoint, remote base URL / Flow id /
        # pairing ref / param values, reply + notification settings) and take
        # whatever the import fills in on top.
        merged = {k: v for k, v in old_ext.items() if not _unset(old_ext, k)}
        merged.update({k: v for k, v in new_ext.items() if not _unset(new_ext, k)})
        out["external"] = merged
    return out


def merge_for_overwrite(old_raw: Any, new_spec: dict[str, Any]) -> dict[str, Any]:
    """Spec that results from importing ``new_spec`` over an existing Flow.

    The import decides the structure — which steps exist, their titles,
    instructions, dependencies, checkpoints, executor platforms — while the
    execution settings a design cannot carry are kept from the existing Flow:
    agent working directories / branches and platform settings, remote Flow
    call configuration, webhook endpoints, human-node reply and notification
    settings, developer-mode switches, failure criteria, derived flows and
    timeouts, and Flow variables the import does not set (notifications,
    modes, …).

    Steps are matched by task id (the leader summary task matches the old
    summary task whatever its id); an agent matched through its steps keeps
    its existing id, so the bound OpenClaw / Hermes agent stays the same. A
    step whose executor the import leaves empty keeps its old executor.
    """
    old = lenient_spec(old_raw, by_alias=False)
    old_agents = {a["id"]: a for a in old.get("agents") or [] if a.get("id")}
    old_tasks = {t["id"]: t for t in old.get("tasks") or [] if t.get("id")}
    old_summary = next((t for t in old_tasks.values() if t.get("is_leader_summary")), None)

    new_agents = {a["id"]: dict(a) for a in new_spec.get("agents") or []}
    new_tasks = [dict(t) for t in new_spec.get("tasks") or []]

    def old_task_for(task: dict[str, Any]) -> dict[str, Any] | None:
        if task.get("is_leader_summary") and old_summary is not None:
            return old_summary
        match = old_tasks.get(task["id"])
        return None if match is not None and match.get("is_leader_summary") else match

    # New agent id → old agent id, learned from the steps they own.
    rename: dict[str, str] = {}
    claimed: set[str] = set()
    for task in new_tasks:
        prev = old_task_for(task)
        new_owner, old_owner = task.get("owner_agent_id"), (prev or {}).get("owner_agent_id")
        if (
            new_owner in new_agents and old_owner in old_agents
            and new_owner not in rename and old_owner not in claimed
        ):
            rename[new_owner] = old_owner
            claimed.add(old_owner)
    for agent_id in new_agents:
        if agent_id not in rename and agent_id in old_agents and agent_id not in claimed:
            rename[agent_id] = agent_id
            claimed.add(agent_id)

    agents: dict[str, dict[str, Any]] = {}
    final_id: dict[str, str] = {}
    for agent_id, agent in new_agents.items():
        target = rename.get(agent_id)
        if target is None:
            final_id[agent_id] = agent_id
            agents[agent_id] = agent
            continue
        merged = _merge_agent(old_agents[target], agent)
        keep_old_id = target == agent_id or target not in new_agents
        merged["id"] = target if keep_old_id else agent_id
        final_id[agent_id] = merged["id"]
        agents[merged["id"]] = merged

    tasks: list[dict[str, Any]] = []
    for task in new_tasks:
        prev = old_task_for(task)
        owner = task.get("owner_agent_id") or ""
        if owner in final_id:
            task["owner_agent_id"] = final_id[owner]
        elif prev is not None and prev.get("owner_agent_id") in old_agents:
            # The import names no usable executor: keep the old one.
            kept = prev["owner_agent_id"]
            task["owner_agent_id"] = kept
            if kept not in agents:
                agents[kept] = dict(old_agents[kept])
        if prev is not None:
            for key in _KEEP_TASK_FIELDS:
                if _unset(task, key) and not _unset(prev, key):
                    task[key] = prev[key]
        tasks.append(task)

    leader_ids = {t["owner_agent_id"] for t in tasks if t.get("is_leader_summary")}
    for agent in agents.values():
        agent["is_leader"] = agent["id"] in leader_ids

    variables = {
        k: v for k, v in (old.get("variables") or {}).items() if k != INCOMPLETE_VAR
    }
    variables.update(
        {k: v for k, v in (new_spec.get("variables") or {}).items() if k != INCOMPLETE_VAR}
    )
    merged: dict[str, Any] = {"agents": list(agents.values()), "tasks": tasks, "variables": variables}
    # 选择器: the import's when it has any, else the existing Flow's (a design
    # that cannot express selectors must not silently drop them — a selector
    # the new steps no longer fit fails the save check, so the Flow is stored
    # incomplete instead of running every branch).
    selectors = new_spec.get("selectors") or old.get("selectors") or []
    if selectors:
        merged["selectors"] = selectors
    return drop_remote_flow_briefs(merged)
