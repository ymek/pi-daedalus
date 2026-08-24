#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)

command -v node >/dev/null 2>&1 || {
  echo "portable install: Node.js is required" >&2
  exit 1
}
command -v pi >/dev/null 2>&1 || {
  echo "portable install: install Pi first; this package never installs or upgrades Pi core" >&2
  exit 1
}

pi_version=$(pi --version)
# shellcheck disable=SC2016
# JavaScript template expressions belong to Node.
node -e '
const actual = process.argv[1].match(/\d+\.\d+\.\d+/)?.[0];
if (!actual) throw new Error(`Could not parse Pi version: ${process.argv[1]}`);
const [major, minor, patch] = actual.split(".").map(Number);
if (major !== 0 || minor !== 84 || patch < 2)
  throw new Error(`Pi ${actual} is incompatible; expected >=0.84.2 <0.85.0`);
' "$pi_version"

PI_CODING_AGENT_DIR=${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}
export PI_CODING_AGENT_DIR
node "$root/scripts/bootstrap-pi.mjs" --apply
node "$root/scripts/doctor-portable.mjs"
printf 'Portable Pi engineering stack installed in %s using existing Pi %s\n' "$PI_CODING_AGENT_DIR" "$pi_version"
