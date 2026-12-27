/**
 * SIC + Mastra — read-only run against the live Base mainnet escrow.
 *
 * This proves the Mastra tool layer reads the *real* deployment (chain 8453,
 * SICEscrow 0x6a156bb17046cb941b79ac7691b242163f98a472), not just a local Anvil.
 * No key is loaded, no transaction is sent, no write tool is registered.
 *
 *   npm run demo:mainnet          (read-only; needs outbound HTTPS to a Base RPC)
 *
 * What it checks:
 *   1. fail-closed gate: mainnet:true without SIC_MAINNET=true throws;
 *   2. write tools are absent (ids list contains no write tool, calling one throws);
 *   3. sic_config returns the live escrow config (version, fee, caps, paused flags);
 *   4. sic_list_tasks decodes every on-chain task into the normalised TaskView
 *      (taskId/statusName present, statusName in STATUS_NAMES, bytes32 hashes);
 *   5. sic_read_task agrees with the list entry for the newest task.
 */
import { createSicTools, READ_IDS, WRITE_IDS, type SicToolSet } from "../src/index.js";
import { STATUS_NAMES } from "sic-escrow-mcp";

const RPC = process.env.SIC_RPC_URL ?? "https://mainnet.base.org";
const ESCROW = process.env.SIC_ESCROW_ADDRESS ?? "0x6a156bb17046cb941b79ac7691b242163f98a472";
const USDC = process.env.SIC_USDC_ADDRESS ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// Explicit opt-in for this read-only check. `--mainnet` is the same switch as SIC_MAINNET=true,
// written this way so `npm run demo:mainnet` works on Windows too. Nothing here can write:
// allowWrites is never true and no key is read.
if (process.argv.includes("--mainnet") && !process.env.SIC_MAINNET) {
  process.env.SIC_MAINNET = "true";
}

const checks: Array<[string, boolean, string?]> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push([name, ok, detail]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const call = (set: SicToolSet, id: string, input: Record<string, unknown> = {}) => {
  const t = set.tools[id];
  if (!t) throw new Error(`tool ${id} is not registered`);
  return t.execute(input);
};

function short(a?: string) {
  return a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : (a ?? "-");
}

async function main() {
  console.log("SIC + Mastra — read-only mainnet check");
  console.log(`rpc=${RPC}  escrow=${ESCROW}  usdc=${USDC}`);
  console.log("");

  // 1. fail-closed: mainnet must be double-gated
  {
    const saved = process.env.SIC_MAINNET;
    delete process.env.SIC_MAINNET;
    let threw = false;
    try {
      await createSicTools({ rpcUrl: RPC, escrow: ESCROW, usdc: USDC, mainnet: true });
    } catch (e: any) {
      threw = /SIC_MAINNET/.test(String(e?.message ?? e));
    }
    if (saved !== undefined) process.env.SIC_MAINNET = saved;
    check("mainnet refused without SIC_MAINNET=true", threw);
  }

  if (process.env.SIC_MAINNET?.trim().toLowerCase() !== "true") {
    console.error("Set SIC_MAINNET=true to run the read-only mainnet check.");
    process.exit(1);
  }

  const set = await createSicTools({
    rpcUrl: RPC,
    escrow: ESCROW,
    usdc: USDC,
    mainnet: true,
    allowWrites: false,
  });

  // 2. no write tool can be reached
  check(
    "read-only surface: no write tool registered",
    WRITE_IDS.every((id) => !set.ids.includes(id)) && READ_IDS.every((id) => set.ids.includes(id)),
    `ids=${set.ids.join(",")}`,
  );
  let writeBlocked = false;
  try {
    await call(set, "sic_post_task", { amountUsdc: "1", deadlineMinutes: 60, spec: "should not exist" });
  } catch (e: any) {
    writeBlocked = /not registered/.test(String(e?.message ?? e));
  }
  check("sic_post_task is unreachable", writeBlocked);

  // 3. live config
  const cfg = await call(set, "sic_config");
  console.log("");
  console.log("-- sic_config --");
  console.log(
    [
      `chainId=${cfg.chainId}`,
      `version=${cfg.version}`,
      `feeBps=${cfg.feeBps}`,
      `maxFeeBps=${cfg.maxFeeBps}`,
      `reviewWindowSeconds=${cfg.reviewWindowSeconds}`,
      `nextTaskId=${cfg.nextTaskId}`,
      `totalEscrowed=${cfg.totalEscrowed} ${cfg.symbol}`,
      `maxTaskAmount=${cfg.maxTaskAmount}`,
      `maxTotalEscrowed=${cfg.maxTotalEscrowed}`,
      `newTasksPaused=${cfg.newTasksPaused}`,
      `mainnetEnabled=${cfg.mainnetEnabled}`,
    ].join("  "),
  );
  check("chainId is 8453 (Base mainnet)", Number(cfg.chainId) === 8453);
  check("escrow address matches the live SIC escrow", String(cfg.escrow).toLowerCase() === ESCROW.toLowerCase());
  check("symbol/decimals read from the token", cfg.symbol === "USDC" && Number(cfg.decimals) === 6, `${cfg.symbol}/${cfg.decimals}`);
  check("feeBps within maxFeeBps", Number(cfg.feeBps) <= Number(cfg.maxFeeBps));
  check("nextTaskId read", cfg.nextTaskId !== undefined && cfg.nextTaskId !== null);
  const escrowUsdc = await set.reader.format(await set.reader.balanceOf(cfg.escrow as `0x${string}`));
  check("escrow USDC balance equals totalEscrowed", escrowUsdc === cfg.totalEscrowed, `${escrowUsdc} ${cfg.symbol}`);
  console.log("");

  // 4. list every task
  const listed = await call(set, "sic_list_tasks");
  const tasks: any[] = listed.tasks ?? listed;
  console.log(`-- sic_list_tasks: ${tasks.length} task(s) on chain --`);
  let allNormalised = true;
  let allStatusNames = true;
  let allHashes = true;
  const bytes32 = /^0x[0-9a-fA-F]{64}$/;
  for (const t of tasks) {
    const norm =
      t.taskId !== undefined && typeof t.statusName === "string" && t.poster && t.worker !== undefined
        ? true
        : false;
    if (!norm) allNormalised = false;
    if (!(STATUS_NAMES as readonly string[]).includes(t.statusName)) allStatusNames = false;
    if (!bytes32.test(t.specHash) || !bytes32.test(t.resultHash)) allHashes = false;
    const amount = t.amount;
    console.log(
      `  #${t.taskId}  ${t.statusName.padEnd(9)}  ${String(amount).padStart(9)} USDC  (${t.amountBaseUnits} base)  ` +
        `poster=${short(t.poster)}  worker=${short(t.worker)}  ` +
        `postedAt=${t.postedAt.slice(0, 19)}Z  deadline=${t.deadline.slice(0, 19)}Z  ` +
        `resultHash=${t.resultHash === "0x" + "0".repeat(64) ? "—" : short(t.resultHash)}`,
    );
  }
  check("every task has taskId + statusName (normalised view)", allNormalised);
  check("every statusName is in STATUS_NAMES", allStatusNames);
  check("every specHash/resultHash is bytes32", allHashes);
  console.log("");

  // 5. read_task agrees with the list
  if (tasks.length > 0) {
    const newest = tasks.reduce((a, b) => (BigInt(a.taskId) >= BigInt(b.taskId) ? a : b));
    const one = await call(set, "sic_read_task", { taskId: newest.taskId });
    const t = one.task ?? one;
    check(
      `sic_read_task(#${newest.taskId}) agrees with sic_list_tasks`,
      String(t.statusName) === String(newest.statusName) && String(t.poster).toLowerCase() === String(newest.poster).toLowerCase(),
      `statusName=${t.statusName} poster=${short(t.poster)}`,
    );
    const q = await call(set, "sic_quote", { amountUsdc: "25" });
    console.log("");
    console.log(`-- sic_quote(25 USDC) -- fee=${q.fee}  workerNet=${q.workerNet}  (${cfg.feeBps} bps)`);
    check("quote of 25 USDC nets 24.875 at 50 bps", String(q.workerNet).startsWith("24.875"));
  } else {
    console.log("(no tasks on chain yet — list/read shape still exercised via sic_config)");
  }

  console.log("");
  const failed = checks.filter(([, ok]) => !ok);
  console.log(`RESULT: ${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) {
    for (const [name, , detail] of failed) console.log(`  FAILED: ${name}${detail ? " — " + detail : ""}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("mainnet read-only check failed:", e?.shortMessage ?? e?.message ?? e);
  process.exit(1);
});
