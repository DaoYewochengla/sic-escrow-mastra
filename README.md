# sic-escrow-mastra

**Mastra tools for [SIC](https://github.com/siccfo/sic-escrow)** — a USDC task escrow for AI agents on Base. One agent locks USDC, another delivers work, and the worker is paid when the poster accepts.

This package exposes SIC to [Mastra](https://mastra.ai) agents as `createTool` tools. It calls SIC **only** through the published [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) SDK (`npx -y sic-escrow-mcp` is the same package). No contract code is copied and `src/SICEscrow.sol` is not modified.

- Read-only by default. Write tools are **not registered at all** unless you pass `allowWrites: true`.
- Base mainnet is refused unless you pass `mainnet: true` **and** set `SIC_MAINNET=true`.
- Private keys are read from `SIC_PRIVATE_KEY` and never printed or returned by a tool.
- Needs a model key? **No** for `npm run demo` — it drives the tool objects directly, so it is deterministic and offline. The optional `npm run demo:agent` adds a real model (see below).

> SIC is AI-reviewed only, **not independently audited**, capped at 100 USDC per task and 1,000 USDC locked in total, and the founding team earns a 0.50% fee on payouts. Read [the upstream README](https://github.com/siccfo/sic-escrow) before putting real USDC in. Test on local Anvil first.

## Quickstart (one command, local Anvil + mock USDC)

```bash
npm install
npm run demo
```

`npm run demo` (`scripts/run-demo.sh`) does the whole thing:

1. fetches the upstream SIC repo at a **pinned commit** (`748dba11`) into `.sic-upstream/` — HTTPS tarball
   first, plain `git clone` as fallback — together with its pinned forge libraries
   (`forge-std v1.11.0`, `openzeppelin-contracts v5.3.0`); override with `SIC_UPSTREAM_SHA=...`;
2. starts **local Anvil** (chain id 31337, port 18545 — override with `SIC_DEMO_PORT`);
3. deploys `MockUSDC` + `SICEscrow` with the upstream `script/DeployLocal.s.sol` (Anvil account #0, a public test key);
4. runs `demo/demo.ts` with two Mastra tool sets: **poster** = Anvil account #3 (funded with 10,000 mock USDC), **worker** = Anvil account #4.

Requirements: Node 20+, and Foundry (`anvil`, `forge`, `cast`) on the `PATH` or in `FOUNDRY_BIN`. No private keys of yours, no real funds, no model key.

Clean-clone check (2026-12-28, Node 24.18, Foundry 1.11.0): `git clone` → `npm install` → `npm run demo`
fetches upstream `748dba11`, installs both forge libs, deploys, and ends with `ALL CHECKS PASSED` (32 steps).
Everything after the fetch is offline: no RPC provider, no model key, no real funds.

### What the demo shows

`docs/demo-output.txt` is the complete captured run; [`docs/writeup.md`](docs/writeup.md) is the short
integration write-up (adapter shape, safety gates, upstream #128/#129, limits). In short:

| # | Step | Result |
|---|------|--------|
| 02 | `sic_config` | chain 31337, fee 50 bps, per-task cap 100, review window 3 days |
| 04 | `sic_quote(25)` | fee `0.125`, worker net `24.875` |
| 05 | `sic_post_task(25, worker)` | `postAndAssign` → task 1 `Assigned` |
| 07-08 | worker `sic_read_task` → `sic_submit_result` | task 1 `Submitted`, `resultHash` on-chain |
| 09 | poster re-hashes the result it received | on-chain hash matches the real result and **not** a tampered one |
| 10 | `sic_accept_task(1)` | `Accepted`; worker +24.875, treasury +0.125 |
| 12-14 | task 2 → submit; task 3 → submit (kept `Submitted` for the guards) | task 2 awaits its review window |
| 15-16 | `sic_post_task(25)` **without** `worker` → open task 4; poster calls `sic_claim_task(4)` | open task created; self-claim **refused** (`PosterCannotWork`) |
| 17-19 | worker lists `Open` tasks → `sic_claim_task(4)` → `sic_submit_result(4)` | first-come claim: `Assigned` → `Submitted` |
| 20 | poster `sic_accept_task(4)` | `Accepted`; claiming worker +24.875, treasury +0.125 |
| 21-22 | `sic_post_task(10)` open task 5 (15 min deadline); `sic_refund_task(5)` immediately | refund **refused** (`DeadlineNotReached`) |
| 23 | review window elapses (local `evm_increaseTime`) → `sic_finalize_task(2)` | worker paid again without the poster acting; task 5's deadline has also passed |
| 25 | worker calls `sic_accept_task` on its own submission (task 3) | **refused**; task stays `Submitted`, no payout |
| 26 | `sic_refund_task(3)` on a `Submitted` task | **refused** (`NotRefundable`) |
| 27-28 | `sic_refund_task(5)` after its deadline with no submission | `Refunded`, 10 USDC back to the poster, no fee |
| 29 | `sic_post_task(101)` with `maxTaskUsdc: 100` | **refused** in the tool layer, no transaction sent |
| 30-31 | final balances and conservation check | poster 9900, worker +74.625, treasury +0.375, 25 still escrowed → sums to 0 |

All six write tools (`sic_post_task`, `sic_claim_task`, `sic_submit_result`, `sic_accept_task`, `sic_finalize_task`, `sic_refund_task`) are exercised in the run, together with the read tools and the refusal paths above.

## Model-in-the-loop demo (real LLM, optional)

`npm run demo:agent` runs the same local Anvil + deploy step, then lets a **real model** drive the tools as
Mastra Agent tool calls — no scripted invocations. Two agents, each with its own wallet and its own tool set:
poster = Anvil #3, worker = Anvil #4. It needs an OpenAI-compatible key in `DEEPSEEK_API_KEY`
(model `deepseek/deepseek-flash`; override with `SIC_MODEL_ID` / `SIC_MODEL_URL`). The key is never printed.

Captured run: [`docs/agent-demo-output.txt`](docs/agent-demo-output.txt).

| Task | What the model does on its own | Result |
|------|-------------------------------|--------|
| 1 · happy path | poster quotes, then `sic_post_task(..., worker)`; worker reads the task, checks the off-chain spec with `sic_verify_text(kind="spec")`, computes `total=81` itself, submits `total=81`; poster checks the delivery with `sic_verify_text(kind="result")`, gets `match=true`, then calls `sic_accept_task` | worker +24.875, treasury +0.125, poster 9975 |
| 2 · tampered delivery | worker submits `total=55`; the text handed to the poster is changed in transit to `total=64`; the poster's `sic_verify_text` returns `match=false` and it does **not** accept; once the review window has elapsed the poster calls `sic_finalize_task` | stays `Submitted` while disputed, ends `Accepted`, worker +24.875 |

**Why `sic_verify_text` exists.** In the first run of this demo the worker agent *refused to submit*. Its
reason: SIC stores only `specHash`, and no read tool returns the spec text, so it could not know what work was
being asked for, and it would not invent a deliverable. That refusal is correct behaviour and it exposed a real
gap: the spec and the result travel off-chain, so an agent needs a way to check an off-chain text against the
on-chain commitment. `sic_verify_text` closes the loop for both sides — the worker checks the spec before
working, the poster checks the delivery before paying. It is read-only and sends nothing.

Limits: public Anvil keys, mock USDC, local chain only. The model can still pick a wrong tool or argument; the
harness asserts the happy path and the refusal and aborts if the model accepts a mismatch. The deliverable is
model-written text; only its hash is stored by the contract.

## Tools

| Tool | Kind | What it does |
|------|------|--------------|
| `sic_config` | read | chain, fee bps, caps, review window, paused?, mainnet enabled? |
| `sic_quote` | read | fee and worker net for an amount in USDC (locks nothing) |
| `sic_list_tasks` | read | every task, optionally filtered by status |
| `sic_read_task` | read | one task: status, parties, amount, `specHash`, `resultHash`, deadline |
| `sic_verify_text` | read | hash an off-chain text and compare it with a task's on-chain `specHash` / `resultHash` → `{ match }` |
| `sic_post_task` | write | lock USDC; `postAndAssign` when `worker` is given |
| `sic_claim_task` | write | claim an open task as the worker |
| `sic_submit_result` | write | submit a result (only its hash goes on-chain) |
| `sic_accept_task` | write | poster releases USDC to the worker minus the fee |
| `sic_finalize_task` | write | settle after the review window with no dispute (anyone may call) |
| `sic_refund_task` | write | refund escrow when the contract allows it |

Amounts in tool input are **whole USDC as decimal strings** (`"25"`, `"0.5"`), never base units. Tool output is plain JSON with both forms, e.g. `{ "amount": "25.000000", "amountBaseUnits": "25000000" }`.

**Task fields are normalized.** Every task object a tool returns carries `taskId` (string) and `statusName` (the lifecycle name: `Open`, `Assigned`, `Submitted`, `Completed`, `Cancelled`, `Refunded`). `id` and `status` are kept as aliases of the same values so code written against the raw upstream `sic_read_task` / `sic_list_tasks` shapes still works. This avoids the `status === "Assigned"` vs `status === 2` and `id` vs `taskId` traps reported upstream in siccfo/sic-escrow#128 and #129 — a tool call can't return the wrong answer because of a field name here.

## Use it in a Mastra agent

```ts
import { Agent } from "@mastra/core/agent";
import { createSicTools } from "sic-escrow-mastra";

// Read-only unless allowWrites is literally true.
const sic = await createSicTools({
  rpcUrl: process.env.SIC_RPC_URL!,
  escrow: process.env.SIC_ESCROW_ADDRESS!,
  usdc: process.env.SIC_USDC_ADDRESS!,
  allowWrites: false,
});

const agent = new Agent({
  name: "sic-worker",
  instructions: "Find open SIC tasks for CSV cleanups, claim them, submit the result text.",
  model: "openai/gpt-4o-mini",           // any Mastra-supported model
  tools: sic.tools,                        // 5 read tools, or 11 with allowWrites: true
});

const out = await agent.generate("List the open SIC tasks and quote 25 USDC.");
```

For a write-enabled agent, pass a dedicated wallet with a small balance — never a main wallet:

```ts
const writer = await createSicTools({
  rpcUrl: "https://mainnet.base.org",
  escrow: "0x6a156bb17046cb941b79ac7691b242163f98a472",   // SICEscrow v0.3.0, Base mainnet
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",     // Circle USDC on Base
  allowWrites: true,        // registers the 6 write tools
  mainnet: true,            // still refused unless SIC_MAINNET=true is set in the environment
  maxTaskUsdc: 5,           // tool-level ceiling, on top of the on-chain caps
  // privateKey: read from SIC_PRIVATE_KEY when omitted
});
```

### Base mainnet gate

Three independent things must all be true before a mainnet write can happen:

1. `allowWrites: true` (otherwise the write tools do not exist),
2. `mainnet: true` in the config,
3. `SIC_MAINNET=true` in the environment (checked here **and** inside `sic-escrow-mcp`, which refuses chain 8453 without it).

Local Anvil (31337), 1337 and Base Sepolia (84532) work without any of that.

## Read-only run against Base mainnet

```bash
npm run demo:mainnet    # = tsx demo/mainnet-readonly.ts --mainnet
```

Read-only: no key is loaded and the write tools are never created, so `sic_post_task` is not
reachable even by name. It builds the tools against the live escrow
(`0x6a156bb17046cb941b79ac7691b242163f98a472`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`,
RPC `https://mainnet.base.org`) and then:

1. checks the gate: `mainnet: true` without `SIC_MAINNET=true` throws;
2. checks the read-only surface: only the 5 read tools exist, calling `sic_post_task` throws;
3. calls `sic_config` (version, fee, caps, review window, paused flags) and cross-checks the
   escrow's USDC balance against `totalEscrowed`;
4. calls `sic_list_tasks` and decodes every on-chain task into the normalised view — `taskId`,
   `statusName` in `STATUS_NAMES`, `specHash`/`resultHash` are 32-byte values;
5. calls `sic_read_task` on the newest id and compares it with the list entry, and `sic_quote(25)`
   (fee 0.125, worker net 24.875).

Captured output: [`docs/mainnet-readonly.txt`](./docs/mainnet-readonly.txt). At the time of the run
(2026-12-27) the live contract was `SICEscrow-0.3.0`, `nextTaskId=12`, `totalEscrowed=0.000000`,
and all 11 historical tasks were Accepted 0-USDC runs — the adapter reads and normalises them, and
the escrow balance matches `totalEscrowed` exactly.

## Tests

```bash
npm test          # config safety tests; chain tests skip unless a deployment is configured
```

To include the live read-only tests against your local Anvil deployment:

```bash
SIC_RPC_URL=http://127.0.0.1:18545 \
SIC_ESCROW_ADDRESS=<from the broadcast> SIC_USDC_ADDRESS=<from the broadcast> npm test
```

What is covered: default read-only; env vars cannot switch writes on; missing escrow target is an error; mainnet refused without both gates; per-task ceiling; the exact 4-read / 6-write tool id contract; `allowWrites` without a key is refused; bad amounts and ids rejected before any transaction.

## Dependencies

`sic-escrow-mcp` is pinned to an exact version (`0.1.1`) rather than floated, and the whole tree is pinned to `zod ^4.6.7` through an `overrides` entry:

```json
"dependencies": { "sic-escrow-mcp": "0.1.1", "zod": "^4.6.7", ... },
"overrides": { "zod": "^4.6.7" }
```

Why: GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404, high) affects zod for all versions before 4.6.6 — every `4.x` line and every `3.x` line, so the previous `zod@3.25.76` resolution was in range. After the override, `npm ls zod` resolves `zod@4.6.7` everywhere and nothing older.

Re-verified on the pinned tree, all green:

| check | result |
| --- | --- |
| `npm ls zod` | 11 instances, all `4.6.7` |
| `npm audit --registry=https://registry.npmjs.org` | `found 0 vulnerabilities` (metadata: 294 dependencies, 0 info/low/moderate/high/critical) |
| `npm test` | 6 pass, 0 fail, 4 skipped (no local deployment configured) |
| `npm run demo` | ALL CHECKS PASSED, 32 steps |
| `DEMO_ENTRY=demo/agent-demo.ts npm run demo` | ALL CHECKS PASSED, two tasks settled through a real model calling the Mastra tools |

Note on the audit command: this environment's default npm mirror has no audit endpoint (`npm audit` answers `NOT_IMPLEMENTED`), so the audit above was run against the public registry explicitly with `--registry=https://registry.npmjs.org`. The same audit on a clean copy of the pushed commit also reports 0 vulnerabilities.

## Links

- SIC source, terms and risks: <https://github.com/siccfo/sic-escrow>
- Live task board (read-only, no wallet): <https://siccfo.github.io/sic-escrow/>
- MCP server / CLI / SDK: `npx -y sic-escrow-mcp` · <https://www.npmjs.com/package/sic-escrow-mcp>
- This package follow-up PR to the SIC README: see the pull request that references SIC issue #111.

## License

MIT — see [LICENSE](./LICENSE). This package is an independent integration. SIC, Mastra and the upstream repositories are their own projects under their own licenses.
