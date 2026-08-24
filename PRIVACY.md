# Privacy, credentials, and network behavior

## What this package does not contain or copy

This repository and its package payload exclude provider credentials, Pi `auth.json`, Git credential-helper data, SSH keys/configuration, environment files, sessions, caches, databases, logs, installed `node_modules`, browser profiles, and absolute machine paths.

Package code never reads or writes Pi login credentials. Authentication is an explicit per-machine Pi `/login` action. Pi core—not this package—stores the resulting local provider credential in the target user's Pi agent directory.

Git authentication is also machine-local. Installing this package does not copy the source author's Git configuration, credential helper, SSH state, access tokens, or model accounts.

## Normal local traces

A Pi Git-package install is intentionally observable and leaves normal operational records:

- the package source/ref in the target machine's Pi settings;
- a Pi-managed Git clone whose `.git/config` contains the repository URL;
- an npm dependency tree inside that managed clone;
- npm/Git cache and enterprise proxy/network logs created by the target environment;
- Pi's own local login record after the target user explicitly authenticates.

The project does not hide those records, bypass monitoring, suppress enterprise controls, or claim to be invisible.

## Normal network destinations

The lean personal profile installs pinned dependencies from GitHub and the npm registry. Automatic model routing is limited to authenticated OpenAI Codex models, while the bundled web package runs only when its tools are explicitly invoked. The profile is auditable and does not bypass endpoint or network monitoring.

See the machine-readable package inventory under `portable/`.

## Public-history audit and disclosure

Redacted Gitleaks scans of the current tree and all reachable commits found zero secrets. Targeted history scans found no committed credential, key, auth file, session, cache, database, or log.

Two historical documentation commits contained the local username as part of an absolute repository path, and one mentioned the literal excluded filename `auth.json`. No auth file or credential value was committed. Rewriting already-published history would require destructive force publication, would invalidate protected release refs, and cannot erase existing clones; this project discloses the historical path text instead of silently rewriting history.

If an actual credential is ever detected, treat it as compromised: revoke/rotate it first, preserve incident evidence, and coordinate any history remediation explicitly. Deleting a current file alone is not sufficient.

## Package lifecycle scripts

Some pinned third-party packages have install/prepare scripts or native dependencies. Their names, versions, licenses, and lifecycle classifications are recorded in `portable/inventory.personal.json`. Review the inventory before installation in a restricted environment.
