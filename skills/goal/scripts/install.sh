#!/usr/bin/env bash
# Install the Cursor /goal skill (user and/or project).
#
#   bash scripts/install.sh --user
#   bash scripts/install.sh --user --project   # optional Cloud Agents copy
#
# --user installs ~/.cursor/{skills,commands,hooks} plus compatibility
# links for Grok, Claude, Codex, and Agents.md. --project installs
# <repo>/.cursor/{skills,commands,hooks} (Cloud Agents cannot see ~/.cursor).
# Prefer --user only unless a workspace must ship a local copy.
# Idempotent. Never deletes unrelated hooks.
# python3 is required.
#
# Do not install into ~/.cursor/skills-cursor — that directory is
# reserved for Cursor's built-in skills.
set -euo pipefail

usage() {
  cat <<'EOF'
Install the Cursor /goal skill.

Usage:
  bash scripts/install.sh [--user] [--project] [--skill-only] [--project-dir DIR]

  --user          Install into $HOME/.cursor (default if no target is given)
  --project       Optional workspace .cursor copy (Cloud Agents only)
  --skill-only    Copy skill packages only; skip commands and hooks.json merge
  --project-dir   Workspace root for --project (default: git toplevel or cwd)

python3 is required.
EOF
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

USER_INSTALL=0
PROJECT_INSTALL=0
SKILL_ONLY=0
PROJECT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) USER_INSTALL=1; shift ;;
    --project) PROJECT_INSTALL=1; shift ;;
    --skill-only) SKILL_ONLY=1; shift ;;
    --project-dir)
      PROJECT_DIR="${2:-}"
      if [[ -z "$PROJECT_DIR" ]]; then
        echo "error: --project-dir requires a directory" >&2
        exit 2
      fi
      shift 2
      ;;
    --project-dir=*)
      PROJECT_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$USER_INSTALL" -eq 0 && "$PROJECT_INSTALL" -eq 0 ]]; then
  USER_INSTALL=1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required" >&2
  exit 1
fi

if [[ ! -f "$SKILL_ROOT/SKILL.md" ]]; then
  echo "error: skill package missing SKILL.md at $SKILL_ROOT" >&2
  exit 1
fi
if [[ ! -f "$SKILL_ROOT/scripts/goal-hooks.py" ]]; then
  echo "error: skill package missing scripts/goal-hooks.py" >&2
  exit 1
fi
if [[ ! -f "$SKILL_ROOT/commands/goal.md" ]]; then
  echo "error: skill package missing commands/goal.md" >&2
  exit 1
fi

same_path() {
  local a="$1" b="$2"
  local ra rb
  ra="$(cd "$a" 2>/dev/null && pwd -P)" || return 1
  rb="$(cd "$b" 2>/dev/null && pwd -P)" || return 1
  [[ "$ra" == "$rb" ]]
}

copy_dir() {
  local src="$1" dest="$2"
  if [[ -d "$dest" ]] && same_path "$src" "$dest"; then
    echo "skip copy (source is dest): $dest"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  if [[ -e "$dest" || -L "$dest" ]]; then
    rm -rf "$dest"
  fi
  cp -R "$src" "$dest"
}

copy_file() {
  local src="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  cp "$src" "$dest"
}

chmod_skill() {
  local dest="$1"
  chmod +x "$dest/scripts/install.sh" "$dest/scripts/goal-hooks.py" 2>/dev/null || true
}

link_or_copy() {
  local src="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  if [[ -e "$dest" || -L "$dest" ]]; then
    rm -rf "$dest"
  fi
  if ln -sfn "$src" "$dest" 2>/dev/null; then
    return 0
  fi
  cp -R "$src" "$dest"
}

remove_reserved_skills_cursor_copy() {
  local dest="$1"
  if [[ ! -e "$dest" && ! -L "$dest" ]]; then
    return 0
  fi
  if [[ -f "$dest/scripts/goal-hooks.py" || -L "$dest" ]]; then
    echo "removing reserved-path copy: $dest"
    rm -rf "$dest"
  fi
}

merge_hooks() {
  local hooks_file="$1"
  local capture_cmd="$2"
  local stop_cmd="$3"
  python3 - "$hooks_file" "$capture_cmd" "$stop_cmd" <<'PY'
import json
import shutil
import sys
from pathlib import Path

path = Path(sys.argv[1])
capture_cmd = sys.argv[2]
stop_cmd = sys.argv[3]


def as_list(value):
    if value is None:
        return []
    if isinstance(value, list):
        return value
    return [value]


def is_goal_entry(entry) -> bool:
    if not isinstance(entry, dict):
        return False
    return "goal-hooks.py" in str(entry.get("command", ""))


def upsert(entries, command, extra=None):
    extra = extra or {}
    new_entry = {"command": command}
    new_entry.update(extra)
    result = []
    replaced = False
    for entry in entries:
        if is_goal_entry(entry):
            if not replaced:
                result.append(new_entry)
                replaced = True
            continue
        result.append(entry)
    if not replaced:
        result.append(new_entry)
    return result


if path.is_file():
    raw = path.read_text(encoding="utf-8")
    try:
        data = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        bak = path.with_suffix(path.suffix + ".bak")
        shutil.copy2(path, bak)
        print(f"warning: invalid JSON in {path}; backed up to {bak}", file=sys.stderr)
        data = {}
    if not isinstance(data, dict):
        data = {}
else:
    data = {}

data.setdefault("version", 1)
hooks = data.get("hooks")
if not isinstance(hooks, dict):
    hooks = {}
    data["hooks"] = hooks

hooks["afterAgentResponse"] = upsert(
    as_list(hooks.get("afterAgentResponse")), capture_cmd, {"timeout": 15}
)
hooks["stop"] = upsert(
    as_list(hooks.get("stop")), stop_cmd, {"loop_limit": None, "timeout": 15}
)

path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
PY
}

resolve_project_dir() {
  if [[ -n "$PROJECT_DIR" ]]; then
    cd "$PROJECT_DIR" && pwd
    return
  fi
  local git_root
  if git_root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
    echo "$git_root"
    return
  fi
  pwd
}

install_user() {
  local home="${HOME:?HOME is required}"
  local cursor="$home/.cursor"
  local skills="$cursor/skills/goal"

  echo "Installing /goal skill for user: $cursor"
  copy_dir "$SKILL_ROOT" "$skills"
  chmod_skill "$skills"
  remove_reserved_skills_cursor_copy "$cursor/skills-cursor/goal"

  if [[ "$SKILL_ONLY" -eq 0 ]]; then
    copy_file "$SKILL_ROOT/commands/goal.md" "$cursor/commands/goal.md"
    copy_file "$SKILL_ROOT/scripts/goal-hooks.py" "$cursor/hooks/goal-hooks.py"
    chmod +x "$cursor/hooks/goal-hooks.py"
    merge_hooks "$cursor/hooks.json" \
      "python3 ./hooks/goal-hooks.py capture" \
      "python3 ./hooks/goal-hooks.py stop"
    copy_file "$SKILL_ROOT/commands/goal.md" "$home/.agents/commands/goal.md"
  fi

  link_or_copy "$skills" "$home/.agents/skills/goal"
  link_or_copy "$skills" "$home/.claude/skills/goal"
  link_or_copy "$skills" "$home/.codex/skills/goal"
  link_or_copy "$skills" "$home/.grok/skills/goal"
}

install_project() {
  local root
  root="$(resolve_project_dir)"
  local cursor="$root/.cursor"
  local skills="$cursor/skills/goal"

  echo "Installing /goal skill for project: $root"
  copy_dir "$SKILL_ROOT" "$skills"
  chmod_skill "$skills"

  if [[ "$SKILL_ONLY" -eq 0 ]]; then
    copy_file "$SKILL_ROOT/commands/goal.md" "$cursor/commands/goal.md"
    copy_file "$SKILL_ROOT/scripts/goal-hooks.py" "$cursor/hooks/goal-hooks.py"
    chmod +x "$cursor/hooks/goal-hooks.py"
    merge_hooks "$cursor/hooks.json" \
      "python3 .cursor/hooks/goal-hooks.py capture" \
      "python3 .cursor/hooks/goal-hooks.py stop"
  fi
}

if [[ "$USER_INSTALL" -eq 1 ]]; then
  install_user
fi
if [[ "$PROJECT_INSTALL" -eq 1 ]]; then
  install_project
fi

echo
echo "/goal installed."
echo "Restart Cursor, open a new Agent chat, and type /goal."
if [[ "$PROJECT_INSTALL" -eq 1 ]]; then
  echo "Project hooks: python3 .cursor/hooks/goal-hooks.py capture|stop (loop_limit: null)"
fi
if [[ "$USER_INSTALL" -eq 1 && "$SKILL_ONLY" -eq 0 ]]; then
  echo "User hooks: python3 ./hooks/goal-hooks.py capture|stop (loop_limit: null)"
  echo "Global skill: ~/.cursor/skills/goal (linked to ~/.agents, ~/.claude, ~/.codex, ~/.grok)"
fi
