// Tool-level tests.
//   npm test                                  -> config tests run; chain tests are skipped
//   SIC_RPC_URL=http://127.0.0.1:18545 SIC_ESCROW_ADDRESS=.. SIC_USDC_ADDRESS=.. npm test
//   -> adds the live read-only / refusal tests against the local Anvil deployment
import test from "node:test";
import assert from "node:assert/strict";
import { createSicTools, SIC_TOOL_IDS } from "../src/index.ts";

const RPC = process.env.SIC_RPC_URL;
const ESCROW = process.env.SIC_ESCROW_ADDRESS;
const USDC = process.env.SIC_USDC_ADDRESS;
const live = Boolean(RPC && ESCROW && USDC);

test("tool id contract: 4 read, 6 write", () => {
  assert.equal(SIC_TOOL_IDS.read.length, 4);
  assert.equal(SIC_TOOL_IDS.write.length, 6);
  assert.ok(SIC_TOOL_IDS.read.includes("sic_quote"));
  assert.ok(SIC_TOOL_IDS.write.includes("sic_accept_task"));
});

test("live: read-only set registers exactly the 4 read tools", { skip: live ? false : "no SIC_RPC_URL / SIC_ESCROW_ADDRESS / SIC_USDC_ADDRESS" }, async () => {
  const set = await createSicTools({ rpcUrl: RPC, escrow: ESCROW, usdc: USDC });
  assert.deepEqual(set.ids, [...SIC_TOOL_IDS.read]);
  assert.equal(set.writeIds.length, 0);
  for (const id of SIC_TOOL_IDS.write) assert.equal(set.tools[id], undefined, `${id} must not exist in read-only mode`);
  assert.equal(set.client, undefined);
});

test("live: allowWrites without a key is refused", { skip: live ? false : "no local deployment configured" }, async () => {
  const saved = process.env.SIC_PRIVATE_KEY;
  delete process.env.SIC_PRIVATE_KEY;
  try {
    await assert.rejects(() => createSicTools({ rpcUrl: RPC, escrow: ESCROW, usdc: USDC, allowWrites: true }), /SIC_PRIVATE_KEY/);
  } finally {
    if (saved !== undefined) process.env.SIC_PRIVATE_KEY = saved;
  }
});

test("live: chain is local, quote matches the on-chain fee rate", { skip: live ? false : "no local deployment configured" }, async () => {
  const set = await createSicTools({ rpcUrl: RPC, escrow: ESCROW, usdc: USDC });
  const cfg = await set.tools.sic_config.execute({});
  assert.equal(cfg.chainId, 31337);
  assert.equal(cfg.feeBps, 50);
  const quote = await set.tools.sic_quote.execute({ amountUsdc: "25" });
  assert.equal(quote.feeBaseUnits, "125000");
  assert.equal(quote.workerNetBaseUnits, "24875000");
});

test("live: bad input is rejected before any transaction", { skip: live ? false : "no local deployment configured" }, async () => {
  const set = await createSicTools({ rpcUrl: RPC, escrow: ESCROW, usdc: USDC });
  await assert.rejects(() => set.tools.sic_quote.execute({ amountUsdc: "25 USDC" }), /Not a USDC amount/);
  await assert.rejects(() => set.tools.sic_quote.execute({ amountUsdc: "0" }), /greater than zero/);
  await assert.rejects(() => set.tools.sic_read_task.execute({ taskId: "abc" }), /Not a task id/);
});
