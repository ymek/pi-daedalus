#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${1:-pi-stack-lock-$(date -u +%Y%m%dT%H%M%SZ).txt}"
mapfile_cmd=(node -e 'const m=require(process.argv[1]); for (const source of m.packages) console.log(source)' "$root/portable/manifest.json")
{
      echo "captured_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      echo "pi_version=$(pi --version 2>&1 || true)"
      echo "--- pi list ---"
      pi list 2>&1
      echo "--- pinned portable package metadata ---"
      "${mapfile_cmd[@]}" | while IFS= read -r source; do
            echo "[$source]"
            case "$source" in
            npm:*)
                  spec="${source#npm:}"
                  npm view "$spec" name version dist.integrity 2>&1 || true
                  ;;
            git:github.com/*)
                  target="${source#git:github.com/}"
                  ref="${target##*@}"
                  slug="${target%@*}"
                  git ls-remote "https://github.com/${slug}.git" "$ref" 2>&1 || true
                  ;;
            *) echo "unsupported package source" ;;
            esac
      done
} >"$out"
printf 'Wrote %s\n' "$out"
