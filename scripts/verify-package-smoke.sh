#!/usr/bin/env sh
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
cd "$script_dir/.."

bun install --frozen-lockfile
agent_dir=$(mktemp -d)
trap 'rm -rf "$agent_dir"' EXIT HUP INT TERM

PI_CODING_AGENT_DIR="$agent_dir" PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 pi -e . --list-models
