/**
 * Mastra tools for SIC, built on the published `sic-escrow-mcp` SDK.
 *
 * Read tools (always registered):  sic_config, sic_quote, sic_list_tasks, sic_read_task
 * Write tools (only when `allowWrites: true`): sic_post_task, sic_claim_task,
 *   sic_submit_result, sic_accept_task, sic_finalize_task, sic_refund_task
 *
 * Every tool returns plain JSON-serialisable data (USDC amounts as decimal strings
 * plus exact base units). A tool never prints or returns the private key.
 */
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { parseUnits } from "viem";
import {
  createSicClient,
  createSicReader,
  formatUnitsExact,
  hashPayload,
  type EscrowConfig,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";
import { resolveConfig, type SicToolsConfig } from "./config.js";

export type SicToolSet = {
  config: ReturnType<typeof resolveConfig>;
  reader: SicReader;
  client?: SicClient;
  /** All registered tools, keyed by tool id. */
  tools: Record<string, any>;
  /** Tool ids that are registered. */
  ids: string[];
  readIds: string[];
  writeIds: string[];
};

const READ_IDS = ["sic_config", "sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_text"] as const;
const WRITE_IDS = [
  "sic_post_task",
  "sic_claim_task",
  "sic_submit_result",
  "sic_accept_task",
  "sic_finalize_task",
  "sic_refund_task",
] as const;

const usdcAmount = z
  .union([z.string(), z.number()])
  .describe('Amount in whole USDC as a decimal string, e.g. "25" or "0.5". Never base units.');

const taskId = z.union([z.string(), z.number()]).describe('Task id, e.g. "3" or 3.');

export async function createSicTools(config: SicToolsConfig = {}): Promise<SicToolSet> {
  const cfg = resolveConfig(config);

  const reader = await createSicReader({ rpcUrl: cfg.rpcUrl, escrow: cfg.escrow as `0x${string}`, usdc: cfg.usdc as `0x${string}` });
  const decimals = await reader.decimals();
  const symbol = await reader.symbol();

  // Writes need both the explicit flag and a key. Without the flag the write tools are
  // not created at all, so an agent cannot call them by name.
  let client: SicClient | undefined;
  if (cfg.allowWrites) {
    if (!cfg.privateKey) {
      throw new Error("allowWrites: true needs a signer key: set SIC_PRIVATE_KEY (dedicated wallet, small balance).");
    }
    client = await createSicClient({
      rpcUrl: cfg.rpcUrl,
      escrow: cfg.escrow as `0x${string}`,
      usdc: cfg.usdc as `0x${string}`,
      privateKey: cfg.privateKey,
    });
  }

  const fmt = (v: bigint) => formatUnitsExact(v, decimals);

  const serializeConfig = (c: EscrowConfig) => ({
    chainId: c.chainId,
    escrow: c.escrow,
    usdc: c.usdc,
    symbol,
    decimals,
    feeBps: c.feeBps,
    maxFeeBps: c.maxFeeBps,
    maxTaskAmount: fmt(c.maxTaskAmount),
    maxTotalEscrowed: fmt(c.maxTotalEscrowed),
    totalEscrowed: fmt(c.totalEscrowed),
    nextTaskId: c.nextTaskId.toString(),
    reviewWindowSeconds: c.reviewWindow.toString(),
    newTasksPaused: c.newTasksPaused,
    mainnetEnabled: c.mainnetEnabled,
    version: c.version,
    feeRecipient: c.feeRecipient,
    arbiter: c.arbiter,
  });

  // Field names are normalized across every tool in this package: the task id is
  // always `taskId` and the lifecycle state is always the *name* (`statusName`).
  // `id` and `status` are kept as aliases so callers written against the upstream
  // `sic_read_task` / `sic_list_tasks` shapes keep working (see upstream #128/#129).
  const serializeTask = (t: TaskView) => ({
    taskId: t.id.toString(),
    statusName: t.statusName,
    id: t.id.toString(),
    status: t.statusName,
    poster: t.poster,
    worker: t.worker,
    amount: fmt(t.amount),
    amountBaseUnits: t.amount.toString(),
    feeBps: t.feeBpsSnapshot,
    deadline: new Date(Number(t.deadline) * 1000).toISOString(),
    postedAt: new Date(Number(t.postedAt) * 1000).toISOString(),
    submittedAt: Number(t.submittedAt) === 0 ? null : new Date(Number(t.submittedAt) * 1000).toISOString(),
    specHash: t.specHash,
    resultHash: t.resultHash,
  });

  const toBaseUnits = (amount: string | number): bigint => {
    const raw = String(amount).trim();
    if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`Not a USDC amount: "${raw}". Use a decimal like "25".`);
    const value = parseUnits(raw, decimals);
    if (value <= 0n) throw new Error("Amount must be greater than zero.");
    return value;
  };

  const guardAmount = (value: bigint): string | null => {
    const cap = parseUnits(String(cfg.maxTaskUsdc), decimals);
    if (value > cap) {
      return `Amount ${fmt(value)} exceeds the tool ceiling of ${fmt(cap)} ${symbol} (maxTaskUsdc).`;
    }
    return null;
  };

  const parseId = (value: string | number): bigint => {
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) throw new Error(`Not a task id: "${raw}".`);
    return BigInt(raw);
  };

  const tools: Record<string, any> = {};

  // ---------------------------------------------------------------- read tools

  tools.sic_config = createTool({
    id: "sic_config",
    description:
      "Read the SIC escrow configuration: chain id, fees, per-task and TVL caps, review window, whether new tasks are paused. Read-only.",
    inputSchema: z.object({}),
    execute: async () => serializeConfig(await reader.readConfig()),
  });

  tools.sic_quote = createTool({
    id: "sic_quote",
    description:
      "Quote the SIC protocol fee and the worker's net payout for a task amount in USDC. Read-only; locks nothing.",
    inputSchema: z.object({ amountUsdc: usdcAmount }),
    execute: async ({ amountUsdc }) => {
      const amount = toBaseUnits(amountUsdc);
      const { fee, workerNet } = await reader.quoteFee(amount);
      return {
        amount: fmt(amount),
        fee: fmt(fee),
        workerNet: fmt(workerNet),
        amountBaseUnits: amount.toString(),
        feeBaseUnits: fee.toString(),
        workerNetBaseUnits: workerNet.toString(),
        symbol,
      };
    },
  });

  tools.sic_list_tasks = createTool({
    id: "sic_list_tasks",
    description:
      "List every task in the SIC escrow with id, status, poster, worker, amount, deadline. Read-only.",
    inputSchema: z.object({ status: z.string().optional().describe('Optional filter, e.g. "Open" or "Submitted".') }),
    execute: async ({ status }) => {
      const all = (await reader.listTasks()).map(serializeTask);
      const tasks = status ? all.filter((t) => t.status.toLowerCase() === status.toLowerCase()) : all;
      return { count: tasks.length, tasks };
    },
  });

  tools.sic_read_task = createTool({
    id: "sic_read_task",
    description:
      "Read one SIC task by id: status, amounts, parties, specHash, resultHash, deadline. Read-only.",
    inputSchema: z.object({ taskId }),
    execute: async ({ taskId: id }) => serializeTask(await reader.readTask(parseId(id))),
  });

  tools.sic_verify_text = createTool({
    id: "sic_verify_text",
    description:
      "Check whether a piece of off-chain text is the one a task committed on-chain. Recomputes the hash of the text and compares it with specHash (kind='spec') or resultHash (kind='result'). Read-only; nothing is sent or stored. Use it before doing work on a spec you received out-of-band, and before accepting a delivery.",
    inputSchema: z.object({
      taskId,
      text: z.string().min(1).describe("The off-chain text you received: the task spec, or the delivered result."),
      kind: z.enum(["spec", "result"]).default("result").describe("Which on-chain commitment to check against."),
    }),
    execute: async ({ taskId: id, text, kind }) => {
      const t = await reader.readTask(parseId(id));
      const onchainHash = kind === "spec" ? t.specHash : t.resultHash;
      const textHash = hashPayload(text);
      return { taskId: t.id.toString(), kind, onchainHash, textHash, match: onchainHash === textHash };
    },
  });

  // --------------------------------------------------------------- write tools

  if (cfg.allowWrites && client) {
    const signer = client;
    const me = signer.account;

    tools.sic_post_task = createTool({
      id: "sic_post_task",
      description:
        "Post a new SIC task and lock USDC in escrow. If `worker` is given the hire is atomic (postAndAssign) so nobody can claim it first. Requires allowWrites.",
      inputSchema: z.object({
        amountUsdc: usdcAmount,
        spec: z.string().min(1).describe("Task specification text. Only its hash is stored on-chain."),
        deadlineMinutes: z.number().int().min(1).max(60 * 24 * 60).default(60).describe("Deadline, minutes from now."),
        worker: z.string().optional().describe("Optional worker address to assign immediately (postAndAssign)."),
      }),
      execute: async ({ amountUsdc, spec, deadlineMinutes, worker }) => {
        const amount = toBaseUnits(amountUsdc);
        const denied = guardAmount(amount);
        if (denied) return { ok: false, error: denied };
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineMinutes * 60);
        const specHash = hashPayload(spec);
        const result = worker
          ? await signer.postAndAssign(amount, deadline, spec, worker as `0x${string}`)
          : await signer.postTask(amount, deadline, spec);
        return {
          ok: true,
          taskId: result.taskId.toString(),
          txHash: result.hash,
          poster: me,
          amount: fmt(amount),
          worker: worker ?? null,
          specHash,
          deadline: new Date(Number(deadline) * 1000).toISOString(),
        };
      },
    });

    tools.sic_claim_task = createTool({
      id: "sic_claim_task",
      description: "Claim an open SIC task as the worker. Requires allowWrites.",
      inputSchema: z.object({ taskId }),
      execute: async ({ taskId: id }) => {
        const task = parseId(id);
        const tx = await signer.claimTask(task);
        return { ok: true, taskId: task.toString(), txHash: tx.hash, status: (await signer.readTask(task)).statusName };
      },
    });

    tools.sic_submit_result = createTool({
      id: "sic_submit_result",
      description:
        "Submit the work result for a claimed task. Only the result's hash is stored on-chain; the text stays off-chain. Requires allowWrites.",
      inputSchema: z.object({
        taskId,
        result: z.string().min(1).describe("Full result text. Its hash is stored on-chain."),
      }),
      execute: async ({ taskId: id, result }) => {
        const task = parseId(id);
        const tx = await signer.submitResult(task, result);
        return { ok: true, taskId: task.toString(), txHash: tx.hash, resultHash: hashPayload(result), status: (await signer.readTask(task)).statusName };
      },
    });

    tools.sic_accept_task = createTool({
      id: "sic_accept_task",
      description:
        "Accept a submitted task as the poster. This releases the USDC to the worker minus the protocol fee. Only the poster can call it. Requires allowWrites.",
      inputSchema: z.object({ taskId }),
      execute: async ({ taskId: id }) => {
        const task = parseId(id);
        const tx = await signer.acceptTask(task);
        return { ok: true, taskId: task.toString(), txHash: tx.hash, status: (await signer.readTask(task)).statusName };
      },
    });

    tools.sic_finalize_task = createTool({
      id: "sic_finalize_task",
      description:
        "Settle a task after the review window has passed with no dispute: pays the worker minus the fee. Can be called by anyone. Requires allowWrites.",
      inputSchema: z.object({ taskId }),
      execute: async ({ taskId: id }) => {
        const task = parseId(id);
        const tx = await signer.finalizeTask(task);
        return { ok: true, taskId: task.toString(), txHash: tx.hash, status: (await signer.readTask(task)).statusName };
      },
    });

    tools.sic_refund_task = createTool({
      id: "sic_refund_task",
      description: "Refund a task's escrow to the poster (only when the contract allows it: expired with no submission). Requires allowWrites.",
      inputSchema: z.object({ taskId }),
      execute: async ({ taskId: id }) => {
        const task = parseId(id);
        const tx = await signer.refundTask(task);
        return { ok: true, taskId: task.toString(), txHash: tx.hash, status: (await signer.readTask(task)).statusName };
      },
    });
  }

  const writeIds = cfg.allowWrites ? [...WRITE_IDS] : [];
  const readIds = [...READ_IDS];
  return {
    config: cfg,
    reader,
    client,
    tools,
    ids: [...readIds, ...writeIds],
    readIds,
    writeIds,
  };
}

export { READ_IDS, WRITE_IDS };
export const SIC_TOOL_IDS = { read: READ_IDS, write: WRITE_IDS };
