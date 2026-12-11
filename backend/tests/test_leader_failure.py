"""Leader-judged run failure: the summary reply ``FAILED — …`` ends the run ``failed``."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.models import RunStatus
from app.scheduler.run_metadata import (
    LEADER_FAILURE_KEY,
    cleanup_terminal_status,
    read_leader_failure,
    settle_success_status,
    write_leader_failure,
)
from app.services.run_report import leader_failure_reason, leader_report_from_history


@pytest.mark.parametrize(("report", "reason"), [
    ("FAILED — fewer than 3 sources\n## Summary\n...", "fewer than 3 sources"),
    ("FAILED: tests red", "tests red"),
    ("FAILED - api down", "api down"),
    ("FAILED\n\nno deliverable could be produced", "no deliverable could be produced"),
    ("FAILED", "leader judged the run failed"),
    ("Failed tests were fixed; all green now.", None),
    ("All done. FAILED — nothing", None),
    ("", None),
    (None, None),
])
def test_leader_failure_reason(report: str | None, reason: str | None) -> None:
    assert leader_failure_reason(report) == reason


def test_leader_report_from_history_prefers_marked_reply() -> None:
    history = [
        {"from_agent": "alice", "summary": "task t1 done: ok"},
        {"from_agent": "leader", "summary": "leader final reply: FAILED — why"},
        {"from_agent": "alice", "summary": "late chatter"},
    ]
    assert leader_report_from_history(history) == "FAILED — why"


def _run(status: RunStatus, inputs: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(status=status, inputs=dict(inputs or {}))


def test_settle_turns_a_normal_finish_into_failed_and_keeps_base_status() -> None:
    run = _run(RunStatus.running, {"x": "y"})
    write_leader_failure(run, reason="fewer than 3 sources", at="2026-12-11T00:00:00Z")

    assert settle_success_status(run, RunStatus.completed_with_conflicts) == RunStatus.failed
    verdict = read_leader_failure(run)
    assert verdict == {
        "reason": "fewer than 3 sources",
        "at": "2026-12-11T00:00:00Z",
        "base_status": "completed_with_conflicts",
    }
    run.status = RunStatus.failed
    assert cleanup_terminal_status(run) == RunStatus.completed_with_conflicts
    assert run.inputs["x"] == "y"


def test_settle_leaves_runs_without_a_verdict_alone() -> None:
    run = _run(RunStatus.running)
    assert settle_success_status(run, RunStatus.completed) == RunStatus.completed
    assert LEADER_FAILURE_KEY not in run.inputs
    # Only normal finishes are settled; an abort stays an abort.
    write_leader_failure(run, reason="r")
    assert settle_success_status(run, RunStatus.aborted) == RunStatus.aborted


def test_cleanup_status_of_a_genuine_failure_is_failed() -> None:
    assert cleanup_terminal_status(_run(RunStatus.failed)) == RunStatus.failed
    assert cleanup_terminal_status(_run(RunStatus.completed)) == RunStatus.completed
