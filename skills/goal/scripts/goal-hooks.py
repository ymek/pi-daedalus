#!/usr/bin/env python3
"""Cursor /goal hooks.

Modes:
  capture  — afterAgentResponse: detect completion promise / terminal status
  stop     — stop: continue the loop while the goal is active

State file: <project>/.cursor/goal/state.md
The hook is a no-op when no matching active goal exists.

The stop hook emits followup_message until the contract is 100% done,
impossible, blocked, paused, cleared, or the iteration budget is hit.
loop_limit in hooks.json must be JSON null so Cursor does not cap at 5.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROMISE = "GOAL_ACHIEVED"
PROMISE_RE = re.compile(
    r"<goal-promise>\s*" + re.escape(PROMISE) + r"\s*</goal-promise>",
    re.IGNORECASE,
)
FIELD_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$")
CONDITION_RE = re.compile(
    r"^## Condition\s*\n(.*?)(?=^## |\Z)",
    re.MULTILINE | re.DOTALL,
)
VALID_STATUS = {
    "active",
    "paused",
    "achieved",
    "impossible",
    "blocked",
    "budget",
    "cleared",
}
TERMINAL = {"achieved", "impossible", "blocked", "budget", "cleared", "paused"}
LAST_RESPONSE_NAME = "last-response.txt"


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def read_stdin() -> dict[str, Any]:
    raw = sys.stdin.read()
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return data if isinstance(data, dict) else {}


def emit(payload: dict[str, Any] | None = None) -> None:
    sys.stdout.write(json.dumps(payload or {}, ensure_ascii=False) + "\n")


def conversation_id_of(payload: dict[str, Any]) -> str:
    for key in ("conversation_id", "conversationId", "composer_id", "session_id"):
        value = payload.get(key)
        if value:
            return str(value)
    return ""


def project_dirs(payload: dict[str, Any]) -> list[Path]:
    found: list[Path] = []
    env = os.environ.get("CURSOR_PROJECT_DIR") or os.environ.get("CURSOR_PROJECT_ROOT")
    if env:
        found.append(Path(env))
    for root in payload.get("workspace_roots") or []:
        if root:
            found.append(Path(str(root)))
    found.append(Path.cwd())
    unique: list[Path] = []
    seen: set[str] = set()
    for path in found:
        try:
            resolved = path.resolve()
        except OSError:
            continue
        key = str(resolved)
        if key in seen or not resolved.is_dir():
            continue
        seen.add(key)
        unique.append(resolved)
    return unique


def state_path_for(project: Path) -> Path:
    return project / ".cursor" / "goal" / "state.md"


def last_response_path(state_file: Path) -> Path:
    return state_file.parent / LAST_RESPONSE_NAME


def find_state(payload: dict[str, Any]) -> Path | None:
    for project in project_dirs(payload):
        path = state_path_for(project)
        if path.is_file():
            return path
    return None


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    if not text.startswith("---"):
        return {}, text
    parts = text.split("---", 2)
    if len(parts) < 3:
        return {}, text
    meta: dict[str, str] = {}
    for line in parts[1].splitlines():
        match = FIELD_RE.match(line.strip())
        if not match:
            continue
        key, value = match.group(1), match.group(2).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        meta[key] = value
    return meta, parts[2]


def yaml_scalar(value: str) -> str:
    if value == "" or any(ch in value for ch in "\n:#\"'") or value != value.strip():
        return json.dumps(value, ensure_ascii=False)
    return value


def dump_state(meta: dict[str, str], body: str) -> str:
    preferred = [
        "status",
        "iteration",
        "max_iterations",
        "stall_count",
        "conversation_id",
        "started_at",
        "updated_at",
        "last_verdict",
        "last_reason",
    ]
    lines = ["---"]
    seen: set[str] = set()
    for key in preferred:
        if key in meta:
            lines.append(f"{key}: {yaml_scalar(meta[key])}")
            seen.add(key)
    for key, value in meta.items():
        if key not in seen:
            lines.append(f"{key}: {yaml_scalar(value)}")
    lines.append("---")
    body = body if body.startswith("\n") else "\n" + body
    if not body.endswith("\n"):
        body += "\n"
    return "\n".join(lines) + body


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def int_field(meta: dict[str, str], key: str, default: int) -> int:
    raw = meta.get(key, "")
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def extract_condition(body: str, fallback: str = "") -> str:
    match = CONDITION_RE.search(body)
    if not match:
        return fallback.strip()
    return match.group(1).strip() or fallback.strip()


def bind_conversation(path: Path, meta: dict[str, str], body: str, conversation_id: str) -> dict[str, str]:
    current = (meta.get("conversation_id") or "").strip()
    if current:
        return meta
    if not conversation_id:
        return meta
    meta = dict(meta)
    meta["conversation_id"] = conversation_id
    meta["updated_at"] = utc_now()
    write_text(path, dump_state(meta, body))
    return meta


def conversation_matches(meta: dict[str, str], conversation_id: str) -> bool:
    bound = (meta.get("conversation_id") or "").strip()
    if not bound:
        return True
    if not conversation_id:
        return True
    return bound == conversation_id


def mark_done(state_file: Path, reason: str) -> None:
    done = state_file.parent / "done"
    done.write_text(reason + "\n", encoding="utf-8")


def write_last_response(state_file: Path, text: str) -> None:
    write_text(last_response_path(state_file), text)


def read_last_response(state_file: Path) -> str:
    path = last_response_path(state_file)
    if not path.is_file():
        return ""
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def payload_response_text(payload: dict[str, Any]) -> str:
    for key in ("text", "response", "assistant_text", "message"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value
        if isinstance(value, dict):
            inner = value.get("text") or value.get("content") or ""
            if isinstance(inner, str) and inner.strip():
                return inner
    return ""


def last_assistant_from_transcript(payload: dict[str, Any]) -> str:
    raw_path = payload.get("transcript_path")
    if not raw_path:
        return ""
    path = Path(str(raw_path))
    if not path.is_file():
        return ""
    try:
        # Last assistant message only — never scan the whole file (old goals).
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    for line in reversed(lines[-200:]):
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            if PROMISE_RE.search(line):
                return line
            continue
        if not isinstance(event, dict):
            continue
        role = str(event.get("role") or event.get("type") or "").lower()
        if role not in {"assistant", "ai", "model", "output"}:
            continue
        chunks: list[str] = []
        for key in ("text", "content", "message"):
            value = event.get(key)
            if isinstance(value, str):
                chunks.append(value)
            elif isinstance(value, list):
                for item in value:
                    if isinstance(item, str):
                        chunks.append(item)
                    elif isinstance(item, dict):
                        chunks.append(str(item.get("text") or item.get("content") or ""))
            elif isinstance(value, dict):
                chunks.append(str(value.get("text") or value.get("content") or ""))
        text = "\n".join(chunk for chunk in chunks if chunk)
        if text.strip():
            return text
    return ""


def response_has_promise(text: str) -> bool:
    return bool(text) and PROMISE_RE.search(text) is not None


def mark_achieved(path: Path, meta: dict[str, str], body: str, reason: str) -> dict[str, str]:
    meta = dict(meta)
    meta["status"] = "achieved"
    meta["last_verdict"] = "achieved"
    meta["last_reason"] = reason
    meta["updated_at"] = utc_now()
    write_text(path, dump_state(meta, body))
    mark_done(path, "achieved")
    return meta


def detect_promise(payload: dict[str, Any], state_file: Path) -> bool:
    if response_has_promise(payload_response_text(payload)):
        return True
    if response_has_promise(read_last_response(state_file)):
        return True
    if response_has_promise(last_assistant_from_transcript(payload)):
        return True
    return False


def handle_capture(payload: dict[str, Any]) -> None:
    path = find_state(payload)
    if path is None:
        return
    text = path.read_text(encoding="utf-8")
    meta, body = parse_frontmatter(text)
    status = (meta.get("status") or "").strip()
    if status not in VALID_STATUS:
        return
    conversation_id = conversation_id_of(payload)
    meta = bind_conversation(path, meta, body, conversation_id)
    if not conversation_matches(meta, conversation_id):
        return
    response = payload_response_text(payload)
    if response:
        write_last_response(path, response)
    if status in TERMINAL:
        return
    if response_has_promise(response):
        mark_achieved(path, meta, body, "completion promise verified from agent response")


def handle_stop(payload: dict[str, Any]) -> None:
    status = str(payload.get("status") or "completed")
    if status == "aborted":
        emit({})
        return

    path = find_state(payload)
    if path is None:
        emit({})
        return

    text = path.read_text(encoding="utf-8")
    meta, body = parse_frontmatter(text)
    goal_status = (meta.get("status") or "").strip()
    if goal_status not in VALID_STATUS:
        emit({})
        return

    conversation_id = conversation_id_of(payload)
    meta = bind_conversation(path, meta, body, conversation_id)
    if not conversation_matches(meta, conversation_id):
        emit({})
        return

    if detect_promise(payload, path) and goal_status == "active":
        meta = mark_achieved(path, meta, body, "completion promise verified at stop")
        goal_status = "achieved"

    if goal_status in TERMINAL:
        emit({})
        return

    iteration = int_field(meta, "iteration", 1)
    max_iterations = int_field(meta, "max_iterations", 25)
    try:
        loop_count = int(payload.get("loop_count", 0) or 0)
    except (TypeError, ValueError):
        loop_count = 0
    # Prefer the skill budget. Cursor loop_count is informational when loop_limit is null.
    if max_iterations > 0 and (iteration >= max_iterations or loop_count >= max_iterations):
        meta["status"] = "budget"
        meta["last_verdict"] = "budget"
        meta["last_reason"] = f"max_iterations ({max_iterations}) reached"
        meta["updated_at"] = utc_now()
        write_text(path, dump_state(meta, body))
        mark_done(path, "budget")
        emit({})
        return

    next_iteration = iteration + 1
    meta["iteration"] = str(next_iteration)
    meta["updated_at"] = utc_now()
    if not meta.get("last_verdict"):
        meta["last_verdict"] = "not_yet"
    write_text(path, dump_state(meta, body))

    condition = extract_condition(body, fallback="Continue the active /goal until the condition is 100% met.")
    reason = (meta.get("last_reason") or "condition not yet 100% met").strip()
    if len(reason) > 240:
        reason = reason[:237] + "..."
    cap = str(max_iterations if max_iterations > 0 else "∞")
    followup = (
        f"[ /goal iteration {next_iteration}/{cap} | not yet: {reason} ]\n\n"
        f"{condition}\n\n"
        "Continue the active /goal until the condition is 100% met. "
        "Reload `.cursor/goal/state.md`. "
        "Re-verify, then plan → act → verify → review → evaluate. "
        "Launch the code-reviewer subagent against the Original request and the diff of touched files before achieved. "
        "Do not yield while status is active. "
        "Partial progress is not_yet. "
        "Emit <goal-promise>GOAL_ACHIEVED</goal-promise> only after the stated check proves the full condition."
    )
    emit({"followup_message": followup})


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode not in {"capture", "stop"}:
        sys.stderr.write("usage: goal-hooks.py capture|stop\n")
        return 2
    payload = read_stdin()
    try:
        if mode == "capture":
            handle_capture(payload)
        else:
            handle_stop(payload)
    except Exception as exc:  # noqa: BLE001 — hooks must fail open
        sys.stderr.write(f"goal hook failed: {exc}\n")
        if mode == "stop":
            emit({})
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
