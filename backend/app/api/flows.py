"""Flows CRUD router (per API.md "Flows" section).

Endpoints:
* ``GET    /api/flows``               — list (with q / pagination filters)
* ``POST   /api/flows``               — create
* ``GET    /api/flows/{flow_id}``     — fetch
* ``PUT    /api/flows/{flow_id}``     — update (optimistic locking via version)
* ``DELETE /api/flows/{flow_id}``     — delete (rejects if active runs)
* ``POST   /api/flows/import-lenient`` — WebUI "导入 Flow" (may create
  incomplete Flows; see app/flow_import.py)

Optimistic locking: client must send the current ``version``; server bumps it
on success. Mismatch returns ``409 VERSION_CONFLICT``.
"""

from __future__ import annotations

from pathlib import PurePosixPath
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Body, Depends, Path, Query
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel
from sqlalchemy.exc import IntegrityError

from app.api._auth import current_user
from app.api.errors import ApiError
from app.flow_import import (
    INCOMPLETE_VAR,
    ImportCandidate,
    candidates_from_document,
    clear_incomplete_marker,
    drop_remote_flow_briefs,
    is_flow_incomplete,
    lenient_spec,
    merge_for_overwrite,
    spec_param_fields,
    strict_spec_or_none,
    unique_flow_name,
)
from app.flow_modes import flow_mode
from app.logging_setup import get_logger
from app.models import AgentKind, Flow, FlowSpec, iso_utc
from app.storage import StorageBackend, StorageVersionConflict, get_storage
from app.validators import FlowValidationError, validate_flow_against_db

router = APIRouter(prefix="/flows", tags=["flows"])
logger = get_logger("api.flows")


# ──────────────────────────────────────────────────────────────────────
# Request / response models
# ──────────────────────────────────────────────────────────────────────


class _CamelModel(BaseModel):
    """API-facing model: serialises with camelCase aliases."""

    model_config = ConfigDict(
        populate_by_name=True,
        alias_generator=to_camel,
    )


class FlowSummary(_CamelModel):
    id: str
    name: str
    description: str
    version: int
    owner_user: str
    updated_at: str
    # Distinct agent kinds present in this Flow's spec, in the order they
    # appear. Retained for API compatibility; the current list UI no longer
    # renders these as Flow-level badges (agent source is per-task).
    agent_kinds: list[str] = []
    # Leader summary so the list view can render "who summarises this Flow"
    # without re-fetching the full spec. Both fields are optional because
    # legacy rows may have been saved before the leader contract was
    # enforced; FE renders a dash in that case.
    leader_agent_id: str | None = None
    leader_kind: str | None = None
    # True when spec.variables["csflow.easy_mode"] is "true" (省心模式).
    easy_mode: bool = False
    # True when spec.variables["csflow.dev_mode"] is "true" (开发者模式).
    dev_mode: bool = False
    # Number of webhook notification channels configured on this Flow
    # (spec.variables[csflow.notify_webhooks]). >0 → the list UI highlights
    # the notification button. 0 → no notifications for this Flow.
    notify_channel_count: int = 0
    # User-defined run parameter field names (spec.variables[csflow.runtime.param_fields]).
    # Exposed on the summary so a caller (e.g. the MCP list_flows tool) can see
    # which inputs a Flow expects without fetching the full spec.
    param_fields: list[str] = []
    # True for a Flow imported with missing / invalid fields that has not been
    # completed and saved in the editor yet. Such a Flow cannot be run.
    incomplete: bool = False


class FlowDetail(_CamelModel):
    id: str
    name: str
    description: str
    version: int
    cleanup_team_on_finish: bool
    spec: dict[str, Any]
    owner_user: str
    created_at: str
    updated_at: str
    incomplete: bool = False


class FlowListResponse(_CamelModel):
    items: list[FlowSummary]
    total: int


class FlowCreatePayload(_CamelModel):
    name: str
    description: str = ""
    cleanup_team_on_finish: bool = True
    spec: FlowSpec


class FlowUpdatePayload(_CamelModel):
    version: int = Field(..., description="Current version (for optimistic locking)")
    name: str
    description: str = ""
    cleanup_team_on_finish: bool = True
    spec: FlowSpec


class FlowCreateResponse(_CamelModel):
    id: str
    version: int
    warnings: list[FlowSaveWarning] = Field(default_factory=list)


class FlowSaveWarning(_CamelModel):
    code: str
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


# ──────────────────────────────────────────────────────────────────────
# Template import/export models (portable Flow definitions)
#
# A "template" is a Flow stripped of instance-only bookkeeping (owner,
# timestamps) but — by design — KEEPS ``id`` + ``version`` so an external
# service can pull a Flow, edit it, and write it back to the *same* Flow
# (upsert by id, optimistic-locked by version). See API.md "Flows" section.
# ──────────────────────────────────────────────────────────────────────

# Bump only on breaking changes to the envelope shape.
TEMPLATE_SCHEMA_VERSION = "1"


class FlowTemplateEntry(_CamelModel):
    """One Flow inside an export/import envelope."""

    # ``id`` is optional on import: present → upsert by id; absent → create new.
    id: str | None = None
    name: str
    description: str = ""
    cleanup_team_on_finish: bool = True
    # ``version`` drives optimistic locking on write-back. Optional on import
    # (missing version falls back to force-overwrite of the current row).
    version: int | None = None
    spec: FlowSpec


class FlowTemplateExportEntry(_CamelModel):
    """Export-side twin of :class:`FlowTemplateEntry`.

    Same wire shape, but the spec is passed through as a dict: an imported
    Flow that is still incomplete has no strict :class:`FlowSpec` yet and must
    still be exportable.
    """

    id: str | None = None
    name: str
    description: str = ""
    cleanup_team_on_finish: bool = True
    version: int | None = None
    spec: dict[str, Any]


class FlowTemplate(_CamelModel):
    """Single-Flow export envelope."""

    clawsomeflow_template: str = TEMPLATE_SCHEMA_VERSION
    kind: str = "flow"
    flow: FlowTemplateExportEntry


class FlowCollectionTemplate(_CamelModel):
    """Multi-Flow (bulk) export envelope."""

    clawsomeflow_template: str = TEMPLATE_SCHEMA_VERSION
    kind: str = "flowCollection"
    flows: list[FlowTemplateExportEntry]


class FlowImportPayload(_CamelModel):
    """Import body: accepts either a single ``flow`` or a ``flows`` array."""

    clawsomeflow_template: str | None = None
    flow: FlowTemplateEntry | None = None
    flows: list[FlowTemplateEntry] | None = None


class FlowImportItemResult(_CamelModel):
    """Per-Flow outcome of an import (bulk-friendly: never raises mid-batch)."""

    id: str | None = None
    name: str = ""
    action: str  # "created" | "updated" | "error"
    version: int | None = None
    warnings: list[FlowSaveWarning] = Field(default_factory=list)
    error_code: str | None = None
    error_message: str | None = None


class FlowImportResponse(_CamelModel):
    results: list[FlowImportItemResult]
    created: int = 0
    updated: int = 0
    failed: int = 0


class FlowLenientImportPayload(_CamelModel):
    """WebUI import body: the parsed JSON file, whatever its shape."""

    document: Any = None
    #: Used as the name of an imported Flow that carries none (the file name).
    fallback_name: str = ""
    #: What to do when an imported Flow has the name of an existing Flow:
    #: ``ask`` — import nothing and report the clashes in ``conflicts``;
    #: ``rename`` — import as ``名称（2）`` (``（3）``…);
    #: ``overwrite`` — update the existing Flow, keeping the execution
    #: settings the import does not fill in (``flow_import.merge_for_overwrite``).
    on_conflict: Literal["ask", "rename", "overwrite"] = "ask"


class FlowLenientImportItem(_CamelModel):
    id: str
    name: str
    #: ``created`` | ``overwritten``.
    action: str = "created"
    #: True when the Flow still needs to be completed in the editor.
    incomplete: bool
    warnings: list[FlowSaveWarning] = Field(default_factory=list)


class FlowImportConflict(_CamelModel):
    name: str
    existing_id: str


class FlowLenientImportResponse(_CamelModel):
    results: list[FlowLenientImportItem]
    created: int = 0
    overwritten: int = 0
    incomplete: int = 0
    #: Only with ``onConflict=ask``: the names that clash; nothing was imported.
    conflicts: list[FlowImportConflict] = Field(default_factory=list)


# ──────────────────────────────────────────────────────────────────────
# Mappers (DB row → response model)
# ──────────────────────────────────────────────────────────────────────


def _spec_easy_mode(flow: Flow) -> bool:
    try:
        variables = (flow.spec or {}).get("variables") or {}
        if not isinstance(variables, dict):
            return False
        return flow_mode(variables) == "easy"
    except Exception:
        return False


def _spec_dev_mode(flow: Flow) -> bool:
    try:
        variables = (flow.spec or {}).get("variables") or {}
        if not isinstance(variables, dict):
            return False
        return flow_mode(variables) == "dev"
    except Exception:
        return False


def _spec_param_fields(flow: Flow) -> list[str]:
    """User-defined run parameter field names for the flow list view.

    Mirrors the WebUI run dialog / ``cli/ops/runs._extract_param_fields``.
    """
    return spec_param_fields(flow.spec)


def _spec_notify_channel_count(flow: Flow) -> int:
    try:
        from app.services.run_notify import parse_flow_channels

        variables = (flow.spec or {}).get("variables") or {}
        if not isinstance(variables, dict):
            return 0
        return len(parse_flow_channels(variables))
    except Exception:
        return 0


def _to_summary(flow: Flow) -> FlowSummary:
    # Cheapest path: read agent kinds + leader straight out of the JSON-
    # stored spec without re-validating through the strict FlowSpec model
    # (some legacy rows may not round-trip cleanly). Failure → empty fields.
    kinds: list[str] = []
    leader_id: str | None = None
    leader_kind: str | None = None
    try:
        raw_agents = (flow.spec or {}).get("agents") or []
        seen: set[str] = set()
        for a in raw_agents:
            if not isinstance(a, dict):
                continue
            k = a.get("kind")
            if isinstance(k, str) and k:
                try:
                    k = AgentKind(k).value  # retired kinds → successor
                except ValueError:
                    pass
            if isinstance(k, str) and k and k not in seen:
                seen.add(k)
                kinds.append(k)
            # Accept both camelCase (API/JSON in newer rows) and snake_case
            # (legacy DB rows written before the FE switched to camel).
            is_leader = bool(a.get("isLeader") or a.get("is_leader"))
            if is_leader and leader_id is None:
                lid = a.get("id")
                if isinstance(lid, str) and lid:
                    leader_id = lid
                    leader_kind = k if isinstance(k, str) else None
    except Exception:
        kinds = []
        leader_id = None
        leader_kind = None
    return FlowSummary(
        id=flow.id,
        name=flow.name,
        description=flow.description,
        version=flow.version,
        owner_user=flow.owner_user,
        updated_at=iso_utc(flow.updated_at),
        agent_kinds=kinds,
        leader_agent_id=leader_id,
        leader_kind=leader_kind,
        easy_mode=_spec_easy_mode(flow),
        dev_mode=_spec_dev_mode(flow),
        notify_channel_count=_spec_notify_channel_count(flow),
        param_fields=_spec_param_fields(flow),
        incomplete=is_flow_incomplete(flow),
    )


def _to_detail(flow: Flow) -> FlowDetail:
    # Always re-serialize through FlowSpec so nested keys stay camelCase on wire.
    spec_payload = _serialize_spec(flow)
    return FlowDetail(
        id=flow.id,
        name=flow.name,
        description=flow.description,
        version=flow.version,
        cleanup_team_on_finish=flow.cleanup_team_on_finish,
        spec=spec_payload,
        owner_user=flow.owner_user,
        created_at=iso_utc(flow.created_at),
        updated_at=iso_utc(flow.updated_at),
        incomplete=is_flow_incomplete(flow),
    )


def _serialize_spec(flow: Flow) -> dict[str, Any]:
    """Re-serialize the stored spec through FlowSpec so nested keys stay
    camelCase on the wire. Shared by detail + template responses. An
    incomplete imported spec that does not parse strictly is returned in its
    sanitised form (every field well-typed, required ones possibly empty)."""
    return lenient_spec(flow.spec, by_alias=True)


def _to_template_entry(flow: Flow) -> FlowTemplateExportEntry:
    """DB row → portable template entry (keeps id + version for write-back)."""
    return FlowTemplateExportEntry(
        id=flow.id,
        name=flow.name,
        description=flow.description,
        cleanup_team_on_finish=flow.cleanup_team_on_finish,
        version=flow.version,
        spec=_serialize_spec(flow),
    )


def _ensure_owner(flow: Flow, user: str) -> None:
    if flow.owner_user != user:
        raise ApiError(
            "FORBIDDEN",
            "flow belongs to a different user",
            status_code=403,
        )


def _validate_flow_meta(*, description: str) -> None:
    if not (description or "").strip():
        raise ApiError(
            "INVALID_FLOW_DESCRIPTION",
            "flow overall goal (description) cannot be empty",
            status_code=400,
        )


def _collect_flow_save_warnings(spec: FlowSpec) -> list[FlowSaveWarning]:
    warnings: list[FlowSaveWarning] = []
    warnings.extend(_openclaw_runtime_warnings(spec))
    warnings.extend(_wsl_windows_mount_warnings(spec))
    return warnings


def _openclaw_runtime_warnings(spec: FlowSpec) -> list[FlowSaveWarning]:
    openclaw_agent_ids = [a.id for a in spec.agents if a.kind == AgentKind.openclaw]
    if not openclaw_agent_ids:
        return []
    try:
        from app.services.openclaw_agents import probe_runtime_running

        running, reason = probe_runtime_running()
    except Exception as exc:  # pragma: no cover - defensive guard
        logger.warning("flow_save_openclaw_probe_failed", error=str(exc))
        return []
    if running:
        return []
    return [
        FlowSaveWarning(
            code="OPENCLAW_RUNTIME_NOT_RUNNING",
            message=(
                "OpenClaw service is not running right now. "
                "The Flow has been saved, but OpenClaw tasks may fail until "
                "the runtime service is started."
            ),
            details={"reason": reason, "agentIds": openclaw_agent_ids},
        )
    ]


def _wsl_windows_mount_warnings(spec: FlowSpec) -> list[FlowSaveWarning]:
    """Warn (WSL only) when an agent repo sits on a 9P-mounted Windows drive.

    ``/mnt/c/...`` repos work but are drastically slower than the distro's own
    ext4 filesystem and are prone to git locking issues under concurrent
    worktrees. Advisory only — the Flow still saves and runs.
    """
    from app import platform_wsl

    if not platform_wsl.is_wsl():
        return []
    flagged: list[str] = []
    for agent in spec.agents:
        repo = (agent.repo or "").strip()
        if repo and platform_wsl.is_windows_drive_mount(PurePosixPath(repo)):
            flagged.append(agent.id)
    if not flagged:
        return []
    return [
        FlowSaveWarning(
            code="WSL_WINDOWS_MOUNT_REPO",
            message=(
                "Some agent repositories live on a Windows drive mount (/mnt/*). "
                "Under WSL2 these are much slower than the Linux filesystem and can "
                "hit git locking issues. Consider cloning the repo into the WSL "
                "filesystem (e.g. ~/work/...) instead."
            ),
            details={"agentIds": flagged},
        )
    ]


# ──────────────────────────────────────────────────────────────────────
# Routes
# ──────────────────────────────────────────────────────────────────────


# Annotated dependency aliases (FastAPI's preferred 0.95+ style; less ambiguous
# than ``= Depends(...)`` defaults when mixing Body / Path / Query).
#
# NB: ``Depends`` introspects the callable's signature so any kwargs become
# implicit endpoint params. We wrap ``get_storage`` in a zero-arg lambda so its
# ``config: Config | None = None`` parameter doesn't leak into the OpenAPI body
# schema (FastAPI would otherwise synthesise a "Body_*" wrapper).
def _storage_dep() -> StorageBackend:
    return get_storage()


UserDep = Annotated[str, Depends(current_user)]
StorageDep = Annotated[StorageBackend, Depends(_storage_dep)]


@router.get("", response_model=FlowListResponse)
def list_flows(
    user: UserDep,
    storage: StorageDep,
    q: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> FlowListResponse:
    flows, total = storage.flow_list(owner_user=user, q=q, limit=limit, offset=offset)
    return FlowListResponse(items=[_to_summary(f) for f in flows], total=total)


@router.post("", response_model=FlowCreateResponse, status_code=201)
def create_flow(
    payload: FlowCreatePayload,
    user: UserDep,
    storage: StorageDep,
) -> FlowCreateResponse:
    _validate_flow_meta(description=payload.description)
    # FlowSpec was already structurally validated by Pydantic (FlowAgent /
    # FlowTask field validators); now run the business invariants.
    validate_flow_against_db(payload.spec, storage)
    flow = Flow(
        name=payload.name,
        description=payload.description,
        # Product decision: always enable team cleanup after run finishes.
        # Ignore client-provided value for forward compatibility.
        cleanup_team_on_finish=True,
        owner_user=user,
    ).with_spec(clear_incomplete_marker(payload.spec))
    saved = storage.flow_create(flow)
    warnings = _collect_flow_save_warnings(payload.spec)
    return FlowCreateResponse(id=saved.id, version=saved.version, warnings=warnings)


# NB: ``/export`` and ``/import`` are static segments and MUST be declared
# before the dynamic ``/{flow_id}`` route below, otherwise FastAPI would match
# them as a flow_id == "export" / "import".
@router.get("/export", response_model=FlowCollectionTemplate)
def export_flows(
    user: UserDep,
    storage: StorageDep,
    ids: Annotated[str | None, Query(description="Comma-separated flow ids; omit for all")] = None,
) -> FlowCollectionTemplate:
    """Bulk export. With ``?ids=a,b`` export that subset (strict: any missing or
    non-owned id → 404); without ``ids`` export all of the caller's Flows."""
    if ids is not None:
        wanted = [s.strip() for s in ids.split(",") if s.strip()]
        entries: list[FlowTemplateExportEntry] = []
        for fid in wanted:
            flow = storage.flow_get(fid)
            if flow is None:
                raise ApiError("NOT_FOUND", f"flow {fid!r} not found", status_code=404)
            _ensure_owner(flow, user)
            entries.append(_to_template_entry(flow))
        return FlowCollectionTemplate(flows=entries)

    # No filter → page through all of the user's flows.
    collected: list[Flow] = []
    offset = 0
    page = 200
    while True:
        flows, total = storage.flow_list(owner_user=user, q=None, limit=page, offset=offset)
        collected.extend(flows)
        offset += len(flows)
        if not flows or offset >= total:
            break
    return FlowCollectionTemplate(flows=[_to_template_entry(f) for f in collected])


@router.get("/{flow_id}/export", response_model=FlowTemplate)
def export_flow(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
) -> FlowTemplate:
    """Export a single Flow as a portable template (keeps id + version)."""
    flow = storage.flow_get(flow_id)
    if flow is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(flow, user)
    return FlowTemplate(flow=_to_template_entry(flow))


# ──────────────────────────────────────────────────────────────────────
# Remote-node one-click wiring (no CLI for the operator)
#
# A downstream ``remote_csflow`` node needs FOUR things about the target
# Flow on the PEER instance: where it lives (baseUrl), which Flow (flowId),
# which run-input params it accepts (paramFields), and a credential to call
# it (pairing secret). Rather than making the operator run
# ``csflow external pair-token`` / ``add-remote`` by hand, the peer's Flow
# editor produces a self-contained "remote call info" JSON blob (this
# endpoint) that the operator pastes into the origin's node config; the
# origin registers the outbound secret server-side (register-remote below).
# The pairing SECRET travels inside this blob but is stripped out of the
# Flow spec on the origin — it lives only in that instance's config.json.
# ──────────────────────────────────────────────────────────────────────

_REMOTE_CALL_INFO_KIND = "csflow.remote_call_info"
_REMOTE_CALL_INFO_SCHEMA_VERSION = 1


class RemoteCallInfo(_CamelModel):
    """Self-contained blob the operator copies from a peer Flow's editor."""

    schema_version: int = _REMOTE_CALL_INFO_SCHEMA_VERSION
    kind: str = _REMOTE_CALL_INFO_KIND
    base_url: str = ""
    flow_id: str = ""
    flow_name: str = ""
    #: Peer Flow overall goal (``Flow.description``) — origin stores it on
    #: the node so upstream param-report prompts can identify each target.
    flow_description: str = ""
    param_fields: list[str] = []
    pair_token_name: str = ""
    pair_secret: str = ""


@router.post(
    "/{flow_id}/remote-call-info",
    response_model=RemoteCallInfo,
    response_model_exclude={"base_url"},
)
def remote_call_info(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
) -> RemoteCallInfo:
    """Produce the paste-able "remote call info" for THIS Flow (peer side).

    Idempotently mints an inbound pairing credential named ``remote-{flowId}``.
    ``baseUrl`` in the blob is always empty — the origin operator must type
    the reachable host:port on the remote_csflow subtask form. We never derive
    it from the request Host (SSH tunnels / reverse proxies make Host
    unreliable) and we do not echo ``external_callback_base_url`` here either
    (that setting is for *inbound* callbacks to THIS instance, not the URL
    the origin uses to reach the peer).
    """
    from app.config import load_config, save_config

    flow = storage.flow_get(flow_id)
    if flow is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(flow, user)

    cfg = load_config()
    updates: dict[str, Any] = {}
    token_name = f"remote-{flow.id}"
    tokens = dict(cfg.external_pair_tokens or {})
    secret = tokens.get(token_name)
    if not secret:
        import secrets as _secrets

        secret = _secrets.token_urlsafe(32)
        tokens[token_name] = secret
        updates["external_pair_tokens"] = tokens
    if updates:
        save_config(cfg.model_copy(update=updates))
    logger.info(
        "remote_call_info_issued",
        flow_id=flow.id, pair_token_name=token_name,
    )
    return RemoteCallInfo(
        base_url="",
        flow_id=flow.id,
        flow_name=flow.name or "",
        flow_description=(flow.description or "").strip(),
        param_fields=_spec_param_fields(flow),
        pair_token_name=token_name,
        pair_secret=secret,
    )


class RegisterRemoteResponse(_CamelModel):
    base_url: str
    flow_id: str
    flow_name: str
    flow_description: str = ""
    param_fields: list[str] = []
    pair_token_ref: str


@router.post("/remote-targets", response_model=RegisterRemoteResponse)
def register_remote_target(
    info: Annotated[RemoteCallInfo, Body()],
    user: UserDep,
) -> RegisterRemoteResponse:
    """Register an outbound remote target from a pasted "remote call info"
    blob (origin side). Stores the pairing secret in this instance's config
    (never in any Flow spec) and returns the non-secret fields the editor
    needs to populate the node. Same-origin authenticated (WebUI)."""
    from app.config import load_config, save_config

    if not info.base_url.strip() or not info.flow_id.strip() or not info.pair_secret.strip():
        raise ApiError(
            "INVALID_PAYLOAD",
            "remote call info requires baseUrl, flowId and pairSecret",
            status_code=400,
        )
    ref = (info.pair_token_name or "").strip() or f"remote-{info.flow_id.strip()}"
    cfg = load_config()
    targets = dict(cfg.external_remote_targets or {})
    targets[ref] = info.pair_secret.strip()
    save_config(cfg.model_copy(update={"external_remote_targets": targets}))
    logger.info(
        "remote_target_registered",
        user=user, flow_id=info.flow_id.strip(), pair_token_ref=ref,
    )
    return RegisterRemoteResponse(
        base_url=info.base_url.strip().rstrip("/"),
        flow_id=info.flow_id.strip(),
        flow_name=(info.flow_name or "").strip(),
        flow_description=(info.flow_description or "").strip(),
        param_fields=[str(f).strip() for f in (info.param_fields or []) if str(f).strip()],
        pair_token_ref=ref,
    )


def _import_one(
    entry: FlowTemplateEntry,
    *,
    user: str,
    storage: StorageBackend,
    overwrite: bool,
) -> FlowImportItemResult:
    """Upsert a single template entry. Never raises for per-Flow business
    errors — returns an ``action="error"`` result instead, so a bulk import
    completes every entry independently."""
    try:
        _validate_flow_meta(description=entry.description)
        validate_flow_against_db(entry.spec, storage)
    except ApiError as exc:
        # _validate_flow_meta → ApiError (e.g. INVALID_FLOW_DESCRIPTION).
        return FlowImportItemResult(
            id=entry.id, name=entry.name, action="error",
            error_code=exc.code, error_message=exc.message,
        )
    except FlowValidationError as exc:
        # validate_flow_against_db → FlowValidationError (e.g. INVALID_DAG,
        # missing leader, bad refs). Keep it per-item so one bad entry doesn't
        # abort a bulk import (the global handler would otherwise 400 the batch).
        return FlowImportItemResult(
            id=entry.id, name=entry.name, action="error",
            error_code=exc.code, error_message=exc.message,
        )

    warnings = _collect_flow_save_warnings(entry.spec)

    # ── Upsert by id ───────────────────────────────────────────────────
    if entry.id:
        existing = storage.flow_get(entry.id)
        if existing is not None:
            if existing.owner_user != user:
                return FlowImportItemResult(
                    id=entry.id, name=entry.name, action="error",
                    error_code="FORBIDDEN",
                    error_message="flow belongs to a different user",
                )
            if storage.run_count_active_for_flow(entry.id) > 0:
                return FlowImportItemResult(
                    id=entry.id,
                    name=entry.name,
                    action="error",
                    error_code="RUNS_IN_PROGRESS",
                    error_message=f"flow {entry.id!r} has active runs; cannot import update",
                )
            # overwrite=True OR no version supplied → force using current
            # version (last-write-wins). Otherwise honour optimistic locking.
            if overwrite or entry.version is None:
                expected = existing.version
            else:
                expected = entry.version
            existing.name = entry.name
            existing.description = entry.description
            # Product decision (mirrors create/update): always enable cleanup.
            existing.cleanup_team_on_finish = True
            existing.with_spec(clear_incomplete_marker(entry.spec))
            try:
                updated = storage.flow_update(existing, expected_version=expected)
            except StorageVersionConflict as exc:
                return FlowImportItemResult(
                    id=entry.id, name=entry.name, action="error",
                    error_code="VERSION_CONFLICT",
                    error_message=(
                        f"version conflict (sent {expected}, current "
                        f"{exc.actual}); re-export and retry or set overwrite=true"
                    ),
                )
            return FlowImportItemResult(
                id=updated.id, name=updated.name, action="updated",
                version=updated.version, warnings=warnings,
            )

        # id supplied but row gone → recreate with the original id so any
        # external references stay valid.
        flow = Flow(
            id=entry.id,
            name=entry.name,
            description=entry.description,
            cleanup_team_on_finish=True,
            owner_user=user,
        ).with_spec(clear_incomplete_marker(entry.spec))
    else:
        # No id → brand-new Flow with a freshly generated id.
        flow = Flow(
            name=entry.name,
            description=entry.description,
            cleanup_team_on_finish=True,
            owner_user=user,
        ).with_spec(clear_incomplete_marker(entry.spec))

    try:
        saved = storage.flow_create(flow)
    except IntegrityError:
        return FlowImportItemResult(
            id=entry.id, name=entry.name, action="error",
            error_code="DUPLICATE",
            error_message="flow id already exists",
        )
    return FlowImportItemResult(
        id=saved.id, name=saved.name, action="created",
        version=saved.version, warnings=warnings,
    )


@router.post("/import", response_model=FlowImportResponse)
def import_flows(
    payload: FlowImportPayload,
    user: UserDep,
    storage: StorageDep,
    overwrite: Annotated[
        bool, Query(description="Force write-back ignoring version (last-write-wins)")
    ] = False,
) -> FlowImportResponse:
    """Import (upsert) one or many Flow templates.

    Body must carry exactly one of ``flow`` (single) or ``flows`` (bulk).
    Per-Flow failures are reported in ``results`` rather than aborting the
    whole batch; only a malformed envelope returns ``400``.
    """
    if (payload.flow is None) == (payload.flows is None):
        raise ApiError(
            "INVALID_IMPORT_PAYLOAD",
            "exactly one of 'flow' or 'flows' must be provided",
            status_code=400,
        )
    entries = [payload.flow] if payload.flow is not None else list(payload.flows or [])
    results = [
        _import_one(e, user=user, storage=storage, overwrite=overwrite) for e in entries
    ]
    return FlowImportResponse(
        results=results,
        created=sum(1 for r in results if r.action == "created"),
        updated=sum(1 for r in results if r.action == "updated"),
        failed=sum(1 for r in results if r.action == "error"),
    )


def _evaluate_import(
    spec_dict: dict[str, Any],
    *,
    name: str,
    description: str,
    storage: StorageBackend,
) -> tuple[dict[str, Any], bool, FlowSpec | None]:
    """``(stored_spec, complete, strict_spec)`` for an imported spec.

    A spec that passes the same checks as an editor save is stored normally;
    anything else is stored as sanitised and marked incomplete.
    """
    spec_dict = drop_remote_flow_briefs(spec_dict)
    strict = strict_spec_or_none(spec_dict)
    complete = False
    if strict is not None and name.strip() and description.strip():
        try:
            validate_flow_against_db(strict, storage)
            complete = True
        except Exception:  # any failed check just means "finish it in the editor"
            complete = False
    if complete and strict is not None:
        return clear_incomplete_marker(strict).model_dump(mode="json", by_alias=False), True, strict
    variables = dict(spec_dict.get("variables") or {})
    variables[INCOMPLETE_VAR] = "true"
    return {**spec_dict, "variables": variables}, False, None


def _create_imported_flow(
    candidate: ImportCandidate,
    *,
    name: str,
    user: str,
    storage: StorageBackend,
) -> FlowLenientImportItem:
    """Store one imported Flow as a NEW Flow."""
    stored, complete, strict = _evaluate_import(
        candidate.spec, name=name, description=candidate.description, storage=storage,
    )
    # Keep the file's Flow id when it is free (remote nodes on other instances
    # may reference it); otherwise mint a new one.
    keep_id = bool(candidate.flow_id) and storage.flow_get(candidate.flow_id) is None
    for attempt in range(2):
        fields: dict[str, Any] = {
            "name": name,
            "description": candidate.description,
            "cleanup_team_on_finish": True,
            "owner_user": user,
            "spec": stored,
        }
        if keep_id and attempt == 0:
            fields["id"] = candidate.flow_id
        try:
            saved = storage.flow_create(Flow(**fields))
            break
        except IntegrityError:
            if attempt == 1 or not keep_id:
                raise
    warnings = _collect_flow_save_warnings(strict) if strict is not None else []
    return FlowLenientImportItem(
        id=saved.id, name=saved.name, action="created",
        incomplete=not complete, warnings=warnings,
    )


def _overwrite_with_import(
    existing: Flow,
    candidate: ImportCandidate,
    *,
    storage: StorageBackend,
) -> FlowLenientImportItem:
    """Import ``candidate`` over ``existing`` (same name), keeping the
    execution settings the import does not fill in."""
    existing = storage.flow_get(existing.id) or existing
    description = (
        candidate.description if candidate.description.strip() else existing.description
    )
    stored, complete, strict = _evaluate_import(
        merge_for_overwrite(existing.spec, candidate.spec),
        name=existing.name, description=description, storage=storage,
    )
    existing.description = description
    existing.cleanup_team_on_finish = True
    existing.spec = stored
    updated = storage.flow_update(existing, expected_version=existing.version)
    warnings = _collect_flow_save_warnings(strict) if strict is not None else []
    return FlowLenientImportItem(
        id=updated.id, name=updated.name, action="overwritten",
        incomplete=not complete, warnings=warnings,
    )


def _flows_by_name(storage: StorageBackend, user: str) -> dict[str, Flow]:
    """The user's Flows by name; on duplicates the most recently updated wins."""
    out: dict[str, Flow] = {}
    offset = 0
    while True:
        flows, total = storage.flow_list(owner_user=user, q=None, limit=200, offset=offset)
        for flow in flows:
            prev = out.get(flow.name)
            if prev is None or flow.updated_at > prev.updated_at:
                out[flow.name] = flow
        offset += len(flows)
        if not flows or offset >= total:
            return out


def _store_candidates(
    candidates: list[ImportCandidate],
    *,
    on_conflict: str,
    user: str,
    storage: StorageBackend,
) -> FlowLenientImportResponse:
    existing = _flows_by_name(storage, user)
    if on_conflict == "ask":
        clashes = [
            FlowImportConflict(name=c.name, existing_id=existing[c.name].id)
            for c in candidates if c.name in existing
        ]
        if clashes:
            return FlowLenientImportResponse(results=[], conflicts=clashes)
    if on_conflict == "overwrite":
        for c in candidates:
            target = existing.get(c.name)
            if target is not None and storage.run_count_active_for_flow(target.id) > 0:
                raise ApiError(
                    "RUNS_IN_PROGRESS",
                    f"flow {target.name!r} has active runs; cannot overwrite it",
                    status_code=409,
                )
    results: list[FlowLenientImportItem] = []
    taken = set(existing)
    for c in candidates:
        target = existing.get(c.name)
        if on_conflict == "overwrite" and target is not None:
            results.append(_overwrite_with_import(target, c, storage=storage))
            continue
        name = unique_flow_name(c.name, taken)
        taken.add(name)
        results.append(_create_imported_flow(c, name=name, user=user, storage=storage))
    logger.info(
        "flows_imported_lenient",
        user=user, on_conflict=on_conflict,
        created=sum(1 for r in results if r.action == "created"),
        overwritten=sum(1 for r in results if r.action == "overwritten"),
        incomplete=sum(1 for r in results if r.incomplete),
    )
    return FlowLenientImportResponse(
        results=results,
        created=sum(1 for r in results if r.action == "created"),
        overwritten=sum(1 for r in results if r.action == "overwritten"),
        incomplete=sum(1 for r in results if r.incomplete),
    )


@router.post("/import-lenient", response_model=FlowLenientImportResponse)
def import_flows_lenient(
    payload: FlowLenientImportPayload,
    user: UserDep,
    storage: StorageDep,
) -> FlowLenientImportResponse:
    """WebUI "导入 Flow": create Flows from an uploaded JSON document.

    Unlike ``/import`` (portable templates, strict, upsert by id) this accepts
    incomplete Flows: every field is checked on its own and a mistyped value
    is imported as empty. Flows that cannot pass the editor's save checks yet
    come back with ``incomplete=true`` and stay unrunnable until they are
    completed and saved in the editor. Only a document that contains no Flow
    at all is rejected (``400 UNRECOGNIZED_FLOW_FILE``).

    Name clashes with existing Flows follow ``onConflict`` (ask by default:
    nothing is imported and the clashes are returned in ``conflicts``).
    """
    candidates = candidates_from_document(
        payload.document, fallback_name=payload.fallback_name,
    )
    return _store_candidates(
        candidates, on_conflict=payload.on_conflict, user=user, storage=storage,
    )


@router.get("/{flow_id}", response_model=FlowDetail)
def get_flow(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
) -> FlowDetail:
    flow = storage.flow_get(flow_id)
    if flow is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(flow, user)
    return _to_detail(flow)


@router.put("/{flow_id}", response_model=FlowCreateResponse)
def update_flow(
    flow_id: Annotated[str, Path()],
    payload: FlowUpdatePayload,
    user: UserDep,
    storage: StorageDep,
) -> FlowCreateResponse:
    existing = storage.flow_get(flow_id)
    if existing is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(existing, user)
    # A running Run snapshots the spec at start but finalize re-reads the Flow
    # (merge advice / cleanup / version), so editing mid-run could affect it.
    # Refuse any edit while a Run is active (mirrors delete_flow).
    if storage.run_count_active_for_flow(flow_id) > 0:
        raise ApiError(
            "RUNS_IN_PROGRESS",
            f"flow {flow_id!r} has active runs; cannot edit",
            status_code=409,
        )
    _validate_flow_meta(description=payload.description)
    # Re-validate against DB (OpenClaw refs / repo paths might have changed).
    validate_flow_against_db(payload.spec, storage)
    existing.name = payload.name
    existing.description = payload.description
    # Product decision: always enable team cleanup after run finishes.
    existing.cleanup_team_on_finish = True
    existing.with_spec(clear_incomplete_marker(payload.spec))
    updated = storage.flow_update(existing, expected_version=payload.version)
    warnings = _collect_flow_save_warnings(payload.spec)
    return FlowCreateResponse(id=updated.id, version=updated.version, warnings=warnings)


@router.delete("/{flow_id}", status_code=204)
def delete_flow(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
) -> None:
    flow = storage.flow_get(flow_id)
    if flow is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(flow, user)
    if storage.run_count_active_for_flow(flow_id) > 0:
        raise ApiError(
            "RUNS_IN_PROGRESS",
            f"flow {flow_id!r} has active runs; cannot delete",
            status_code=409,
        )
    blocking_schedules = [
        s
        for s in storage.run_schedule_list(user=user)
        if any((it or {}).get("flow_id") == flow_id for it in (s.items or []))
    ]
    if blocking_schedules:
        raise ApiError(
            "FLOW_HAS_SCHEDULES",
            f"flow {flow_id!r} is referenced by {len(blocking_schedules)} scheduled "
            "task(s); remove them first",
            status_code=409,
            details={"schedule_names": [s.name or s.id for s in blocking_schedules]},
        )
    try:
        storage.flow_delete(flow_id)
    except IntegrityError as exc:
        # Defensive race guard: a run may become active between pre-check and
        # the actual delete transaction.
        raise ApiError(
            "RUNS_IN_PROGRESS",
            f"flow {flow_id!r} has active runs; cannot delete",
            status_code=409,
        ) from exc


# ──────────────────────────────────────────────────────────────────────
# Per-Flow webhook notifications
#
# Channels live in ``spec.variables[csflow.notify_webhooks]`` (JSON array),
# so they round-trip through import/export and un-upgraded backends like the
# other ``csflow.*`` variables. These endpoints read-modify-write ONLY that
# variable (bumping the Flow version) and are intentionally allowed even
# while runs are active — notification config never affects execution.
# ──────────────────────────────────────────────────────────────────────


class FlowWebhookChannel(_CamelModel):
    url: str
    # None / "" / "auto" → auto-detect the platform by URL host.
    format: str | None = None
    # Resolved format the next notification will use (response-only).
    effective_format: str | None = None


class FlowWebhookConfig(_CamelModel):
    channels: list[FlowWebhookChannel] = Field(default_factory=list)


class FlowWebhookTestPayload(_CamelModel):
    # When provided, test just this ad-hoc channel (lets the UI test a row
    # before saving). When omitted, test every SAVED channel.
    url: str | None = None
    format: str | None = None


class FlowWebhookTestResult(_CamelModel):
    success: bool
    message: str = ""


def _validate_webhook_url(raw: str | None) -> str:
    url = (raw or "").strip()
    if not url:
        raise ApiError("INVALID_WEBHOOK_URL", "Webhook URL must not be empty", status_code=422)
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ApiError(
            "INVALID_WEBHOOK_URL",
            "Webhook URL must start with http:// or https://",
            status_code=422,
        )
    return url


def _validate_webhook_format(raw: str | None) -> str | None:
    from app.services.run_notify import WEBHOOK_FORMATS

    fmt = (raw or "").strip().lower()
    if not fmt or fmt == "auto":
        return None
    if fmt not in WEBHOOK_FORMATS:
        raise ApiError(
            "INVALID_WEBHOOK_FORMAT",
            f"Unknown webhook format {fmt!r}; allowed: auto, " + ", ".join(WEBHOOK_FORMATS),
            status_code=422,
        )
    return fmt


def _webhook_config_response(channels: list[dict[str, Any]]) -> FlowWebhookConfig:
    from app.services.run_notify import resolve_webhook_format

    return FlowWebhookConfig(channels=[
        FlowWebhookChannel(
            url=c["url"],
            format=c.get("format"),
            effective_format=resolve_webhook_format(c["url"], c.get("format")),
        )
        for c in channels
    ])


def _get_owned_flow(flow_id: str, user: str, storage: StorageBackend) -> Flow:
    flow = storage.flow_get(flow_id)
    if flow is None:
        raise ApiError("NOT_FOUND", f"flow {flow_id!r} not found", status_code=404)
    _ensure_owner(flow, user)
    return flow


@router.get("/{flow_id}/notify-webhooks", response_model=FlowWebhookConfig)
def get_flow_notify_webhooks(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
) -> FlowWebhookConfig:
    """List the Flow's webhook channels (with resolved effective formats)."""
    from app.services.run_notify import parse_flow_channels

    flow = _get_owned_flow(flow_id, user, storage)
    channels = parse_flow_channels((flow.spec or {}).get("variables"))
    return _webhook_config_response(channels)


@router.put("/{flow_id}/notify-webhooks", response_model=FlowWebhookConfig)
def set_flow_notify_webhooks(
    flow_id: Annotated[str, Path()],
    payload: Annotated[FlowWebhookConfig, Body()],
    user: UserDep,
    storage: StorageDep,
) -> FlowWebhookConfig:
    """Replace the Flow's webhook channels (read-modify-write on variables)."""
    from app.services.run_notify import (
        FLOW_NOTIFY_WEBHOOKS_VAR,
        serialize_flow_channels,
    )

    flow = _get_owned_flow(flow_id, user, storage)
    validated: list[dict[str, Any]] = []
    seen: set[str] = set()
    for ch in payload.channels:
        url = _validate_webhook_url(ch.url)
        if url in seen:
            continue
        seen.add(url)
        validated.append({"url": url, "format": _validate_webhook_format(ch.format)})

    # Read-modify-write on the stored dict (not through FlowSpec): an imported
    # Flow that is still incomplete has no strict spec, and this endpoint only
    # owns the one variable.
    spec = dict(flow.spec or {})
    raw_vars = spec.get("variables")
    variables = dict(raw_vars) if isinstance(raw_vars, dict) else {}
    if validated:
        variables[FLOW_NOTIFY_WEBHOOKS_VAR] = serialize_flow_channels(validated)
    else:
        variables.pop(FLOW_NOTIFY_WEBHOOKS_VAR, None)
    spec["variables"] = variables
    flow.spec = spec
    storage.flow_update(flow, expected_version=flow.version)
    logger.info("flow_notify_webhooks_updated", flow_id=flow_id, channels=len(validated))
    return _webhook_config_response(validated)


@router.post("/{flow_id}/notify-webhooks/test", response_model=FlowWebhookTestResult)
async def test_flow_notify_webhooks(
    flow_id: Annotated[str, Path()],
    user: UserDep,
    storage: StorageDep,
    payload: Annotated[FlowWebhookTestPayload, Body()] = FlowWebhookTestPayload(),
) -> FlowWebhookTestResult:
    """Send a sample payload — to the ad-hoc channel in the body if given,
    else to every saved channel — and report the aggregate result."""
    import asyncio

    from app.services.run_notify import parse_flow_channels, post_webhook

    flow = _get_owned_flow(flow_id, user, storage)

    if payload.url is not None:
        targets = [{
            "url": _validate_webhook_url(payload.url),
            "format": _validate_webhook_format(payload.format),
        }]
    else:
        targets = parse_flow_channels((flow.spec or {}).get("variables"))
    if not targets:
        raise ApiError(
            "WEBHOOK_NOT_CONFIGURED",
            "No webhook channel configured for this flow.",
            status_code=409,
        )

    sample = {
        "event": "run_terminal_test",
        "runId": "run_test",
        "flowId": flow.id,
        "flowName": flow.name,
        "teamName": "csflow-test",
        "status": "completed",
        "isScheduled": False,
        "startedAt": None,
        "finishedAt": None,
        "content": "This is a sample leader report / checkpoint output line.",
    }

    def _run_all() -> tuple[bool, str]:
        results: list[str] = []
        all_ok = True
        for ch in targets:
            ok, detail = post_webhook(ch["url"], sample, fmt=ch.get("format"))
            all_ok = all_ok and ok
            results.append(f"{'ok' if ok else 'fail'}: {detail}")
        return all_ok, "; ".join(results)

    ok, message = await asyncio.to_thread(_run_all)
    return FlowWebhookTestResult(success=ok, message=message)
