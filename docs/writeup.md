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

## Known limits

- The demo drives the tool objects directly: it is deterministic and needs no model key. A
  model-in-the-loop run is the natural next step once a key is available in CI.
- SIC is AI-reviewed, not independently audited, capped at 100 USDC per task and 1,000 USDC total,
  with a 0.50% fee on payouts — the adapter does not change those rules, it only exposes them.
- Read-only mainnet reads work without any gate; only writes are gated.
