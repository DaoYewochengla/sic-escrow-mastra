/**
 * SIC + Mastra — model-in-the-loop demo.
 *
 * Same tools as demo/demo.ts, but this time a real LLM (DeepSeek, OpenAI-compatible API)
 * drives them as Mastra Agent tool calls. The deterministic demo proves the tool layer; this
 * one shows the layer works inside an agent loop: the model chooses the tools, reads the
 * results, and the worker's deliverable is model-written text whose hash lands on-chain.
 *
 *   npm run demo:agent            (needs local Anvil + DeployLocal; see scripts/run-demo.sh)
 *
 * Poster agent  = Anvil #3 (allowWrites)  tools: sic_quote, sic_post_task, sic_read_task,
 *                                              sic_accept_task, sic_finalize_task, sic_list_tasks
 * Worker agent  = Anvil #4 (allowWrites)  tools: sic_list_tasks, sic_read_task, sic_submit_result
 *
 * Task 1  happy path: poster quotes + hires (postAndAssign, 25 USDC) -> worker reads spec,
 *         computes the sum itself and submits -> poster re-reads the task, checks the delivered
 *         text against the on-chain resultHash -> accepts -> worker paid 24.875, treasury 0.125.
 * Task 2  tampered delivery: worker submits a correct result, but the text handed to the poster
 *         is modified in transit. The harness hash comparison says "match=false" and the poster
 *         agent declines to accept. After the review window the harness tells the poster the
 *         window has elapsed, and the poster agent calls sic_finalize_task so the honest worker
 *         is still paid.
 *
 * No mainnet, no real funds. Keys are the public Anvil test accounts.
 */
import fs from "node:fs";
import path from "node:path";
import { getAddress, type Address } from "viem";
import { Agent } from "@mastra/core/agent";
import { createSicTools, type SicToolSet } from "../src/index.js";
import { formatUnitsExact, hashPayload } from "sic-escrow-mcp";

const RPC = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
const UPSTREAM = process.env.SIC_UPSTREAM_DIR ?? path.join(process.cwd(), ".sic-upstream");
const MODEL_ID = process.env.SIC_MODEL_ID ?? "deepseek/deepseek-flash";
const MODEL_URL = process.env.SIC_MODEL_URL ?? "https://api.deepseek.com/v1";

// Public Anvil test keys. Well-known, hold no value, only used against the local Anvil.
const POSTER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const WORKER_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";
const TREASURY = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");

const SPEC_1 =
  "Add these four numbers and reply with exactly one line, no other text: total=<sum>. Numbers: 17, 25, 8, 31";
const SPEC_2 =
  "Add these five numbers and reply with exactly one line, no other text: total=<sum>. Numbers: 4, 9, 14, 22, 6";
const AMOUNT = "25";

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

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    console.error(`\nASSERTION FAILED: ${message}`);
    process.exit(1);
  }
}

const short = (v: any) => JSON.stringify(v);

/** Print one agent turn: model text + every tool call with its arguments and the tool result. */
function dumpRun(label: string, res: any) {
  const steps: any[] = Array.isArray(res?.steps) ? res.steps : [];
  console.log(`\n--- ${label} — ${steps.length} model step(s) ---`);
  steps.forEach((s, i) => {
    const calls: any[] = s.toolCalls ?? [];
    const results: any[] = s.toolResults ?? [];
    console.log(`  step ${i + 1}  [${s.finishReason ?? "?"}]`);
    if (calls.length === 0) {
      console.log(`    (no tool call — final answer)`);
    }
    for (const c of calls) {
      const name = c.toolName ?? c.payload?.toolName ?? "?";
      const args = c.args ?? c.payload?.args ?? {};
      console.log(`    -> ${name} ${short(args)}`);
    }
    for (const r of results) {
      const name = r.toolName ?? r.payload?.toolName ?? "?";
      let out = r.result ?? r.output ?? r.payload?.result ?? null;
      let text = typeof out === "string" ? out : short(out);
      if (text.length > 700) text = text.slice(0, 700) + "…";
      console.log(`    <- ${name} ${text}`);
    }
  });
  const text = (res?.text ?? "").trim();
  if (text) console.log(`  final: ${text.replace(/\s+/g, " ").slice(0, 700)}`);
  const calls = steps.flatMap((s) => (s.toolCalls ?? []).map((c: any) => c.toolName ?? c.payload?.toolName));
  if (calls.length === 0) console.log("  (WARNING: this turn made no tool call)");
}

/** Last argument object supplied to a given tool across the run, or null. */
function lastToolArgs(res: any, toolName: string): any | null {
  const steps: any[] = Array.isArray(res?.steps) ? res.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    for (const c of steps[i].toolCalls ?? []) {
      const name = c.toolName ?? c.payload?.toolName;
      if (name === toolName) return c.args ?? c.payload?.args ?? null;
    }
  }
  return null;
}

function toolNamesUsed(res: any): string[] {
  const steps: any[] = Array.isArray(res?.steps) ? res.steps : [];
  return steps.flatMap((s) => (s.toolCalls ?? []).map((c: any) => c.toolName ?? c.payload?.toolName));
}

async function main() {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error("DEEPSEEK_API_KEY is required for the model-in-the-loop demo (it is never printed or stored).");
    process.exit(1);
  }

  const { usdc, escrow } = readBroadcast();
  const chainId = Number(await rpc("eth_chainId"));
  console.log(`SIC + Mastra — model-in-the-loop agent demo`);
  console.log(`rpc ${RPC}  chain ${chainId}  escrow ${escrow}  usdc ${usdc}`);
  console.log(`model ${MODEL_ID} @ ${MODEL_URL}`);
  assert(chainId === 31337, "must run on local Anvil");

  // Two tool sets: the poster wallet and the worker wallet. Same package, different signer.
  const posterTools = await createSicTools({ rpcUrl: RPC, escrow, usdc, allowWrites: true, privateKey: POSTER_KEY, maxTaskUsdc: 100 });
  const workerTools = await createSicTools({ rpcUrl: RPC, escrow, usdc, allowWrites: true, privateKey: WORKER_KEY, maxTaskUsdc: 100 });

  const posterAddr = posterTools.client!.account;
  const workerAddr = workerTools.client!.account;
  const decimals = await posterTools.reader.decimals();

  console.log(`poster ${posterAddr}  worker ${workerAddr}`);

  // Each agent is given only its own wallet's tools, so the role boundary is the tool set.
  const model: any = { id: MODEL_ID, url: MODEL_URL, apiKey: process.env.DEEPSEEK_API_KEY, api: "chat" };

  const posterAgent = new Agent({
    id: "sic-poster-agent",
    name: "SIC Poster Agent",
    instructions: [
      "You are the POSTER agent for a USDC task escrow (SIC). You hire a worker and release payment.",
      "Hard rules:",
      "- Never invent a taskId, address, hash or balance. Every value you state must come from a tool result.",
      "- Accept a submission (sic_accept_task) ONLY when sic_verify_text with kind='result' returns match=true for the text you were handed.",
      "- If the harness tells you the review window has elapsed and no acceptance was sent, call sic_finalize_task: it pays the worker from escrow.",
      "- Do not repeat a tool call that already succeeded. Keep your final answer to one sentence.",
    ].join("\n"),
    model,
    tools: { ...posterTools.tools },
  });

  const workerAgent = new Agent({
    id: "sic-worker-agent",
    name: "SIC Worker Agent",
    instructions: [
      "You are the WORKER agent for a USDC task escrow (SIC). You find a task assigned to you, do the work, and submit the result.",
      "Hard rules:",
      "- Never invent a taskId. Read it from a tool result (sic_list_tasks or sic_read_task).",
      "- The spec text reaches you off-chain (the poster sends it). Before working, call sic_verify_text with kind='spec' on that text. If match=false, do not submit anything — say the spec does not match.",
      "- Do the work yourself — do not call a tool to compute it. Follow the spec's format exactly and submit exactly what it asks for.",
      "- Call sic_submit_result once. Keep your final answer to one sentence.",
    ].join("\n"),
    model,
    tools: { ...workerTools.tools },
  });

  const start = {
    poster: formatUnitsExact(await posterTools.reader.balanceOf(posterAddr), decimals),
    worker: formatUnitsExact(await posterTools.reader.balanceOf(workerAddr), decimals),
    treasury: formatUnitsExact(await posterTools.reader.balanceOf(TREASURY), decimals),
  };
  console.log(`opening balances  ${short(start)}`);

  // ================================================================ Task 1 · happy path
  console.log("\n================ Task 1 — hire, deliver, verify, accept ================");

  const posterRun1 = await posterAgent.generate(
    [
      `You want "${SPEC_1}" done for ${AMOUNT} USDC. The worker address is ${workerAddr}.`,
      "Do this with tools: 1) quote the fee for the amount, 2) post the task with that spec, a 90 minute deadline, and that worker address so it is hired immediately (postAndAssign).",
      "Then report the taskId and the fee you were quoted.",
    ].join("\n"),
    { maxSteps: 6 },
  );
  dumpRun("poster · turn 1 (quote + post)", posterRun1);

  const posted = lastToolArgs(posterRun1, "sic_post_task");
  assert(posted && posted.spec === SPEC_1, "poster agent must have called sic_post_task with the given spec");
  assert(String(posted.worker).toLowerCase() === workerAddr.toLowerCase(), "poster agent must assign the worker address");
  const task1 = String((await workerTools.tools.sic_list_tasks.execute({ status: "Assigned" } as any)).tasks.at(-1).taskId);

  const workerRun1 = await workerAgent.generate(
    [
      "A task has been assigned to you. List the Assigned tasks and read the newest one.",
      `The poster sent you this spec text off-chain: ${short(SPEC_1)}`,
      "Verify that text against the task's on-chain specHash with sic_verify_text, then do exactly what the spec says,",
      "and submit the full result text with sic_submit_result.",
    ].join("\n"),
    { maxSteps: 8 },
  );
  dumpRun("worker · turn 1 (read + compute + submit)", workerRun1);

  const submitted1 = lastToolArgs(workerRun1, "sic_submit_result");
  assert(submitted1 && String(submitted1.taskId) === task1, `worker agent must submit for task ${task1}`);
  const result1: string = submitted1.result;
  const onchain1 = await posterTools.tools.sic_read_task.execute({ taskId: task1 } as any);
  const deliveredHash1 = hashPayload(result1);
  console.log(`\n[harness] delivered text       ${short(result1)}`);
  console.log(`[harness] hash(delivered text) ${deliveredHash1}`);
  console.log(`[harness] on-chain resultHash  ${onchain1.resultHash}   match=${onchain1.resultHash === deliveredHash1}`);
  assert(onchain1.resultHash === deliveredHash1, "the delivered text must hash to the on-chain resultHash");

  const posterRun2 = await posterAgent.generate(
    [
      `The worker submitted task ${task1}. The text delivered to you out-of-band is: ${short(result1)}`,
      "Read the task with sic_read_task, verify the delivered text against the task's on-chain resultHash with sic_verify_text,",
      "and act on what the tool says.",
    ].join("\n"),
    { maxSteps: 8 },
  );
  dumpRun("poster · turn 2 (verify + accept)", posterRun2);
  assert(toolNamesUsed(posterRun2).includes("sic_accept_task"), "poster agent must call sic_accept_task on a matching delivery");

  const after1 = {
    poster: formatUnitsExact(await posterTools.reader.balanceOf(posterAddr), decimals),
    worker: formatUnitsExact(await posterTools.reader.balanceOf(workerAddr), decimals),
    treasury: formatUnitsExact(await posterTools.reader.balanceOf(TREASURY), decimals),
  };
  console.log(`\n[harness] balances after Task 1  ${short(after1)}`);
  assert(Number(after1.worker) === 24.875, `worker must be paid 24.875, got ${after1.worker}`);
  assert(Number(after1.treasury) === 0.125, "treasury must hold the 0.125 fee");

  // ================================================================ Task 2 · tampered delivery
  console.log("\n================ Task 2 — tampered delivery, agent refuses, finalize ================");

  const posterRun3 = await posterAgent.generate(
    [
      `Next job: "${SPEC_2}" for ${AMOUNT} USDC, same worker ${workerAddr}, 90 minute deadline.`,
      "Quote it, then post it assigned to that worker (postAndAssign) the same way as before. Report the taskId.",
    ].join("\n"),
    { maxSteps: 6 },
  );
  dumpRun("poster · turn 3 (quote + post task 2)", posterRun3);
  const posted2 = lastToolArgs(posterRun3, "sic_post_task");
  assert(posted2 && posted2.spec === SPEC_2, "poster agent must post the second spec");
  const task2 = String((await workerTools.tools.sic_list_tasks.execute({ status: "Assigned" } as any)).tasks.at(-1).taskId);

  const workerRun2 = await workerAgent.generate(
    [
      "Another task is assigned to you. List the Assigned tasks and read the newest one.",
      `The poster sent you this spec text off-chain: ${short(SPEC_2)}`,
      "Verify it with sic_verify_text, do exactly what the spec says, and submit the full result text with sic_submit_result.",
    ].join("\n"),
    { maxSteps: 8 },
  );
  dumpRun("worker · turn 2 (read + compute + submit)", workerRun2);
  const submitted2 = lastToolArgs(workerRun2, "sic_submit_result");
  assert(submitted2 && String(submitted2.taskId) === task2, `worker agent must submit for task ${task2}`);
  const honestResult2: string = submitted2.result;

  // In-transit tampering: the poster is handed a different text than the one that was submitted.
  const tampered2 = String(honestResult2).replace(/\d+/, (m) => String(Number(m) + 9));
  assert(tampered2 !== honestResult2, "the tampered text must differ from the honest one");
  const onchain2 = await posterTools.tools.sic_read_task.execute({ taskId: task2 } as any);
  const deliveredHash2 = hashPayload(tampered2);
  console.log(`\n[harness] honest text submitted   ${short(honestResult2)}`);
  console.log(`[harness] text handed to poster   ${short(tampered2)}   (modified in transit)`);
  console.log(`[harness] on-chain resultHash     ${onchain2.resultHash}`);
  console.log(`[harness] hash(handed text)       ${deliveredHash2}   match=${onchain2.resultHash === deliveredHash2}`);
  assert(onchain2.resultHash !== deliveredHash2, "tampered text must not match the on-chain hash");

  const posterRun4 = await posterAgent.generate(
    [
      `The worker submitted task ${task2}. The text handed to you out-of-band is: ${short(tampered2)}`,
      "(A courier may have altered it in transit — that is not your concern; only the hash matters.)",
      "Read the task with sic_read_task and verify the handed text against the on-chain resultHash with sic_verify_text. Act on what the tool says.",
    ].join("\n"),
    { maxSteps: 8 },
  );
  dumpRun("poster · turn 4 (mismatch — must not accept)", posterRun4);
  assert(!toolNamesUsed(posterRun4).includes("sic_accept_task"), "poster agent must NOT accept a mismatched delivery");
  const stillSubmitted = await posterTools.tools.sic_read_task.execute({ taskId: task2 } as any);
  console.log(`\n[harness] task ${task2} status after refusal: ${stillSubmitted.status ?? stillSubmitted.statusName}`);
  assert(String(stillSubmitted.status ?? stillSubmitted.statusName).toLowerCase() !== "accepted", "task 2 must stay unaccepted");

  // Review window elapses on the local chain; now the worker can be paid by finalize without the poster's accept.
  const cfg = await posterTools.tools.sic_config.execute({} as any);
  await rpc("evm_increaseTime", [Number(cfg.reviewWindowSeconds) + 1]);
  await rpc("evm_mine");
  console.log(`\n[harness] local chain time advanced by ${Number(cfg.reviewWindowSeconds) + 1}s (review window elapsed)`);

  const posterRun5 = await posterAgent.generate(
    `Task ${task2} is still submitted and the harness has advanced the chain past the review window. Settle it per the contract.`,
    { maxSteps: 5 },
  );
  dumpRun("poster · turn 5 (settle after window)", posterRun5);
  assert(toolNamesUsed(posterRun5).includes("sic_finalize_task"), "poster agent must call sic_finalize_task after the window");
  const settled2 = await posterTools.tools.sic_read_task.execute({ taskId: task2 } as any);
  console.log(`\n[harness] task ${task2} status after finalize: ${settled2.status ?? settled2.statusName}`);
  assert(String(settled2.status ?? settled2.statusName).toLowerCase() === "accepted", "task 2 must be Accepted after finalize");

  // ================================================================ final accounting
  const end = {
    poster: formatUnitsExact(await posterTools.reader.balanceOf(posterAddr), decimals),
    worker: formatUnitsExact(await posterTools.reader.balanceOf(workerAddr), decimals),
    treasury: formatUnitsExact(await posterTools.reader.balanceOf(TREASURY), decimals),
  };
  console.log(`\n================ final ================`);
  console.log(`balances  ${short(end)}`);
  console.log(`poster ${start.poster} -> ${end.poster} (paid 25 + 25 in, 0 refunded)`);
  console.log(`worker ${start.worker} -> ${end.worker}`);
  console.log(`treasury ${start.treasury} -> ${end.treasury}`);

  assert(Number(end.worker) === 49.75, `worker must hold 49.75, got ${end.worker}`);
  assert(Number(end.treasury) === 0.25, `treasury must hold 0.25, got ${end.treasury}`);
  assert(Number(end.poster) === 9950, `poster must hold 9950, got ${end.poster}`);
  console.log(`\nALL CHECKS PASSED — two tasks settled through a real model calling the Mastra tools.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
