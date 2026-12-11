"""Derived flows ("派生流程"): remote Flows a task starts once it completes."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app import flow_import as fi
from app.models import AgentKind, DerivedFlow, FlowAgent, FlowSpec, FlowTask
from app.scheduler import prompts
from app.validators import FlowValidationError
from app.validators import flow as flow_validators


def _derived(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "id": "derived-a",
        "baseUrl": "http://peer:17017",
        "flowId": "flow-r",
        "pairTokenRef": "remote-flow-r",
    }
    base.update(overrides)
    return base


def _spec(derived: list[dict[str, object]]) -> FlowSpec:
    return FlowSpec.model_validate({
        "agents": [
            {"id": "alice", "kind": "claude", "repo": "/tmp/r"},
            {"id": "leader", "kind": "claude", "repo": "/tmp/r", "isLeader": True},
        ],
        "tasks": [
            {"id": "t1", "ownerAgentId": "alice", "subject": "s", "derivedFlows": derived},
            {"id": "ts", "ownerAgentId": "leader", "subject": "sum",
             "isLeaderSummary": True, "dependsOn": ["t1"]},
        ],
    })


def test_old_specs_load_without_derived_flows() -> None:
    task = FlowTask.model_validate({"id": "t1", "ownerAgentId": "a", "subject": "s"})
    assert task.derived_flows == []
    assert task.model_dump(by_alias=True)["derivedFlows"] == []


def test_derived_flow_round_trips_camel_case() -> None:
    spec = _spec([_derived(remoteParamFields=["city"], inputs={"city": "Paris"})])
    (flow,) = spec.tasks[0].derived_flows
    assert flow.flow_id == "flow-r"
    dumped = spec.model_dump(mode="json", by_alias=True)["tasks"][0]["derivedFlows"][0]
    assert dumped["pairTokenRef"] == "remote-flow-r"
    assert dumped["remoteParamFields"] == ["city"]


@pytest.mark.parametrize("bad", [
    {"baseUrl": "peer:17017"},
    {"flowId": " "},
    {"pairTokenRef": ""},
    {"id": "bad id"},
])
def test_derived_flow_requires_complete_wiring(bad: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        _spec([_derived(**bad)])


def test_derived_flow_ids_unique_and_never_a_task_id() -> None:
    with pytest.raises(ValidationError):
        _spec([_derived(), _derived()])
    with pytest.raises(ValidationError):
        _spec([_derived(id="ts")])


def test_save_rejects_unregistered_pair_token(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.config import Config

    spec = _spec([_derived()])
    monkeypatch.setattr(
        "app.config.load_config",
        lambda: Config(external_remote_targets={"other": "secret"}),
    )
    with pytest.raises(FlowValidationError) as exc:
        flow_validators._validate_derived_flow_pair_tokens(spec)
    assert exc.value.code == flow_validators.ERROR_EXTERNAL_PAIR_TOKEN_NOT_FOUND

    monkeypatch.setattr(
        "app.config.load_config",
        lambda: Config(external_remote_targets={"remote-flow-r": "secret"}),
    )
    flow_validators._validate_derived_flow_pair_tokens(spec)


def test_overwrite_import_keeps_derived_flows_the_import_leaves_empty() -> None:
    old = {
        "agents": [{"id": "a", "kind": "claude"}],
        "tasks": [{"id": "t1", "ownerAgentId": "a", "subject": "s",
                   "derivedFlows": [_derived()]}],
    }
    new = fi.sanitize_spec({
        "agents": [{"id": "a", "kind": "claude"}],
        "tasks": [{"id": "t1", "ownerAgentId": "a", "subject": "s"}],
    })
    merged = fi.merge_for_overwrite(old, new)
    (task,) = merged["tasks"]
    assert [d["flow_id"] for d in task["derived_flows"]] == ["flow-r"]


def _ctx(task: FlowTask, agent: FlowAgent, targets: tuple[prompts.RemoteParamTarget, ...]):
    return prompts.DispatchContext(
        run_id="run-1", team_name="team-1", flow_description="goal",
        flow_inputs={}, user="u", agent=agent, task=task,
        leader_agent_id="leader", remote_param_targets=targets,
    )


_TARGET = prompts.RemoteParamTarget(
    downstream_task_id="derived-a", agent_id="", flow_name="Remote report",
    flow_description="Write the weekly report.", param_fields=("city",),
    derived=True,
)


def test_worker_and_leader_prompts_ask_for_derived_flow_params() -> None:
    worker = FlowAgent(id="alice", kind=AgentKind.claude, repo="/tmp/r")
    msg = prompts.build_worker_dispatch(
        _ctx(FlowTask(id="t1", owner_agent_id="alice", subject="s"), worker, (_TARGET,)),
    )
    assert "1 remote Flow(s) this task starts when it completes" in msg
    assert f"{prompts.REMOTE_PARAMS_HEADER}: t1 derived-a" in msg
    assert "Remote report" in msg

    leader = FlowAgent(id="leader", kind=AgentKind.claude, repo="/tmp/r", is_leader=True)
    summary = FlowTask(id="ts", owner_agent_id="leader", subject="sum", is_leader_summary=True)
    msg = prompts.build_leader_dispatch(_ctx(summary, leader, (_TARGET,)))
    assert f"{prompts.REMOTE_PARAMS_HEADER}: ts derived-a" in msg


def test_external_task_sheet_asks_for_derived_flow_params() -> None:
    human = FlowAgent(id="h", kind=AgentKind.external, external={"channel": "human"})
    sheet = prompts.build_external_task_text(
        _ctx(FlowTask(id="t1", owner_agent_id="h", subject="s"), human, (_TARGET,)),
        lang="zh",
    )
    assert "1 个本任务完成后启动的远程 Flow需要参数" in sheet
    assert f"{prompts.REMOTE_PARAMS_HEADER}: t1 derived-a" in sheet


def test_decompose_prompt_defines_derived_flows_as_keep_only() -> None:
    from app.services import task_decompose as td

    assert "### `derivedFlows` — keep, never create" in td._DECOMPOSE_CORE
    line = td._yaml_lines([{"id": "t1", "derivedFlows": [{"id": "derived-a"}]}])
    assert 'derivedFlows=[{"id": "derived-a"}]' in line


def test_derived_flow_model_is_exported() -> None:
    assert DerivedFlow.model_fields["pair_token_ref"].alias == "pairTokenRef"
