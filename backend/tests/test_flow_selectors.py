"""选择器 (selectors): structure, decisions, scheduling, pause / resume, API, import.

A selector packs branches of ordinary tasks; once its entry completes exactly
one branch runs and the others are left out (app/flow_selectors.py).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import load_config, save_config
from app.flow_import import ensure_flow_runnable, lenient_spec, merge_for_overwrite, sanitize_spec
from app.flow_selectors import (
    SELECTOR_DECIDED_EVENT,
    SELECTOR_WAITING_EVENT,
    build_index,
    excluded_agent_ids,
    excluded_task_ids,
    parse_selector_reply,
    selector_structure_errors,
    undecided_task_ids,
)
from app.main import create_app
from app.models import (
    AgentKind,
    ExternalChannel,
    ExternalNodeConfig,
    Flow,
    FlowAgent,
    FlowRun,
    FlowSpec,
    FlowTask,
    MergeStrategy,
    RunStatus,
)
from app.scheduler.compiler import CompileResult
from app.scheduler.controller import RunController, SchedulerBlockedError, _TaskState
from app.scheduler.failure import TaskSnapshot
from app.scheduler.naming import team_name_for_run
from app.scheduler.run_metadata import (
    SELECTOR_STATE_KEY,
    UNATTENDED_KEY,
    mark_selector_waiting,
    read_pause_state,
    read_selector_decisions,
    read_selector_state,
    write_selector_decision,
)
from app.scheduler.sessions.base import WorkerSession
from app.storage import get_storage
from app.validators.flow import FlowValidationError, validate_flow_spec
from app.worktree.lookup import WorktreeInfo


# ── helpers ────────────────────────────────────────────────────────────


def _agent(aid: str, *, leader: bool = False) -> FlowAgent:
    return FlowAgent(id=aid, kind=AgentKind.claude, repo="/tmp/main", is_leader=leader,
                     merge_strategy=MergeStrategy.manual)


def _spec_dict(mode: str = "ai", **selector_overrides: Any) -> dict[str, Any]:
    """up → selector S {A: [a1], B: [b1 → b2]} → down → summary."""
    selector = {
        "id": "S",
        "name": "按类型",
        "mode": mode,
        "dependsOn": ["up"],
        "branches": [
            {"id": "A", "name": "前端", "condition": "只改页面", "taskIds": ["a1"], "outputTaskId": "a1"},
            {"id": "B", "name": "后端", "condition": "要改接口", "taskIds": ["b1", "b2"], "outputTaskId": "b2"},
        ],
    }
    selector.update(selector_overrides)
    return {
        "agents": [a.model_dump(mode="json", by_alias=True) for a in (
            _agent("u"), _agent("a"), _agent("b"), _agent("d"), _agent("leader", leader=True),
        )],
        "tasks": [
            {"id": "up", "ownerAgentId": "u", "subject": "需求分析", "dependsOn": []},
            {"id": "a1", "ownerAgentId": "a", "subject": "写页面", "dependsOn": ["up"]},
            {"id": "b1", "ownerAgentId": "b", "subject": "写接口", "dependsOn": ["up"]},
            {"id": "b2", "ownerAgentId": "b", "subject": "测接口", "dependsOn": ["b1"]},
            {"id": "down", "ownerAgentId": "d", "subject": "部署", "dependsOn": ["a1", "b2"]},
            {"id": "ts", "ownerAgentId": "leader", "subject": "汇总", "dependsOn": ["down"], "isLeaderSummary": True},
        ],
        "selectors": [selector],
    }


def _spec(mode: str = "ai", **kw: Any) -> FlowSpec:
    return FlowSpec.model_validate(_spec_dict(mode, **kw))


class _Session(WorkerSession):
    def __init__(self, *, agent: FlowAgent, team_name: str, run_id: str) -> None:
        super().__init__(agent=agent, team_name=team_name, run_id=run_id)
        self.dispatched: list[tuple[str, str]] = []

    async def _do_spawn(self) -> None:
        pass

    async def _do_dispatch(self, *, message: str, task_id: str) -> None:
        self.dispatched.append((task_id, message))

    async def _do_resume(self) -> None:
        pass

    async def _do_shutdown(self) -> None:
        pass


class _Lookup:
    async def list_team(self, team, *, repo=None, force=False):
        return []

    async def get(self, team, agent_name, *, repo=None, force=False):
        return WorktreeInfo(agent_name=agent_name, branch_name=f"clawteam/{team}/{agent_name}",
                            worktree_path=f"/tmp/wt/{agent_name}", repo_root="/tmp/main", base_branch="main")


def _snap(tid: str, owner: str, status: str) -> TaskSnapshot:
    return TaskSnapshot(task_id=tid, owner_agent_id=owner, status=status, locked_by_agent=None,
                        metadata={}, dispatched_at_epoch=None)


class _Harness:
    """A controller over the test spec with recording sessions, a settable snapshot,
    leader inbox, fake ClawTeam updates and a scripted headless leader."""

    def __init__(self, spec: FlowSpec, monkeypatch: pytest.MonkeyPatch, *, inputs: dict | None = None,
                 update_ok: bool = True, run_id: str = "run-sel00001") -> None:
        storage = get_storage()
        flow = storage.flow_create(Flow(name="f", description="上线一个需求", owner_user="alice").with_spec(spec))
        self.run = storage.run_create(FlowRun(
            id=run_id, flow_id=flow.id, flow_version=1, team_name=team_name_for_run(run_id),
            status=RunStatus.running, inputs=dict(inputs or {}), user="alice",
        ))
        self.sessions: dict[str, _Session] = {}
        self.snapshots: list[TaskSnapshot] = []
        self.inbox: list[dict[str, str]] = []
        self.updates: list[dict[str, Any]] = []
        self.leader_replies: list[str] = []
        self.leader_prompts: list[str] = []
        harness = self

        class _Mcp:
            async def task_update(self, team_name, task_id, **kwargs):
                if not update_ok:
                    raise RuntimeError("clawteam down")
                harness.updates.append({"task_id": task_id, **kwargs})
                return {"id": task_id}

        async def _get_mcp(*, user: str):
            return _Mcp()

        monkeypatch.setattr("app.integrations.clawteam_mcp.get_mcp_client", _get_mcp)

        def factory(agent: FlowAgent) -> WorkerSession:
            s = _Session(agent=agent, team_name=self.run.team_name, run_id=self.run.id)
            self.sessions[agent.id] = s
            return s

        async def snaps() -> list[TaskSnapshot]:
            return list(self.snapshots)

        async def inbox() -> list[dict[str, str]]:
            return list(self.inbox)

        f2c = {t.id: f"ct-{t.id}" for t in spec.tasks}
        self.rc = RunController(
            run=self.run, spec=spec, flow=flow, flow_description="上线一个需求",
            worktree_lookup=_Lookup(), session_factory=factory, snapshot_provider=snaps,
            leader_inbox_provider=inbox,
            compile_result=CompileResult(team_name=self.run.team_name, leader_agent_id="leader",
                                         flow_to_clawteam=f2c, clawteam_to_flow={v: k for k, v in f2c.items()},
                                         member_count=len(spec.agents)),
        )

        async def capture(leader, prompt, **kw):
            self.leader_prompts.append(prompt)
            if not self.leader_replies:
                raise RuntimeError("leader unavailable")
            return self.leader_replies.pop(0)

        self.rc._headless_capture_leader = capture  # type: ignore[method-assign]

    def set(self, **statuses: str) -> None:
        owners = {t.id: t.owner_agent_id for t in self.rc.spec.tasks}
        self.snapshots[:] = [_snap(tid, owners[tid], st) for tid, st in statuses.items()]

    def dispatched(self) -> list[str]:
        return [tid for s in self.sessions.values() for tid, _ in s.dispatched]

    def events(self, etype: str) -> list[Any]:
        return [e for e in get_storage().event_list(run_id=self.run.id, limit=100000) if e.type == etype]


ENTRY_DONE = dict(up="completed", a1="pending", b1="pending", b2="blocked", down="blocked", ts="blocked")


# ── structure ──────────────────────────────────────────────────────────


def test_old_specs_load_and_selectors_round_trip_camel_case() -> None:
    old = _spec_dict()
    old.pop("selectors")
    assert FlowSpec.model_validate(old).selectors == []
    spec = _spec()
    dumped = spec.model_dump(mode="json", by_alias=True)
    assert dumped["selectors"][0]["branches"][1]["outputTaskId"] == "b2"
    assert FlowSpec.model_validate(dumped) == spec
    assert selector_structure_errors(spec) == []
    validate_flow_spec(spec)


@pytest.mark.parametrize(
    ("change", "fragment"),
    [
        (lambda d: d["selectors"][0]["branches"].pop(), "at least 2 branches"),
        (lambda d: d["selectors"][0]["branches"][0].update(outputTaskId="b1"), "output task"),
        (lambda d: d["selectors"][0]["branches"][0]["taskIds"].append("b1"), "more than one branch"),
        (lambda d: d["selectors"][0]["branches"][0]["taskIds"].append("ts"), "leader summary"),
        (lambda d: d["selectors"][0]["branches"][0].update(condition=" "), "condition"),
        (lambda d: d["selectors"][0]["branches"][0].update(taskIds=["a1", "zz"]), "unknown task"),
        (lambda d: d["tasks"][1].update(dependsOn=["b1"]), "another branch"),
        (lambda d: d["tasks"][4].update(dependsOn=["a1"]), "every branch"),
        (lambda d: d["tasks"][4].update(dependsOn=["a1", "b1", "b2"]), "every branch"),
        (lambda d: d["tasks"][5].update(dependsOn=["a1"]), "every branch"),
        (lambda d: d["selectors"][0].update(dependsOn=["down"]), "a loop"),
        (lambda d: d["selectors"][0].update(dependsOn=["a1"]), "own branch task"),
        (lambda d: d["selectors"].append(dict(d["selectors"][0])), "duplicate selector"),
    ],
)
def test_structure_rules(change, fragment: str) -> None:
    d = _spec_dict()
    change(d)
    spec = FlowSpec.model_validate(d)
    errors = selector_structure_errors(spec)
    assert any(fragment in e for e in errors), errors
    with pytest.raises(FlowValidationError) as exc:
        validate_flow_spec(spec)
    assert exc.value.code in ("INVALID_SELECTOR", "INVALID_DAG")


def test_human_mode_needs_no_condition_and_selectors_can_follow_each_other() -> None:
    d = _spec_dict("human")
    for b in d["selectors"][0]["branches"]:
        b["condition"] = ""
    # A second selector whose entry is the first selector (all of its outputs).
    d["tasks"].insert(4, {"id": "c1", "ownerAgentId": "a", "subject": "c1", "dependsOn": []})
    d["tasks"].insert(5, {"id": "c2", "ownerAgentId": "b", "subject": "c2", "dependsOn": []})
    d["tasks"][-2]["dependsOn"] = ["c1", "c2"]
    d["selectors"].append({"id": "T", "mode": "human", "dependsOn": ["a1", "b2"], "branches": [
        {"id": "X", "taskIds": ["c1"], "outputTaskId": "c1"},
        {"id": "Y", "taskIds": ["c2"], "outputTaskId": "c2"},
    ]})
    assert selector_structure_errors(FlowSpec.model_validate(d)) == []


def test_two_selectors_waiting_on_each_other_are_refused() -> None:
    d = _spec_dict("human")
    d["tasks"].append({"id": "c1", "ownerAgentId": "a", "subject": "c1", "dependsOn": []})
    d["tasks"].append({"id": "c2", "ownerAgentId": "b", "subject": "c2", "dependsOn": []})
    d["selectors"][0]["dependsOn"] = ["c1", "c2"]
    d["selectors"].append({"id": "T", "mode": "human", "dependsOn": ["a1", "b2"], "branches": [
        {"id": "X", "taskIds": ["c1"], "outputTaskId": "c1"},
        {"id": "Y", "taskIds": ["c2"], "outputTaskId": "c2"},
    ]})
    assert any("a loop" in e for e in selector_structure_errors(FlowSpec.model_validate(d)))


def test_branch_tasks_depend_on_the_outside_tasks_the_user_chose() -> None:
    """A branch task may depend on tasks outside the selector (never another branch);
    a dependency that closes a loop is refused like any other."""
    d = _spec_dict()
    d["tasks"].insert(1, {"id": "extra", "ownerAgentId": "u", "subject": "补充材料", "dependsOn": []})
    d["tasks"][4]["dependsOn"] = ["b1", "extra"]  # b2: in its branch plus one outside upstream
    d["tasks"][2]["dependsOn"] = []  # a1 takes nothing from outside
    spec = FlowSpec.model_validate(d)
    assert selector_structure_errors(spec) == []
    validate_flow_spec(spec)
    loop = _spec_dict()
    loop["tasks"][2]["dependsOn"] = ["down"]  # b1 waits for what waits for its branch
    with pytest.raises(FlowValidationError) as exc:
        validate_flow_spec(FlowSpec.model_validate(loop))
    assert exc.value.code in ("INVALID_DAG", "INVALID_SELECTOR")


def _external(aid: str, channel: ExternalChannel, **kw: Any) -> FlowAgent:
    return FlowAgent(id=aid, kind=AgentKind.external, external=ExternalNodeConfig(channel=channel, **kw))


async def test_every_kind_of_branch_task_runs_by_its_own_dependencies(monkeypatch) -> None:
    """Local agent, human, webhook and remote hyFlow tasks in a branch: the ones that depend on
    an outside upstream get its output (a remote one its params too), the ones that depend on
    nothing are dispatched once the branch is chosen."""
    agents = [
        _agent("u"), _agent("b"), _agent("d"), _agent("leader", leader=True),
        _external("h", ExternalChannel.human),
        _external("w", ExternalChannel.webhook, endpoint_url="http://partner.example/hook"),
        _external("r", ExternalChannel.remote_csflow, base_url="http://peer:17017", flow_id="f-remote",
                  pair_token_ref="peer", remote_param_fields=["需求描述"]),
    ]
    spec = FlowSpec.model_validate({
        "agents": [a.model_dump(mode="json", by_alias=True) for a in agents],
        "tasks": [
            {"id": "up", "ownerAgentId": "u", "subject": "需求分析", "dependsOn": []},
            {"id": "h1", "ownerAgentId": "h", "subject": "人工确认", "dependsOn": ["up"]},
            {"id": "w1", "ownerAgentId": "w", "subject": "外部系统处理", "dependsOn": []},
            {"id": "wa", "ownerAgentId": "w", "subject": "汇合", "dependsOn": ["h1", "w1"]},
            {"id": "r1", "ownerAgentId": "r", "subject": "远程流程", "dependsOn": ["up"]},
            {"id": "b1", "ownerAgentId": "b", "subject": "本地开发", "dependsOn": []},
            {"id": "b2", "ownerAgentId": "b", "subject": "合并结果", "dependsOn": ["r1", "b1"]},
            {"id": "down", "ownerAgentId": "d", "subject": "部署", "dependsOn": ["wa", "b2"]},
            {"id": "ts", "ownerAgentId": "leader", "subject": "汇总", "dependsOn": ["down"], "isLeaderSummary": True},
        ],
        "selectors": [{
            "id": "S", "name": "方式", "mode": "ai", "dependsOn": ["up"],
            "branches": [
                {"id": "A", "condition": "人工", "taskIds": ["h1", "w1", "wa"], "outputTaskId": "wa"},
                {"id": "B", "condition": "远程", "taskIds": ["r1", "b1", "b2"], "outputTaskId": "b2"},
            ],
        }],
    })
    assert selector_structure_errors(spec) == []
    tasks = {t.id: t for t in spec.tasks}
    agents_by_id = {a.id: a for a in spec.agents}
    for branch, starts in (("A", {"h1", "w1"}), ("B", {"r1", "b1"})):
        h = _Harness(spec, monkeypatch, run_id=f"run-sel0000{branch.lower()}")
        h.inbox[:] = [{"from_agent": "u", "content": "task up done: 需求ABC-123"}]
        for tid in ("h1", "r1", "w1", "b1"):
            ctx = await h.rc._compose_dispatch_context(agents_by_id[tasks[tid].owner_agent_id], tasks[tid])
            outputs = [o.task_id for o in ctx.upstream_outputs]
            assert outputs == (["up"] if tid in ("h1", "r1") else []), tid
            if outputs:
                assert "需求ABC-123" in repr(ctx.upstream_outputs[0])
        up_ctx = await h.rc._compose_dispatch_context(agents_by_id["u"], tasks["up"])
        assert [t.downstream_task_id for t in up_ctx.remote_param_targets] == ["r1"]
        # Entry done, branch chosen: its tasks with nothing left to wait for go out, with or without upstreams.
        h.leader_replies[:] = [f"csflow-selector: S {branch}\nreason: 测试"]
        h.set(up="completed", h1="pending", w1="pending", wa="blocked", r1="pending", b1="pending",
              b2="blocked", down="blocked", ts="blocked")
        await h.rc.tick()
        await h.rc.tick()
        await h.rc.tick()
        assert set(h.dispatched()) == starts, branch


async def test_a_remote_flow_as_branch_output_hands_its_result_downstream(monkeypatch) -> None:
    """A branch taken out into a Flow of its own (Studio's 抽取为子流程) is one remote hyFlow
    task, the branch's output: chosen, it runs; once it reports back the task after the
    selector gets its result, and nothing of the branch left out."""
    agents = [
        _agent("u"), _agent("a"), _agent("d"), _agent("leader", leader=True),
        _external("r", ExternalChannel.remote_csflow, base_url="http://peer:17017", flow_id="f-sub",
                  pair_token_ref="peer"),
    ]
    spec = FlowSpec.model_validate({
        "agents": [a.model_dump(mode="json", by_alias=True) for a in agents],
        "tasks": [
            {"id": "up", "ownerAgentId": "u", "subject": "需求分析", "dependsOn": []},
            {"id": "a1", "ownerAgentId": "a", "subject": "直接发布", "dependsOn": ["up"]},
            {"id": "r1", "ownerAgentId": "r", "subject": "完整评审", "dependsOn": ["up"]},
            {"id": "down", "ownerAgentId": "d", "subject": "归档", "dependsOn": ["a1", "r1"]},
            {"id": "ts", "ownerAgentId": "leader", "subject": "汇总", "dependsOn": ["down"], "isLeaderSummary": True},
        ],
        "selectors": [{
            "id": "S", "name": "发布方式", "mode": "ai", "dependsOn": ["up"],
            "branches": [
                {"id": "A", "condition": "改动小", "taskIds": ["a1"], "outputTaskId": "a1"},
                {"id": "B", "condition": "改动大", "taskIds": ["r1"], "outputTaskId": "r1"},
            ],
        }],
    })
    assert selector_structure_errors(spec) == []
    tasks = {t.id: t for t in spec.tasks}
    h = _Harness(spec, monkeypatch, run_id="run-selremote1")
    h.inbox[:] = [{"from_agent": "u", "content": "task up done: 需求ABC"}]
    h.leader_replies[:] = ["csflow-selector: S B\nreason: 改动大"]
    h.set(up="completed", a1="pending", r1="pending", down="blocked", ts="blocked")
    for _ in range(3):
        await h.rc.tick()
    assert set(h.dispatched()) == {"r1"}
    assert "a1" in excluded_task_ids(spec, read_selector_decisions(get_storage().run_get(h.run.id)))
    # The remote Flow's result comes in as any external result does: a line from its node.
    h.inbox.append({"from_agent": "r", "content": "task r1 done: 评审通过 PR-42"})
    h.set(up="completed", a1="completed", r1="completed", down="pending", ts="blocked")
    await h.rc.tick()
    ctx = await h.rc._compose_dispatch_context(next(a for a in agents if a.id == "d"), tasks["down"])
    assert [o.task_id for o in ctx.upstream_outputs] == ["r1"]
    assert "PR-42" in repr(ctx.upstream_outputs[0])


async def test_a_branch_task_without_upstreams_gets_what_any_first_task_gets(monkeypatch) -> None:
    """The flow goal and the run's params reach a branch task with no upstream exactly as
    they reach a task outside every selector with no upstream."""
    d = _spec_dict()
    d["tasks"][1]["dependsOn"] = []  # a1: nothing before it
    h = _Harness(FlowSpec.model_validate(d), monkeypatch, inputs={"需求编号": "REQ-7"})
    tasks = {t.id: t for t in h.rc.spec.tasks}
    agents = {a.id: a for a in h.rc.spec.agents}
    outside = await h.rc._compose_dispatch_context(agents["u"], tasks["up"])
    inside = await h.rc._compose_dispatch_context(agents["a"], tasks["a1"])
    for ctx in (outside, inside):
        assert ctx.flow_description == "上线一个需求"
        assert ctx.flow_inputs.get("需求编号") == "REQ-7"
        assert ctx.upstream_outputs == []
    # Dispatched once the branch is chosen, with the same goal and params as the first task.
    h.set(up="pending", a1="pending", b1="blocked", b2="blocked", down="blocked", ts="blocked")
    await h.rc.tick()
    h.leader_replies[:] = ["csflow-selector: S A\nreason: 只改页面"]
    h.inbox[:] = [{"from_agent": "u", "content": "task up done: 只改一个按钮"}]
    h.set(up="completed", a1="pending", b1="blocked", b2="blocked", down="blocked", ts="blocked")
    for _ in range(3):
        await h.rc.tick()
    msgs = {t: m for s in h.sessions.values() for t, m in s.dispatched}
    assert {"up", "a1"} <= set(msgs)
    # Workers get the run's params (the overall goal goes to the summary's leader) — the
    # same for a branch task as for the first task of the flow.
    for tid in ("up", "a1"):
        assert "## Runtime inputs" in msgs[tid] and "REQ-7" in msgs[tid], tid
    assert ("上线一个需求" in msgs["up"]) == ("上线一个需求" in msgs["a1"])


async def test_entry_on_one_upstream_or_on_a_whole_selector(monkeypatch) -> None:
    """A branch task may wait for one outside task, or for a whole selector before it (all of
    its exits); at run time it gets that task's output, or the chosen branch's output only."""
    d = _spec_dict("human")
    d["tasks"] = [t for t in d["tasks"] if t["id"] not in ("down", "ts")] + [
        {"id": "c1", "ownerAgentId": "a", "subject": "整合", "dependsOn": ["a1", "b2"]},
        {"id": "c2", "ownerAgentId": "b", "subject": "复核需求", "dependsOn": ["up"]},
        {"id": "ts", "ownerAgentId": "leader", "subject": "汇总", "dependsOn": ["c1", "c2"], "isLeaderSummary": True},
    ]
    d["selectors"].append({"id": "T", "name": "第二步", "mode": "human", "dependsOn": ["a1", "b2", "up"], "branches": [
        {"id": "X", "taskIds": ["c1"], "outputTaskId": "c1"},
        {"id": "Y", "taskIds": ["c2"], "outputTaskId": "c2"},
    ]})
    spec = FlowSpec.model_validate(d)
    assert selector_structure_errors(spec) == []
    validate_flow_spec(spec)
    half = _spec_dict("human")
    half["tasks"].append({"id": "c9", "ownerAgentId": "a", "subject": "c9", "dependsOn": ["b2"]})
    assert any("every branch" in e for e in selector_structure_errors(FlowSpec.model_validate(half)))

    inputs = {SELECTOR_STATE_KEY: {"decided": {"S": {"branch": "B", "source": "user"}, "T": {"branch": "X", "source": "user"}}, "waiting": {}}}
    h = _Harness(spec, monkeypatch, inputs=inputs, run_id="run-sel0000w")
    h.inbox[:] = [
        {"from_agent": "u", "content": "task up done: UP-OUT"},
        {"from_agent": "a", "content": "task a1 done: STRAY-A"},
        {"from_agent": "b", "content": "task b2 done: RESULT-B"},
    ]
    tasks = {t.id: t for t in h.rc.spec.tasks}
    agents = {a.id: a for a in h.rc.spec.agents}
    c1 = await h.rc._compose_dispatch_context(agents["a"], tasks["c1"])
    assert [o.task_id for o in c1.upstream_outputs] == ["b2"]
    assert "RESULT-B" in repr(c1.upstream_outputs) and "STRAY-A" not in repr(c1.upstream_outputs)
    c2 = await h.rc._compose_dispatch_context(agents["b"], tasks["c2"])
    assert [o.task_id for o in c2.upstream_outputs] == ["up"]


def test_exclusion_helpers() -> None:
    spec = _spec()
    index = build_index(spec)
    assert undecided_task_ids(index, {}) == {"a1", "b1", "b2"}
    assert excluded_task_ids(spec, {"S": "A"}) == {"b1", "b2"}
    assert excluded_task_ids(spec, {"S": "nope"}) == set()
    assert undecided_task_ids(index, {"S": "A"}) == set()
    assert excluded_agent_ids(spec, {"b1", "b2"}) == {"b"}
    assert excluded_agent_ids(spec, {"b1"}) == set()


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        ("csflow-selector: S A\nreason: 只改了页面", ("A", "只改了页面")),
        ("blah\n`csflow-selector: S B`\nreason: 需要接口", ("B", "需要接口")),
        ("csflow-selector: S A\ncsflow-selector: S B", (None, "")),
        ("csflow-selector: OTHER A", (None, "")),
        ("csflow-selector: S Z", (None, "")),
        ("Line 1: `csflow-selector: S ` followed by ONE branch id from `A`, `B`.", (None, "")),
        ("", (None, "")),
    ],
)
def test_parse_selector_reply(reply: str, expected: tuple) -> None:
    assert parse_selector_reply(reply, "S", ["A", "B"]) == expected


def test_a_decision_is_final_and_clears_the_wait() -> None:
    run = FlowRun(flow_id="f", flow_version=1, team_name="t", user="u", inputs={})
    assert mark_selector_waiting(run, selector_id="S", why="human")
    assert not mark_selector_waiting(run, selector_id="S", why="human")
    assert write_selector_decision(run, selector_id="S", branch_id="A", source="user")
    assert not write_selector_decision(run, selector_id="S", branch_id="B", source="ai")
    assert read_selector_decisions(run) == {"S": "A"}
    assert read_selector_state(run)["waiting"] == {}
    assert not mark_selector_waiting(run, selector_id="S", why="ai_failed")


# ── scheduling ─────────────────────────────────────────────────────────


async def test_branches_wait_for_the_choice_and_only_the_chosen_one_runs(monkeypatch) -> None:
    h = _Harness(_spec(), monkeypatch)
    h.set(up="pending", a1="blocked", b1="blocked", b2="blocked", down="blocked", ts="blocked")
    await h.rc.tick()
    assert h.dispatched() == ["up"]
    assert h.leader_prompts == []

    # Entry done; ClawTeam unblocks both branches' first tasks — the leader picks B.
    h.inbox[:] = [{"from_agent": "u", "content": "task up done: 需要新增一个接口"}]
    h.leader_replies[:] = ["csflow-selector: S B\nreason: 需要接口"]
    h.set(**ENTRY_DONE)
    await h.rc.tick()
    assert "需要新增一个接口" in h.leader_prompts[0] and "`A`" in h.leader_prompts[0]
    assert read_selector_decisions(get_storage().run_get(h.run.id)) == {"S": "B"}, "decision must be durable"
    assert "b1" in h.dispatched() and "a1" not in h.dispatched()
    # The entry's output reaches the chosen branch's first task through the selector.
    [(_, b1_msg)] = [(t, m) for s in h.sessions.values() for t, m in s.dispatched if t == "b1"]
    assert "需要新增一个接口" in b1_msg
    assert {u["task_id"] for u in h.updates if u.get("status") == "completed"} == {"ct-a1"}
    [decided] = h.events(SELECTOR_DECIDED_EVENT)
    assert decided.payload["branchId"] == "B" and decided.payload["excludedTaskIds"] == ["a1"]
    assert decided.payload["source"] == "ai" and decided.payload["reason"] == "需要接口"

    # a1 was forced completed: no side effect, no task_completed, never dispatched.
    h.inbox.append({"from_agent": "a", "content": "task a1 done: STRAY-A"})
    h.inbox.append({"from_agent": "b", "content": "task b2 done: RESULT-B"})
    h.set(up="completed", a1="completed", b1="completed", b2="completed", down="pending", ts="blocked")
    await h.rc.tick()
    completed_events = {e.task_id for e in h.events("task_completed")}
    assert "a1" not in completed_events and "b2" in completed_events
    assert "a" not in h.sessions or not h.sessions["a"].dispatched
    [(_, down_msg)] = [(t, m) for s in h.sessions.values() for t, m in s.dispatched if t == "down"]
    assert "RESULT-B" in down_msg and "STRAY-A" not in down_msg
    assert len(h.events(SELECTOR_DECIDED_EVENT)) == 1, "announced once"
    outcome = h.rc._build_outcome()
    assert "a1" in outcome.skipped_task_ids and "a1" not in outcome.completed_task_ids
    states = {r["task_id"]: r["state"] for r in h.rc._task_execution_records()}
    assert states["a1"] == "excluded"


async def test_leader_that_cannot_decide_pauses_the_run(monkeypatch) -> None:
    h = _Harness(_spec(), monkeypatch)
    h.leader_replies[:] = ["I think both are fine", "csflow-selector: S A\ncsflow-selector: S B"]
    h.set(**ENTRY_DONE)
    await h.rc.tick()
    assert len(h.leader_prompts) == 2, "one retry"
    assert h.rc._pause_evt.is_set() and h.rc._pause_reason == "selector"
    assert h.dispatched() == []
    stored = get_storage().run_get(h.run.id)
    assert read_selector_state(stored)["waiting"]["S"]["why"] == "ai_failed"
    assert read_selector_decisions(stored) == {}
    assert h.events(SELECTOR_WAITING_EVENT)[0].payload["why"] == "ai_failed"


async def test_human_selector_waits_then_runs_what_the_person_chose(monkeypatch) -> None:
    h = _Harness(_spec("human"), monkeypatch)
    h.set(**ENTRY_DONE)
    await h.rc.tick()
    await h.rc.tick()
    assert h.dispatched() == [] and not h.rc._pause_evt.is_set()
    assert h.leader_prompts == []
    assert read_selector_state(get_storage().run_get(h.run.id))["waiting"]["S"]["why"] == "human"
    assert len(h.events(SELECTOR_WAITING_EVENT)) == 1

    # The choose API writes the decision into the live controller's run (and the DB).
    write_selector_decision(h.rc.run, selector_id="S", branch_id="A", source="user")
    # Mid-tick consistency: the held set already follows the new decision.
    assert {"b1", "b2"} <= h.rc._selector_held_task_ids() and "a1" not in h.rc._selector_held_task_ids()
    await h.rc.tick()
    assert h.dispatched() == ["a1"]
    assert h.rc._excluded_task_ids == {"b1", "b2"}
    [decided] = h.events(SELECTOR_DECIDED_EVENT)
    assert decided.payload["source"] == "user" and decided.payload["branchId"] == "A"


async def test_unattended_run_pauses_at_a_human_selector(monkeypatch) -> None:
    h = _Harness(_spec("human"), monkeypatch, inputs={UNATTENDED_KEY: True})
    h.set(**ENTRY_DONE)
    await h.rc.tick()
    assert h.rc._pause_evt.is_set() and h.rc._pause_reason == "selector"
    assert h.dispatched() == []


async def test_a_person_choosing_while_the_leader_judges_wins(monkeypatch) -> None:
    h = _Harness(_spec(), monkeypatch)

    async def capture(leader, prompt, **kw):
        write_selector_decision(h.rc.run, selector_id="S", branch_id="A", source="user")
        return "csflow-selector: S B"

    h.rc._headless_capture_leader = capture  # type: ignore[method-assign]
    h.set(**ENTRY_DONE)
    await h.rc.tick()
    await h.rc.tick()
    assert read_selector_decisions(h.rc.run) == {"S": "A"}
    assert "a1" in h.dispatched() and "b1" not in h.dispatched()
    [decided] = h.events(SELECTOR_DECIDED_EVENT)
    assert decided.payload["source"] == "user"


async def test_resume_knows_the_branch_and_never_reannounces_or_resets_left_out_tasks(monkeypatch) -> None:
    inputs = {SELECTOR_STATE_KEY: {"decided": {"S": {"branch": "B", "source": "ai"}}, "waiting": {}}}
    h = _Harness(_spec(), monkeypatch, inputs=inputs)
    assert h.rc._excluded_task_ids == {"a1"}
    assert h.rc._tasks["a1"].state == _TaskState.completed
    # Paused before the forced completion reached ClawTeam: a1 still pending there.
    h.set(up="completed", a1="pending", b1="in_progress", b2="blocked", down="blocked", ts="blocked")
    await h.rc.prepare_resume()
    assert h.rc._tasks["a1"].state == _TaskState.completed
    assert "ct-a1" not in {u["task_id"] for u in h.updates if u.get("status") == "pending"}
    assert h.rc._tasks["b1"].state == _TaskState.pending, "the interrupted chosen task re-runs"
    h.set(up="completed", a1="pending", b1="pending", b2="blocked", down="blocked", ts="blocked")
    await h.rc.tick()
    assert h.leader_prompts == [], "never re-judged"
    assert "b1" in h.dispatched() and "a1" not in h.dispatched()
    assert "ct-a1" in {u["task_id"] for u in h.updates if u.get("status") == "completed"}


async def test_left_out_tasks_that_cannot_reach_clawteam_stop_the_run_after_a_bound(monkeypatch) -> None:
    inputs = {SELECTOR_STATE_KEY: {"decided": {"S": {"branch": "A", "source": "user"}}, "waiting": {}}}
    h = _Harness(_spec(), monkeypatch, inputs=inputs, update_ok=False)
    # Branch A already done; only the left-out B tasks still need ClawTeam.
    h.set(up="completed", a1="completed", b1="pending", b2="blocked", down="blocked", ts="blocked")
    for _ in range(4):
        await h.rc.tick()
    with pytest.raises(SchedulerBlockedError):
        await h.rc.tick()


async def test_a_failure_reported_for_a_left_out_task_is_ignored(monkeypatch) -> None:
    inputs = {SELECTOR_STATE_KEY: {"decided": {"S": {"branch": "A", "source": "user"}}, "waiting": {}}}
    h = _Harness(_spec(), monkeypatch, inputs=inputs)
    h.inbox[:] = [{"from_agent": "b", "content": "FAILED: b1 could not run"}]
    h.set(up="completed", a1="in_progress", b1="pending", b2="blocked", down="blocked", ts="blocked")
    await h.rc.tick()
    assert not h.rc._pause_evt.is_set()


async def test_agents_of_left_out_branches_are_not_finalized_or_targeted(monkeypatch) -> None:
    inputs = {SELECTOR_STATE_KEY: {"decided": {"S": {"branch": "A", "source": "user"}}, "waiting": {}}}
    h = _Harness(_spec(), monkeypatch, inputs=inputs)
    seen: dict[str, Any] = {}

    async def fake_finalize(ipt, **kw):
        seen["agents"] = [a.id for a in ipt.agents]
        from app.scheduler.finalize import FinalizeOutcome

        return FinalizeOutcome(final_status=RunStatus.completed)

    h.rc._finalize_fn = fake_finalize
    await h.rc._invoke_finalize(h.rc._build_outcome())
    assert "b" not in seen["agents"] and "a" in seen["agents"]


# ── API ────────────────────────────────────────────────────────────────


@pytest.fixture
def client(tmp_path: Path):
    cfg = load_config().model_copy(update={"default_user": "alice"})
    save_config(cfg)
    with TestClient(create_app()) as c:
        yield c


def _paused_run(mode: str = "ai") -> FlowRun:
    storage = get_storage()
    flow = storage.flow_create(Flow(name="f", description="", owner_user="alice").with_spec(_spec(mode)))
    return storage.run_create(FlowRun(flow_id=flow.id, flow_version=1, team_name="csflow-sel",
                                      status=RunStatus.paused, inputs={}, user="alice"))


def test_choose_records_a_final_decision(client: TestClient) -> None:
    run = _paused_run()
    r = client.post(f"/api/runs/{run.id}/selectors/S/choose", json={"branchId": "B"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["selectors"] == [{"selectorId": "S", "branchId": "B", "source": "user", "reason": "",
                                  "waiting": "", "detail": "", "at": body["selectors"][0]["at"]}]
    assert SELECTOR_STATE_KEY not in body["inputs"]
    assert read_selector_decisions(get_storage().run_get(run.id)) == {"S": "B"}
    again = client.post(f"/api/runs/{run.id}/selectors/S/choose", json={"branchId": "A"})
    assert again.status_code == 409 and again.json()["error"] == "SELECTOR_ALREADY_DECIDED"
    assert client.post(f"/api/runs/{run.id}/selectors/S/choose", json={"branchId": "Z"}).status_code in (400, 409)
    assert client.post(f"/api/runs/{run.id}/selectors/NOPE/choose", json={"branchId": "A"}).status_code == 404


def test_choose_writes_into_the_live_controller_too(client: TestClient, monkeypatch) -> None:
    from app.scheduler import engine as engine_mod

    run = _paused_run("human")
    run.status = RunStatus.running
    get_storage().run_update(run)
    live = get_storage().run_get(run.id)

    class _Ctl:
        def __init__(self) -> None:
            self.run = live

    monkeypatch.setattr(engine_mod.get_scheduler(), "get_controller", lambda _rid: _Ctl())
    r = client.post(f"/api/runs/{run.id}/selectors/S/choose", json={"branchId": "A"})
    assert r.status_code == 200, r.text
    assert read_selector_decisions(live) == {"S": "A"}


def test_choose_refused_on_finished_runs(client: TestClient) -> None:
    run = _paused_run()
    run.status = RunStatus.completed
    get_storage().run_update(run)
    r = client.post(f"/api/runs/{run.id}/selectors/S/choose", json={"branchId": "A"})
    assert r.status_code == 409


def test_runs_never_start_with_a_broken_selector() -> None:
    from app.api.errors import ApiError

    d = _spec_dict()
    d["selectors"][0]["branches"][0]["outputTaskId"] = "b1"
    flow = Flow(name="f", description="", owner_user="alice")
    flow.spec = d
    with pytest.raises(ApiError) as exc:
        ensure_flow_runnable(flow)
    assert exc.value.code == "INVALID_SELECTOR"
    ok = Flow(name="f", description="", owner_user="alice").with_spec(_spec())
    ensure_flow_runnable(ok)


def test_pause_reason_selector_is_shown(client: TestClient) -> None:
    from app.scheduler.run_metadata import write_pause_state

    run = _paused_run()
    write_pause_state(run, reason="selector", detail="pick one")
    get_storage().run_update(run)
    assert read_pause_state(get_storage().run_get(run.id))["reason"] == "selector"
    body = client.get(f"/api/runs/{run.id}").json()
    assert body["pause"]["reason"] == "selector"


# ── import ─────────────────────────────────────────────────────────────


def test_sanitized_import_keeps_selectors_and_follows_renumbered_task_ids() -> None:
    d = _spec_dict()
    d["tasks"][1]["id"] = "bad id!"
    d["tasks"][4]["dependsOn"] = ["bad id!", "b2"]
    d["selectors"][0]["branches"][0]["taskIds"] = ["bad id!"]
    d["selectors"][0]["branches"][0]["outputTaskId"] = "bad id!"
    out = sanitize_spec(d)
    new_id = out["tasks"][1]["id"]
    assert new_id != "bad id!"
    branch = out["selectors"][0]["branches"][0]
    assert branch["task_ids"] == [new_id] and branch["output_task_id"] == new_id
    wire = lenient_spec({**d, "agents": "broken"})
    assert wire["selectors"][0]["branches"][0]["outputTaskId"]


def test_overwrite_import_keeps_selectors_the_import_cannot_express() -> None:
    old = _spec().model_dump(mode="json")
    new = {k: v for k, v in old.items() if k != "selectors"}
    merged = merge_for_overwrite(old, new)
    assert merged["selectors"] and merged["selectors"][0]["id"] == "S"
    replaced = merge_for_overwrite(old, {**new, "selectors": []})
    assert replaced["selectors"][0]["id"] == "S"
