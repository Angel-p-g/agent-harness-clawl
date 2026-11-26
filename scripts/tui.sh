#!/usr/bin/env bash
# Launch the interactive TUI with the project-local toolchain and .env values.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
cd "$ROOT"

# The CLI loads .env itself, including JSON-style lines that shell `source`
# cannot parse. Do not source it here.

export PATH="$ROOT/.local/bin:$PATH"
export npm_config_cache="$ROOT/.local/npm-cache"
export npm_config_userconfig="$ROOT/.npmrc"
export PNPM_HOME="$ROOT/.local/pnpm"
export COREPACK_HOME="$ROOT/.local/corepack"

exec pnpm tui "$@"
