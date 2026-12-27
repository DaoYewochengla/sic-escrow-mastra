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
 * Task D: post open (no worker) -> worker claims -> worker submits -> poster accepts -> worker paid
 * Task E: post open (no worker) -> deadline passes with no submission -> refund -> poster made whole
 * Guard : a worker-side write set cannot call sic_accept_task; a non-poster accept is rejected by the
 *         contract; a tampered result fails the poster's own hash check so no payout is made;
 *         the poster cannot claim its own open task; refund before the deadline and refund of a
 *         Submitted task are both rejected by the contract.
 *
 * All six write tools are exercised: sic_post_task, sic_claim_task, sic_submit_result,
 * sic_accept_task, sic_finalize_task, sic_refund_task.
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
const SPEC_D = "Open task: clean the attached CSV and reply with the total of column C as 'total=<number>'.";
const RESULT_D = "Summary: 4 rows read, cleaned, column C summed. total=42 (open claim)";
const SPEC_E = "Open task nobody picks up (refund path after the deadline).";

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
  assert(readerOnly.ids.length === 5 && readerOnly.writeIds.length === 0, "read-only set must expose exactly 5 read tools");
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

  const vResult = await call(poster, "sic_verify_text", { taskId: taskA, text: RESULT_A, kind: "result" });
  const vTampered = await call(poster, "sic_verify_text", { taskId: taskA, text: RESULT_A.replace("42", "999"), kind: "result" });
  const vSpec = await call(poster, "sic_verify_text", { taskId: taskA, text: SPEC_A, kind: "spec" });
  step("poster · sic_verify_text(1) — honest result, tampered result, spec", { vResult, vTampered, vSpec });
  assert(vResult.match === true && vTampered.match === false && vSpec.match === true, "sic_verify_text must accept the honest texts and reject the tampered one");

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

  // ---------------------------------------------------------------- Task D: open task, claimed by the worker
  const postedD = await call(poster, "sic_post_task", { amountUsdc: AMOUNT, spec: SPEC_D, deadlineMinutes: 60 });
  step("poster · sic_post_task(25, no worker) — open task D", postedD);
  assert(postedD.ok && postedD.taskId === "4" && postedD.worker === null, "task D should be open task id 4 with no worker");
  const taskD: string = postedD.taskId;

  // The poster must not be able to claim its own task (contract: PosterCannotWork).
  let selfClaimError: string | null = null;
  try {
    await call(poster, "sic_claim_task", { taskId: taskD });
    selfClaimError = null;
  } catch (err) {
    selfClaimError = String((err as Error).message ?? err).slice(0, 300);
  }
  step("guard · poster calls sic_claim_task on its own open task (must be refused)", { refused: selfClaimError !== null, error: selfClaimError });
  assert(selfClaimError !== null, "the poster must not be able to claim its own task");

  const openList = await call(worker, "sic_list_tasks", { status: "Open" });
  step("worker · sic_list_tasks(status=Open)", openList);
  assert(openList.tasks.some((t: any) => t.id === taskD), "open task D must be visible to the worker");

  const claimedD = await call(worker, "sic_claim_task", { taskId: taskD });
  step("worker · sic_claim_task(4) — first-come claim", claimedD);
  assert(claimedD.ok && claimedD.status === "Assigned", "task D must be Assigned after the worker claims it");

  const submittedD = await call(worker, "sic_submit_result", { taskId: taskD, result: RESULT_D });
  step("worker · sic_submit_result(4)", submittedD);
  assert(submittedD.status === "Submitted", "task D must be Submitted after the worker submits");

  const readD = await call(poster, "sic_read_task", { taskId: taskD });
  assert(readD.worker.toLowerCase() === workerAddr.toLowerCase(), "the claimer must be recorded as task D's worker");
  assert(readD.resultHash === hashPayload(RESULT_D), "task D resultHash must match the submitted result");

  const acceptedD = await call(poster, "sic_accept_task", { taskId: taskD });
  step("poster · sic_accept_task(4) — releases 24.875 to the claiming worker, 0.125 fee", acceptedD);
  assert(acceptedD.status === "Accepted", "task D must be Accepted after the poster accepts");

  // ---------------------------------------------------------------- Task E: nobody delivers, deadline passes, refund
  const postedE = await call(poster, "sic_post_task", { amountUsdc: "10", spec: SPEC_E, deadlineMinutes: 15 });
  step("poster · sic_post_task(10, no worker, 15 min deadline) — open task E that stays unclaimed", postedE);
  assert(postedE.ok && postedE.taskId === "5" && postedE.worker === null, "task E should be open task id 5");
  const taskE: string = postedE.taskId;

  let earlyRefundError: string | null = null;
  try {
    await call(poster, "sic_refund_task", { taskId: taskE });
    earlyRefundError = null;
  } catch (err) {
    earlyRefundError = String((err as Error).message ?? err).slice(0, 300);
  }
  step("guard · sic_refund_task(5) before the deadline (must be refused: DeadlineNotReached)", { refused: earlyRefundError !== null, error: earlyRefundError });
  assert(earlyRefundError !== null, "a refund before the deadline must be rejected");

  const reviewWindow = BigInt(config.reviewWindowSeconds);
  await rpc("evm_increaseTime", [Number(reviewWindow) + 1]);
  await rpc("evm_mine");
  step("anvil · review window elapsed (covers task B's review window and task E's 15 min deadline)", { evm_increaseTime: Number(reviewWindow) + 1, note: "local chain only" });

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

  // A task with a Submitted result cannot be refunded: only Open/Assigned tasks past their deadline are.
  let refundSubmittedError: string | null = null;
  try {
    await call(poster, "sic_refund_task", { taskId: taskC });
    refundSubmittedError = null;
  } catch (err) {
    refundSubmittedError = String((err as Error).message ?? err).slice(0, 300);
  }
  step("guard · sic_refund_task(3) on a Submitted task (must be refused: NotRefundable)", { refused: refundSubmittedError !== null, error: refundSubmittedError });
  assert(refundSubmittedError !== null, "a Submitted task must not be refundable");

  // Task E: 15 min deadline is long past on the local chain, nobody submitted -> full refund, no fee.
  const refundedE = await call(poster, "sic_refund_task", { taskId: taskE });
  step("poster · sic_refund_task(5) — deadline passed with no submission, 10 USDC returned", refundedE);
  assert(refundedE.ok && refundedE.status === "Refunded", "task E must be Refunded");
  const readE = await call(poster, "sic_read_task", { taskId: taskE });
  step("poster · sic_read_task(5) after refund", readE);
  assert(readE.status === "Refunded" && Number(readE.amount) === 0, "task E must be Refunded with amount cleared");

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
  step("Final balances and deltas (USDC)", {
    end, delta,
    note: "five tasks posted: A (accept), B (finalize), D (claim + accept) paid out; E refunded in full after its deadline; C left Submitted after the refused accept",
  });

  const cfgNow = await call(poster, "sic_config");
  const escrowed = Number(cfgNow.totalEscrowed);
  const sum = Number(delta.poster) + Number(delta.worker) + Number(delta.treasury) + escrowed;
  step("Conservation check (poster delta + worker delta + treasury delta + still escrowed)", {
    posterDelta: delta.poster, workerDelta: delta.worker, treasuryDelta: delta.treasury, stillEscrowed: escrowed, sum,
  });
  assert(Math.abs(sum) < 1e-9, `USDC must be conserved, delta sum including escrow was ${sum}`);
  assert(escrowed === 25, `task C's 25 USDC must still be in escrow, got ${escrowed}`);
  assert(Number(end.poster) === 9900, `poster should end at 9900 (E fully refunded), got ${end.poster}`);
  assert(Math.abs(delta.worker - 74.625) < 1e-9, `worker should net 3 x 24.875 = 74.625, got ${delta.worker}`);
  assert(Math.abs(delta.treasury - 0.375) < 1e-9, `treasury should hold 3 x 0.125 = 0.375, got ${delta.treasury}`);
  assert(delta.poster === -100, `poster delta should be -100 (4 x 25, E refunded), got ${delta.poster}`);

  console.log("\nALL CHECKS PASSED");
}

main().catch((err) => {
  console.error(`\nDEMO FAILED: ${err?.stack ?? err}`);
  process.exit(1);
});
