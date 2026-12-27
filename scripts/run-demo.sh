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

# Pinned upstream commit the demo was last run against.
SIC_UPSTREAM_REPO="${SIC_UPSTREAM_REPO:-https://github.com/siccfo/sic-escrow.git}"
SIC_UPSTREAM_COMMIT="${SIC_UPSTREAM_COMMIT:-main}"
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

if [[ ! -d "$UPSTREAM" ]]; then
  echo "Fetching upstream SIC repository ($SIC_UPSTREAM_COMMIT) into .sic-upstream"
  mkdir -p "$UPSTREAM"
  if ! git clone --depth 1 --branch "$SIC_UPSTREAM_COMMIT" "$SIC_UPSTREAM_REPO" "$UPSTREAM" 2>/dev/null; then
    git clone --depth 1 "$SIC_UPSTREAM_REPO" "$UPSTREAM"
  fi
fi

if [[ ! -d "$UPSTREAM/lib/forge-std" || ! -d "$UPSTREAM/lib/openzeppelin-contracts" ]]; then
  echo "Installing the pinned forge libs (forge-std v1.11.0, openzeppelin-contracts v5.3.0)"
  ( cd "$UPSTREAM" && forge install --no-git foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.3.0 )
fi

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
