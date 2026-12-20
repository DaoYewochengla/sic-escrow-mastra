/**
 * Two-agent SIC demo driven through the Mastra tools (no model key needed).
 *
 *   npm run demo            (needs local Anvil + a DeployLocal run; see scripts/run-demo.sh)
 *
 * Poster  = Anvil account #3 (funded with mock USDC by script/DeployLocal.s.sol)
 * Worker  = Anvil account #4
 *
 * Task A: quote -> postAndAssign -> worker submits -> poster re-hashes -> accept  -> worker paid
 * Task B: quote -> postAndAssign -> worker submits -> review window passes -> finalize -> worker paid
 * Guard : a worker-side write set cannot call sic_accept_task; a non-poster accept is rejected by the
 *         contract; a tampered result fails the poster's own hash check so no payout is made.
 */
import fs from "node:fs";
import path from "node:path";
import { getAddress, type Address } from "viem";
import { createSicTools, type SicToolSet } from "../src/index.js";
import { formatUnitsExact, hashPayload } from "sic-escrow-mcp";

const RPC = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const UPSTREAM = process.env.SIC_UPSTREAM_DIR ?? path.join(process.cwd(), ".sic-upstream");

// Public Anvil test keys. Well-known, hold no value, only used against the local Anvil started by run-demo.sh.
const POSTER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const WORKER_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";
const TREASURY = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");

const AMOUNT = "25";
const SPEC_A = "Summarise the attached CSV extract and reply with the total of column C as 'total=<number>'.";
const RESULT_A = "Summary: 4 rows read, column C summed. total=42";
const SPEC_B = "Same as task A, second run (finalize path).";
const RESULT_B = "Summary: 4 rows read, column C summed. total=42 (run 2)";

function readBroadcast(): { escrow: Address; usdc: Address } {
  const p = path.join(UPSTREAM, "broadcast", "DeployLocal.s.sol", "31337", "run-latest.json");
  if (!fs.existsSync(p)) throw new Error(`No local deploy broadcast at ${p}. Run scripts/run-demo.sh (it deploys first).`);
  const json = JSON.parse(fs.readFileSync(p, "utf8"));
  const creates: any[] = json.transactions.filter((t: any) => t.transactionType === "CREATE");
  const usdc = creates.find((t) => t.contractName === "MockUSDC")?.contractAddress;
  const escrow = creates.find((t) => t.contractName === "SICEscrow")?.contractAddress;
  if (!usdc || !escrow) throw new Error("DeployLocal broadcast has no MockUSDC/SICEscrow create.");
  return { usdc: getAddress(usdc), escrow: getAddress(escrow) };
}

function rpc(method: string, params: unknown[] = []): Promise<any> {
  return fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
    .then((r) => r.json() as Promise<any>)
    .then((j) => {
      if (j.error) throw new Error(`${method} failed: ${JSON.stringify(j.error)}`);
      return j.result;
    });
}

let n = 0;
function step(title: string, data: unknown) {
  n += 1;
  console.log(`\n[${String(n).padStart(2, "0")}] ${title}`);
  console.log(JSON.stringify(data, null, 2).replace(/^/gm, "     "));
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    console.error(`\nASSERTION FAILED: ${message}`);
    process.exit(1);
  }
}

const call = (set: SicToolSet, id: string, input: Record<string, unknown> = {}) => set.tools[id].execute(input);

async function usdcBalance(reader: SicToolSet["reader"], who: Address, decimals: number) {
  return formatUnitsExact(await reader.balanceOf(who), decimals);
}

async function main() {
  const { usdc, escrow } = readBroadcast();
  const chainId = await rpc("eth_chainId");
  console.log(`SIC + Mastra two-agent demo`);
  console.log(`rpc ${RPC}  chain ${Number(chainId)}`);
  console.log(`escrow ${escrow}  usdc ${usdc}`);

  const poster = await createSicTools({ rpcUrl: RPC, escrow, usdc, allowWrites: true, privateKey: POSTER_KEY, maxTaskUsdc: 100 });
  const worker = await createSicTools({ rpcUrl: RPC, escrow, usdc, allowWrites: true, privateKey: WORKER_KEY, maxTaskUsdc: 100 });
  const readerOnly = await createSicTools({ rpcUrl: RPC, escrow, usdc });

  const decimals = await poster.reader.decimals();
  const symbol = await poster.reader.symbol();
  const posterAddr = poster.client!.account;
  const workerAddr = worker.client!.account;

  // ---------------------------------------------------------------- setup facts
  step("Registered tool ids (Mastra createTool)", {
    withWrites: poster.ids,
    readOnlyDefault: readerOnly.ids,
  });
  assert(readerOnly.ids.length === 4 && readerOnly.writeIds.length === 0, "read-only set must expose exactly 4 read tools");
  assert(readerOnly.tools.sic_accept_task === undefined, "read-only set must not register write tools");

  const config = await call(poster, "sic_config");
  step("sic_config", config);
  assert(config.chainId === 31337, "demo must run on local Anvil (31337)");

  const start = {
    poster: await usdcBalance(poster.reader, posterAddr, decimals),
    worker: await usdcBalance(worker.reader, workerAddr, decimals),
    treasury: await usdcBalance(worker.reader, TREASURY, decimals),
  };
  step("Opening balances (USDC)", start);

  // ---------------------------------------------------------------- Task A: accept path
  const quote = await call(poster, "sic_quote", { amountUsdc: AMOUNT });
  step("poster · sic_quote(25)", quote);
  assert(Number(quote.fee) === 0.125 && Number(quote.workerNet) === 24.875, "25 USDC at 50 bps must quote 0.125 fee / 24.875 net");

  const postedA = await call(poster, "sic_post_task", { amountUsdc: AMOUNT, spec: SPEC_A, deadlineMinutes: 60, worker: workerAddr });
  step("poster · sic_post_task(25, worker=worker) — postAndAssign", postedA);
  assert(postedA.ok && postedA.taskId === "1", "task A should be task id 1");
  const taskA: string = postedA.taskId;

  const listed = await call(worker, "sic_list_tasks", { status: "Assigned" });
  step("worker · sic_list_tasks(status=Assigned)", listed);

  const readA = await call(worker, "sic_read_task", { taskId: taskA });
  step("worker · sic_read_task(1)", readA);

  const submittedA = await call(worker, "sic_submit_result", { taskId: taskA, result: RESULT_A });
  step("worker · sic_submit_result(1)", submittedA);

  // The poster does not trust text: it re-reads the on-chain resultHash and compares it to its own hash
  // of the result it received out-of-band. A tampered result would not match.
  const afterSubmit = await call(poster, "sic_read_task", { taskId: taskA });
  const expectedA = hashPayload(RESULT_A);
  const tamperedA = hashPayload(RESULT_A.replace("42", "999"));
  step("poster · re-read task 1 and check resultHash", {
    onchainResultHash: afterSubmit.resultHash,
    hashOfReceivedResult: expectedA,
    matches: afterSubmit.resultHash === expectedA,
    hashIfTampered: tamperedA,
    tamperedWouldMatch: afterSubmit.resultHash === tamperedA,
  });
  assert(afterSubmit.resultHash === expectedA && afterSubmit.resultHash !== tamperedA, "poster hash check must pass for the real result and fail for a tampered one");

  const acceptedA = await call(poster, "sic_accept_task", { taskId: taskA });
  step("poster · sic_accept_task(1) — releases 24.875 to worker, 0.125 fee", acceptedA);
  assert(acceptedA.status === "Accepted", "task A must be Accepted after accept");

  const afterAccept = {
    poster: await usdcBalance(poster.reader, posterAddr, decimals),
    worker: await usdcBalance(worker.reader, workerAddr, decimals),
    treasury: await usdcBalance(worker.reader, TREASURY, decimals),
  };
  step("Balances after Task A", afterAccept);
  assert(Number(afterAccept.worker) === 24.875, `worker should hold 24.875 after task A, got ${afterAccept.worker}`);
  assert(Number(afterAccept.treasury) === 0.125, `treasury should hold 0.125, got ${afterAccept.treasury}`);
  assert(Number(afterAccept.poster) === 9975, `poster should hold 9975, got ${afterAccept.poster}`);

  // ---------------------------------------------------------------- Task B: finalize path
  const postedB = await call(poster, "sic_post_task", { amountUsdc: AMOUNT, spec: SPEC_B, deadlineMinutes: 120, worker: workerAddr });
  step("poster · sic_post_task(25, worker=worker) — task B", postedB);
  const taskB: string = postedB.taskId;

  const submittedB = await call(worker, "sic_submit_result", { taskId: taskB, result: RESULT_B });
  step("worker · sic_submit_result(2)", submittedB);

  // Task C is posted before the clock is moved forward, so its deadline is in the future (DeadlineNotFuture otherwise).
  const taskC: string = (await call(poster, "sic_post_task", { amountUsdc: AMOUNT, spec: SPEC_B, deadlineMinutes: 120, worker: workerAddr })).taskId;
  await call(worker, "sic_submit_result", { taskId: taskC, result: RESULT_B });
  step("poster+worker · task C (3) posted and submitted — used for the refused-accept guard", { taskId: taskC });

  const reviewWindow = BigInt(config.reviewWindowSeconds);
  await rpc("evm_increaseTime", [Number(reviewWindow) + 1]);
  await rpc("evm_mine");
  step("anvil · review window elapsed", { evm_increaseTime: Number(reviewWindow) + 1, note: "local chain only" });

  const finalizedB = await call(worker, "sic_finalize_task", { taskId: taskB });
  step("worker · sic_finalize_task(2) — anyone may settle after the window", finalizedB);
  assert(finalizedB.status === "Accepted", "task B must be Accepted after finalize");

  // ---------------------------------------------------------------- guards
  let guardError: string | null = null;
  try {
    await call(worker, "sic_accept_task", { taskId: taskC });
    guardError = null;
  } catch (err) {
    guardError = String((err as Error).message ?? err).slice(0, 300);
  }
  step("guard · worker calls sic_accept_task on its own submission (must be refused)", { refused: guardError !== null, error: guardError });
  assert(guardError !== null, "a non-poster accept must be rejected");

  const taskCCheck = await call(poster, "sic_read_task", { taskId: taskC });
  assert(taskCCheck.status === "Submitted", "task C must still be Submitted after the refused accept");

  const overCap = await call(poster, "sic_post_task", { amountUsdc: "101", spec: "too much", deadlineMinutes: 30 });
  step("guard · tool ceiling (maxTaskUsdc=100)", overCap);
  assert(overCap.ok === false, "an amount over the tool ceiling must be refused without sending a transaction");

  // ---------------------------------------------------------------- final accounting
  const end = {
    poster: await usdcBalance(poster.reader, posterAddr, decimals),
    worker: await usdcBalance(worker.reader, workerAddr, decimals),
    treasury: await usdcBalance(worker.reader, TREASURY, decimals),
  };
  const delta = {
    poster: Number(end.poster) - Number(start.poster),
    worker: Number(end.worker) - Number(start.worker),
    treasury: Number(end.treasury) - Number(start.treasury),
  };
  step("Final balances and deltas (USDC)", { end, delta, note: "three tasks posted: two settled (A accept, B finalize), C left Submitted after the refused accept" });

  const cfgNow = await call(poster, "sic_config");
  const escrowed = Number(cfgNow.totalEscrowed);
  const sum = Number(delta.poster) + Number(delta.worker) + Number(delta.treasury) + escrowed;
  step("Conservation check (poster delta + worker delta + treasury delta + still escrowed)", {
    posterDelta: delta.poster, workerDelta: delta.worker, treasuryDelta: delta.treasury, stillEscrowed: escrowed, sum,
  });
  assert(Math.abs(sum) < 1e-9, `USDC must be conserved, delta sum including escrow was ${sum}`);
  assert(escrowed === 25, `task C's 25 USDC must still be in escrow, got ${escrowed}`);
  assert(delta.worker > 0 && delta.treasury > 0, "worker and treasury must both receive USDC");

  console.log("\nALL CHECKS PASSED");
}

main().catch((err) => {
  console.error(`\nDEMO FAILED: ${err?.stack ?? err}`);
  process.exit(1);
});
