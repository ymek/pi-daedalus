#!/usr/bin/env bash
set -euo pipefail
out="${1:-pi-stack-lock-$(date -u +%Y%m%dT%H%M%SZ).txt}"
{
  echo "captured_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "pi_version=$(pi --version 2>&1 || true)"
  echo "--- pi list ---"
  pi list 2>&1
  echo "--- npm metadata ---"
  for p in pi-web-access pi-subagents pi-mcp-adapter @juicesharp/rpiv-ask-user-question pi-lens pi-defender pi-extensions pi-hermes-memory context-mode pi-frontend-create pi-ui-workflow pi-clear pi-chrome pi-adaptive-thinking pi-superpowers; do
    npm view "$p" name version dist.integrity 2>&1 || true
  done
  echo "--- git revisions ---"
  git ls-remote https://github.com/apmantza/pi-free HEAD 2>&1 || true
  git ls-remote https://github.com/paoloanzn/pi-black HEAD 2>&1 || true
} > "$out"
printf 'Wrote %s\n' "$out"
