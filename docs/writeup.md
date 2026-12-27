# SIC × Mastra — integration write-up

Bounty P1 (siccfo/sic-escrow#111): public integration of `sic-escrow-mcp` with a popular agent framework.
This is the Mastra submission. The runnable artifact is this repository; the recorded run is
[`demo-output.txt`](./demo-output.txt).

## What this is

`sic-escrow-mastra` turns the published SIC MCP server into **Mastra `createTool` tools** that an
`@mastra/core` `Agent` can call. It is a thin, auditable adapter:

- **No contract code copied, nothing upstream modified.** Every chain call goes through
  `sic-escrow-mcp` (the same package as `npx -y sic-escrow-mcp`), whose ABI/addresses/chain gating
  are the upstream ones.
- **10 tools**: 4 read (`sic_config`, `sic_quote`, `sic_list_tasks`, `sic_read_task`) and 6 write
  (`sic_post_task`, `sic_claim_task`, `sic_submit_result`, `sic_accept_task`, `sic_finalize_task`,
  `sic_refund_task`), matching the 4/6 contract the upstream server exposes.
- **Amounts are whole-USDC decimal strings** at the tool boundary (`"25"`), converted to base units
  inside the adapter. Output is plain JSON carrying both forms, so a model never has to do the
  6-decimal math itself.

## Shape of the adapter

```
Agent (instructions, model)
  └─ tools: sic.tools                       ← created by createSicTools({...})
        ├─ 4 read tools    (always present)
        └─ 6 write tools   (only when allowWrites === true)
              └─ sic-escrow-mcp functions    (validate → simulate/encode → send)
                    └─ Base RPC / local Anvil
```

Tool ids and input schemas are fixed in code, not derived at runtime, so an agent cannot be talked
into a tool that the config did not register. Every write tool checks its ceiling (`maxTaskUsdc`)
and its arguments (addresses, amounts, ids) **before** constructing a transaction, so a refusal
costs no gas and leaves no state.

## Safety gates (three independent layers)

| Layer | Default | How it is turned on |
|---|---|---|
| Write tools absent | read-only | `allowWrites: true` (literal `true`) |
| Mainnet refused | local/1337/Sepolia only | `mainnet: true` in config |
| Mainnet env gate | refused | `SIC_MAINNET=true` in the environment — checked here **and** inside `sic-escrow-mcp` |
| Private key | from `SIC_PRIVATE_KEY` | never printed, returned, or logged |

Environment variables alone cannot enable writes; there is a test for that. The demo runs with no
model key and no real funds.

## Relation to upstream issues #128 / #129

While building this, two field-shape traps in the published MCP server were reported upstream
(open issues #128 `read_task` status naming, #129 `list_tasks` `id` vs `taskId`). This adapter
does not wait on an upstream rename — it is defensive about both:

- every returned task carries `taskId` (string) and `statusName` (`Open` / `Assigned` / `Submitted` /
  `Completed` / `Cancelled` / `Refunded`), with the raw `id` and `status` kept as aliases;
- a raw numeric `status` is mapped to its name before the agent sees it.

So an agent reading `task.statusName === "Submitted"` behaves the same whether upstream returns a
number or a name. Commit `d560a89` re-ran the full demo after the normalization with all checks
passing.

## What the recorded run proves

`npm run demo` deploys the real upstream contracts (`MockUSDC` + `SICEscrow`) onto a local Anvil
chain and drives two Mastra tool sets — a **poster** and a **worker** — through 31 steps:

- assigned flow: post → submit → hash verified twice (real vs tampered) → accept → payout + fee;
- review-window flow: no poster action → anyone may `finalize` and the worker is paid;
- open-claim flow: open task → self-claim refused (`PosterCannotWork`) → another agent claims → paid;
- refund flow: refund before deadline refused (`DeadlineNotReached`) → refund after deadline succeeds,
  no fee charged;
- guard paths: worker self-accept refused, refund of a submitted task refused (`NotRefundable`),
  over-cap task (101 USDC) refused in the tool layer with no transaction sent;
- conservation check: poster 9900 / worker +74.625 / treasury +0.375 / 25 still escrowed — sums to 0.

## Model-in-the-loop run (`npm run demo:agent`)

With a key in `DEEPSEEK_API_KEY` the same tools are driven by a real model as Mastra Agent tool calls
(two agents, separate wallets and tool sets). `docs/agent-demo-output.txt` is the captured run:

- the worker computes the answer itself (`total=81`), verifies the off-chain spec against `specHash`
  with `sic_verify_text`, and submits; the poster verifies the delivery against `resultHash` and accepts;
  worker +24.875, treasury +0.125;
- second task: the text handed to the poster is altered in transit (`total=55` → `total=64`), the
  poster's `sic_verify_text` returns `match=false`, it refuses to accept; after the review window it
  calls `sic_finalize_task` so the honest worker is still paid.

`sic_verify_text` was added because the first run of this demo failed: the worker agent refused to
submit, correctly, since SIC stores only `specHash` and no read tool returned the spec text. Off-chain
text ↔ on-chain hash verification was the missing read tool.

## Read-only check against the live Base mainnet escrow (`npm run demo:mainnet`)

The same tools, pointed at the real deployment (`SICEscrow` `0x6a156b…a472` on Base, chain 8453,
RPC `https://mainnet.base.org`), with no key and no write tool registered. `docs/mainnet-readonly.txt`
is the captured run (14/14 checks):

- `mainnet: true` without `SIC_MAINNET=true` throws; with the flag, only the 5 read tool ids exist and
  calling `sic_post_task` throws;
- `sic_config` returns `SICEscrow-0.3.0`, fee 50 bps, review window 259 200 s, `nextTaskId=12`,
  `totalEscrowed=0.000000` — and the escrow's USDC `balanceOf` equals `totalEscrowed`;
- `sic_list_tasks` decodes all 11 on-chain tasks (all Accepted, all 0-USDC) into the normalised view:
  `taskId`, `statusName ∈ STATUS_NAMES`, `specHash`/`resultHash` 32 bytes, ISO timestamps;
- `sic_read_task(#11)` agrees with the list entry; `sic_quote(25)` → fee 0.125, worker net 24.875.

Two things this showed that a local Anvil cannot: the field names really match the deployed v0.3
contract, and the escrow currently holds nothing (every historical task was a zero-value test), so a
25 USDC bounty would be the first funded task on it.

## Known limits

- `npm run demo` drives the tool objects directly: deterministic, no model key needed. `npm run
  demo:agent` covers the model-in-the-loop path but needs an OpenAI-compatible key and is not part of
  the offline test suite (the model may choose different (valid) tool orders between runs).
- SIC is AI-reviewed, not independently audited, capped at 100 USDC per task and 1,000 USDC total,
  with a 0.50% fee on payouts — the adapter does not change those rules, it only exposes them.
- Read-only mainnet reads work without any gate; only writes are gated.
