# Portable Pi setup

This directory is an allowlisted, declarative bootstrap for Pi Developer Packages. It contains pinned public package sources and safe Pi settings only. It deliberately excludes credentials, provider login state, sessions, caches, logs, installed dependencies, databases, and machine paths. The manifest pins the immutable published personal `v4.4.0` package source; branch publication does not silently replace that install boundary.

## Use

From a clone of this repository, a machine with compatible Pi already installed can apply the complete stack without duplicating or updating Pi core:

```sh
PI_CODING_AGENT_DIR="$HOME/.pi/agent" ./portable/install.sh
```

On Windows PowerShell:

```powershell
$env:PI_CODING_AGENT_DIR = "$HOME\.pi\agent"
.\portable\install.ps1
```

To inspect or apply the package/bootstrap layer separately:

```sh
PI_CODING_AGENT_DIR="$HOME/.pi/agent" node scripts/bootstrap-pi.mjs --dry-run
PI_CODING_AGENT_DIR="$HOME/.pi/agent" node scripts/bootstrap-pi.mjs --apply
node scripts/doctor-portable.mjs
```

`--apply` preserves unrelated settings, replaces superseded top-level dependency entries with the profile manifest's protected umbrella source, and performs one scoped `pi update --extension <source>`. Pi's normal Git-package lifecycle installs that profile's exact dependency graph automatically; no user npm command is needed. The installer validates Pi `>=0.84.2 <0.85.0` but never installs or upgrades it. It reproduces the active dark/Terra/medium defaults and leaves both `/model-auto` and plan auto-approval in safe manual/off states until explicitly enabled. `keybindings.template.json` maps Enter and Ctrl+Shift+Enter to submit while Shift+Enter and Ctrl+J remain multiline newline bindings. The package-owned startup reconciler invokes bootstrap with `--skip-install --preserve-packages`, so profile refreshes never replace, duplicate, or install package authorities. Authentication remains a separate operator action and is never copied. The initial model-facing tool surface contains only Conductor; it dynamically selects registered goal, skill, inspection/mutation, native-agent, and optional web/memory tools after routing a task. Compatibility and recovery slash commands remain available to operators, while Agent Skills stay out of the `/` menu (`enableSkillCommands: false`) and load on demand. `scripts/install-git-hooks.mjs` installs only repository-local hooks; it never changes global Git configuration.

Work-safe task/board payloads follow `policies/work-safe-payload.json`: unknown fields are denied, summaries and path/acceptance arrays are bounded, recognized secrets are redacted, and credentials/full history/raw provider errors/cross-lane payloads are excluded. This is a local privacy and prompt-injection boundary; it does not hide activity from endpoint or security monitoring.

## Verification

Use a disposable `PI_CODING_AGENT_DIR` for a smoke test, then start Pi and inspect command/resource discovery. The release owner must separately verify singleton commands, agent discovery, and package tests before changing a live global installation.
