#!/usr/bin/env python3
"""Tests for /goal hooks and installer (global skill package)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "scripts" / "goal-hooks.py"
INSTALL_SH = ROOT / "scripts" / "install.sh"


def run_hook(mode: str, payload: dict, cwd: Path) -> tuple[int, str, str]:
    proc = subprocess.run(
        [sys.executable, str(HOOK), mode],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        cwd=str(cwd),
    )
    return proc.returncode, proc.stdout, proc.stderr


def write_state(project: Path, **meta: object) -> Path:
    goal_dir = project / ".cursor" / "goal"
    goal_dir.mkdir(parents=True, exist_ok=True)
    status = meta.get("status", "active")
    iteration = meta.get("iteration", 1)
    max_iterations = meta.get("max_iterations", 25)
    conversation_id = meta.get("conversation_id", "")
    last_verdict = meta.get("last_verdict", "not_yet")
    last_reason = meta.get("last_reason", "starting")
    condition = meta.get("condition", "auth tests exit 0")
    text = f"""---
status: {status}
iteration: {iteration}
max_iterations: {max_iterations}
stall_count: 0
conversation_id: "{conversation_id}"
started_at: 2026-08-17T00:00:00Z
updated_at: 2026-08-17T00:00:00Z
last_verdict: {last_verdict}
last_reason: {last_reason}
---

# Goal

## Original request

{condition}

## Condition

{condition}

## Verification

npm test -- test/auth

## Constraints

do not modify other test files

## Boundaries

test/auth

## Iteration policy

record evidence; plan → act → verify → review → evaluate

## Blocked stop

name the unlock

## Progress

- iteration 1: starting
"""
    path = goal_dir / "state.md"
    path.write_text(text, encoding="utf-8")
    return path


class GoalHookTests(unittest.TestCase):
    def test_stop_emits_followup_while_active(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "completed",
                    "loop_count": 0,
                    "conversation_id": "conv-1",
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            data = json.loads(stdout)
            self.assertIn("followup_message", data)
            self.assertIn("100%", data["followup_message"])
            self.assertIn("review", data["followup_message"].lower())
            self.assertIn("re-verify", data["followup_message"].lower())
            self.assertIn("auth tests exit 0", data["followup_message"])
            state = (project / ".cursor" / "goal" / "state.md").read_text(encoding="utf-8")
            self.assertIn("iteration: 2", state)
            self.assertIn("conversation_id: conv-1", state)

    def test_stop_does_not_continue_after_promise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project)
            code, stdout, _ = run_hook(
                "capture",
                {
                    "text": "done\n<goal-promise>GOAL_ACHIEVED</goal-promise>\n",
                    "conversation_id": "conv-1",
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "completed",
                    "loop_count": 1,
                    "conversation_id": "conv-1",
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})
            state = (project / ".cursor" / "goal" / "state.md").read_text(encoding="utf-8")
            self.assertIn("status: achieved", state)

    def test_stop_detects_promise_without_prior_capture(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "completed",
                    "loop_count": 2,
                    "conversation_id": "conv-1",
                    "workspace_roots": [str(project)],
                    "text": "<goal-promise>GOAL_ACHIEVED</goal-promise>",
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})
            state = (project / ".cursor" / "goal" / "state.md").read_text(encoding="utf-8")
            self.assertIn("status: achieved", state)

    def test_aborted_does_not_continue(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "aborted",
                    "loop_count": 0,
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})

    def test_error_still_continues_active_goal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "error",
                    "loop_count": 0,
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertIn("followup_message", json.loads(stdout))

    def test_budget_stops_at_max_iterations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project, iteration=25, max_iterations=25)
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "completed",
                    "loop_count": 24,
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})
            state = (project / ".cursor" / "goal" / "state.md").read_text(encoding="utf-8")
            self.assertIn("status: budget", state)

    def test_foreign_conversation_is_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            write_state(project, conversation_id="conv-a")
            code, stdout, stderr = run_hook(
                "stop",
                {
                    "status": "completed",
                    "loop_count": 0,
                    "conversation_id": "conv-b",
                    "workspace_roots": [str(project)],
                },
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})

    def test_no_state_is_noop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            code, stdout, stderr = run_hook(
                "stop",
                {"status": "completed", "loop_count": 0, "workspace_roots": [str(project)]},
                project,
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(json.loads(stdout), {})


class InstallTests(unittest.TestCase):
    def test_install_sh_user_installs_global_skill_and_hooks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = os.environ.copy()
            env["HOME"] = str(home)
            proc = subprocess.run(
                ["bash", str(INSTALL_SH), "--user"],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            skill = home / ".cursor" / "skills" / "goal" / "SKILL.md"
            self.assertTrue(skill.is_file())
            text = skill.read_text(encoding="utf-8")
            self.assertIn("100%", text)
            self.assertIn("environments:", text)
            self.assertIn("- local", text)
            self.assertIn("code-reviewer", text)
            self.assertFalse((home / ".cursor" / "skills-cursor" / "goal").exists())
            hooks = json.loads((home / ".cursor" / "hooks.json").read_text(encoding="utf-8"))
            stop = hooks["hooks"]["stop"][0]
            self.assertIsNone(stop["loop_limit"])
            self.assertIn("goal-hooks.py", stop["command"])
            self.assertTrue((home / ".cursor" / "hooks" / "goal-hooks.py").is_file())
            self.assertTrue((home / ".cursor" / "commands" / "goal.md").is_file())
            self.assertTrue((home / ".grok" / "skills" / "goal").exists())
            self.assertTrue((home / ".agents" / "skills" / "goal").exists())
            self.assertTrue((home / ".claude" / "skills" / "goal").exists())
            self.assertTrue((home / ".codex" / "skills" / "goal").exists())
            self.assertTrue((home / ".agents" / "commands" / "goal.md").is_file())

    def test_install_sh_project_and_user(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "repo"
            project.mkdir()
            env = os.environ.copy()
            env["HOME"] = str(home)
            proc = subprocess.run(
                [
                    "bash",
                    str(INSTALL_SH),
                    "--user",
                    "--project",
                    "--project-dir",
                    str(project),
                ],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            self.assertTrue((home / ".cursor" / "skills" / "goal" / "SKILL.md").is_file())
            self.assertTrue((project / ".cursor" / "skills" / "goal" / "SKILL.md").is_file())
            project_hooks = json.loads((project / ".cursor" / "hooks.json").read_text(encoding="utf-8"))
            self.assertIsNone(project_hooks["hooks"]["stop"][0]["loop_limit"])
            self.assertIn(".cursor/hooks/goal-hooks.py", project_hooks["hooks"]["stop"][0]["command"])
            self.assertFalse((home / ".cursor" / "skills-cursor" / "goal").exists())

    def test_skill_frontmatter_matches_docs(self) -> None:
        text = (ROOT / "SKILL.md").read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\n"))
        self.assertIn("name: goal", text)
        self.assertIn("description:", text)
        desc = text.split("description:", 1)[1].split("user-invocable:", 1)[0]
        self.assertLessEqual(len(desc.strip()), 1024)
        self.assertNotIn("environments: [cloud]", text)
        self.assertIn("- local", text)
        self.assertIn("- cloud", text)
        self.assertIn("user-invocable: true", text)
        self.assertIn("when-to-use:", text)
        self.assertIn("argument-hint:", text)
        self.assertIn("code-reviewer", text)
        self.assertIn("plan → act → verify → review → evaluate", text)
        body = text.split("---", 2)[2]
        self.assertLess(len(body.splitlines()), 500)
        self.assertNotIn("skills-cursor", text)

    def test_state_template_has_original_request(self) -> None:
        text = (ROOT / "references" / "state-template.md").read_text(encoding="utf-8")
        self.assertIn("## Original request", text)
        self.assertIn("source of truth", text.lower())

    def test_evaluations_include_out_of_scope_review(self) -> None:
        text = (ROOT / "references" / "evaluations.md").read_text(encoding="utf-8")
        self.assertIn("## 4. Review catches an out-of-scope edit", text)
        self.assertIn("code-reviewer", text)


if __name__ == "__main__":
    unittest.main()
