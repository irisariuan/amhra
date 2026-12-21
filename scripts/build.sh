#!/usr/bin/env bash
# Update this checkout to origin/main and build it. Stops at the first step
# that fails, so a failed pull or install never leaves a half-built bot.
set -euo pipefail
cd "$(dirname "$0")/.."
git pull --ff-only origin main
bun install --frozen-lockfile
bun run build
