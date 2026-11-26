#!/usr/bin/env bash
# Launch the interactive TUI with the project-local toolchain and .env values.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
cd "$ROOT"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source ./.env
  set +a
fi

export PATH="$ROOT/.local/bin:$PATH"
export npm_config_cache="$ROOT/.local/npm-cache"
export npm_config_userconfig="$ROOT/.npmrc"
export PNPM_HOME="$ROOT/.local/pnpm"
export COREPACK_HOME="$ROOT/.local/corepack"

exec pnpm tui "$@"
