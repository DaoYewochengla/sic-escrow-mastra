#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# One-command SIC + Mastra demo (local Anvil only, mock USDC, no real funds, no model key).
#
#   npm run demo            # or: bash scripts/run-demo.sh
#
# What it does:
#   1. checks node, anvil, forge, cast are present;
#   2. fetches the upstream SIC repository at a pinned commit into .sic-upstream/
#      (contracts, script/DeployLocal.s.sol, mock USDC) and its pinned forge libs;
#   3. starts Anvil on 127.0.0.1:18545 (override with SIC_DEMO_PORT);
#   4. deploys MockUSDC + SICEscrow with script/DeployLocal.s.sol (Anvil account #0);
#   5. runs demo/demo.ts: two agents (Anvil #3 poster, Anvil #4 worker) through the Mastra tools.
#
# The keys used here are the public Anvil test accounts from the Foundry book. They hold no value.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Pinned upstream commit the demo was last verified against (override with SIC_UPSTREAM_SHA).
SIC_UPSTREAM_SLUG="${SIC_UPSTREAM_SLUG:-siccfo/sic-escrow}"
SIC_UPSTREAM_REPO="${SIC_UPSTREAM_REPO:-https://github.com/${SIC_UPSTREAM_SLUG}.git}"
SIC_UPSTREAM_SHA="${SIC_UPSTREAM_SHA:-748dba11d6abe08a79dd68070b35c719f764ca9f}"
UPSTREAM="$ROOT/.sic-upstream"

if [[ -n "${FOUNDRY_BIN:-}" ]]; then export PATH="${FOUNDRY_BIN}:${PATH}"; fi
if [[ -d "${HOME}/.foundry/bin" ]]; then export PATH="${HOME}/.foundry/bin:${PATH}"; fi

for cmd in node npm anvil forge cast; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing ${cmd}." >&2
    if [[ "$cmd" != node && "$cmd" != npm ]]; then
      echo "Install Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup   (or set FOUNDRY_BIN=/path/to/foundry/bin)" >&2
    else
      echo "Install Node.js 20 or newer." >&2
    fi
    exit 1
  fi
done

# Download helper: HTTPS tarball with retries (no git required).
dl() { # url dest
  curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 20 -o "$2" "$1"
}

if [[ ! -f "$UPSTREAM/foundry.toml" || ! -d "$UPSTREAM/script" ]]; then
  rm -rf "$UPSTREAM"
  mkdir -p "$UPSTREAM"
  fetched=0
  if command -v curl >/dev/null 2>&1 && dl "https://codeload.github.com/${SIC_UPSTREAM_SLUG}/tar.gz/${SIC_UPSTREAM_SHA}" ".sic-upstream.tgz"; then
    echo "Fetching upstream SIC repository (${SIC_UPSTREAM_SHA:0:8}) into .sic-upstream (tarball)"
    tar -xzf ".sic-upstream.tgz" -C "$UPSTREAM" --strip-components=1 && fetched=1
    rm -f ".sic-upstream.tgz"
  fi
  if [[ "$fetched" -ne 1 ]]; then
    echo "Tarball fetch failed; falling back to git clone ${SIC_UPSTREAM_REPO}"
    for _ in 1 2 3; do
      rm -rf "$UPSTREAM"
      if git clone --quiet "$SIC_UPSTREAM_REPO" "$UPSTREAM"; then
        if [[ -n "$SIC_UPSTREAM_SHA" ]]; then
          ( cd "$UPSTREAM" && git checkout --quiet "$SIC_UPSTREAM_SHA" ) || echo "Warning: could not check out ${SIC_UPSTREAM_SHA}; using the default branch" >&2
        fi
        fetched=1
        break
      fi
      sleep 3
    done
  fi
  if [[ "$fetched" -ne 1 || ! -f "$UPSTREAM/foundry.toml" ]]; then
    echo "Could not fetch the upstream SIC repository. Check network access to github.com / codeload.github.com and retry." >&2
    exit 1
  fi
fi

lib_present() { [[ -d "$UPSTREAM/lib/$1" && -n "$(ls -A "$UPSTREAM/lib/$1" 2>/dev/null)" ]]; }

fetch_lib() { # name slug tag
  local name="$1" slug="$2" tag="$3"
  if lib_present "$name"; then return 0; fi
  echo "Installing pinned forge lib ${name} (${tag})"
  mkdir -p "$UPSTREAM/lib/$name"
  if command -v curl >/dev/null 2>&1 && dl "https://codeload.github.com/${slug}/tar.gz/refs/tags/${tag}" ".lib-${name}.tgz"; then
    tar -xzf ".lib-${name}.tgz" -C "$UPSTREAM/lib/$name" --strip-components=1
    rm -f ".lib-${name}.tgz"
  else
    rm -rf "$UPSTREAM/lib/$name"
    ( cd "$UPSTREAM" && forge install --no-git "${slug}@${tag}" )
  fi
}

fetch_lib forge-std foundry-rs/forge-std v1.11.0
fetch_lib openzeppelin-contracts OpenZeppelin/openzeppelin-contracts v5.3.0

if [[ ! -d "$ROOT/node_modules" ]]; then
  echo "Installing npm dependencies"
  npm install --no-fund --no-audit
fi

PORT="${SIC_DEMO_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"
ANVIL_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" # Anvil #0, public

if timeout 1 bash -c "echo >/dev/tcp/127.0.0.1/${PORT}" 2>/dev/null; then
  echo "Port ${PORT} is already in use. Stop that process or set SIC_DEMO_PORT." >&2
  exit 1
fi

ANVIL_PID=""
cleanup() {
  if [[ -n "$ANVIL_PID" ]] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    kill "$ANVIL_PID" 2>/dev/null || true
    wait "$ANVIL_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting Anvil on ${RPC}"
anvil --host 127.0.0.1 --port "$PORT" --chain-id 31337 --silent > "${TMPDIR:-/tmp}/sic-mastra-anvil.log" 2>&1 &
ANVIL_PID=$!

ready=0
for _ in $(seq 1 60); do
  if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.2
done
if [[ "$ready" -ne 1 ]]; then
  echo "Anvil did not become ready. Log:" >&2
  cat "${TMPDIR:-/tmp}/sic-mastra-anvil.log" >&2 || true
  exit 1
fi

echo "Deploying MockUSDC + SICEscrow (script/DeployLocal.s.sol) on chain 31337"
( cd "$UPSTREAM" && PRIVATE_KEY="$ANVIL_DEPLOYER_KEY" forge script script/DeployLocal.s.sol:DeployLocal --rpc-url "$RPC" --broadcast --non-interactive > "${TMPDIR:-/tmp}/sic-mastra-deploy.log" 2>&1 ) || {
  echo "Deploy failed. Log:" >&2; tail -n 30 "${TMPDIR:-/tmp}/sic-mastra-deploy.log" >&2; exit 1;
}

echo "Running the two-agent Mastra demo (${DEMO_ENTRY:-demo/demo.ts})"
UPSTREAM_DIR_NATIVE="$UPSTREAM"
if command -v cygpath >/dev/null 2>&1; then UPSTREAM_DIR_NATIVE="$(cygpath -w "$UPSTREAM")"; fi
SIC_RPC_URL="$RPC" SIC_UPSTREAM_DIR="$UPSTREAM_DIR_NATIVE" npx tsx "${DEMO_ENTRY:-demo/demo.ts}"
