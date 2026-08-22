# Portable Cursor `/goal` skill

This bundle was copied from the canonical global installation at:

`~/.cursor/skills/goal`

It contains the complete skill, slash-command definition, hook source,
hook configuration template, installer, references, and tests. Generated
Python cache files are intentionally omitted because they are machine- and
Python-version-specific.

## Requirements

- Cursor
- Bash
- Python 3.10 or newer available as `python3`

Git is optional. The installer only uses it to discover the current project
root when `--project` is requested without `--project-dir`.

## Install globally on another machine

From the extracted `goal-skill-portable` directory, run:

```bash
bash goal/scripts/install.sh --user
```

The installer is idempotent. It installs:

- `~/.cursor/skills/goal`
- `~/.cursor/commands/goal.md`
- `~/.cursor/hooks/goal-hooks.py`
- goal entries merged into `~/.cursor/hooks.json`
- `~/.agents/commands/goal.md`
- compatibility links or copies under `~/.agents/skills/goal`,
  `~/.claude/skills/goal`, `~/.codex/skills/goal`, and
  `~/.grok/skills/goal`

The merged global hook entries are:

```json
{
  "afterAgentResponse": {
    "command": "python3 ./hooks/goal-hooks.py capture",
    "timeout": 15
  },
  "stop": {
    "command": "python3 ./hooks/goal-hooks.py stop",
    "loop_limit": null,
    "timeout": 15
  }
}
```

The installer preserves unrelated existing hooks.

It also removes a conflicting `~/.cursor/skills-cursor/goal` copy if present.
That location is reserved for Cursor-managed skills and is not part of this
portable bundle.

## Optional project installation

Use this only when a project must carry its own copy, such as for a cloud
agent that cannot access the user's home directory:

```bash
bash goal/scripts/install.sh --project --project-dir /path/to/project
```

## Validate before or after porting

```bash
bash -n goal/scripts/install.sh
python3 -m py_compile goal/scripts/goal-hooks.py
python3 -m unittest discover -s goal/tests -v
```

Restart Cursor, open a new Agent chat, and type `/goal`.
