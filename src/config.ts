/**
 * Configuration for the SIC Mastra tools.
 *
 * Safe by default:
 *  - nothing is implied: rpcUrl / escrow / usdc must be passed or set in the environment;
 *  - writes are off unless `allowWrites: true` is passed explicitly as a boolean;
 *  - Base mainnet (chain id 8453) is refused unless `mainnet: true` is passed AND
 *    the process environment has SIC_MAINNET=true (the SDK enforces the same gate).
 *  - the private key comes from `privateKey` (normally process.env.SIC_PRIVATE_KEY)
 *    and is never logged by this package.
 */
export const MAINNET_CHAIN_ID = 8453;

export type SicToolsConfig = {
  rpcUrl?: string;
  escrow?: string;
  usdc?: string;
  /** Register the write tools. Must be literally `true`. Default: false (read-only). */
  allowWrites?: boolean;
  /** Allow Base mainnet (8453). Still requires SIC_MAINNET=true in the environment. */
  mainnet?: boolean;
  /** Per-task ceiling in whole USDC, enforced in the tool layer. Default: 5. */
  maxTaskUsdc?: number;
  /** Signer key. Read from process.env.SIC_PRIVATE_KEY when omitted. Never printed. */
  privateKey?: string;
};

export type ResolvedSicConfig = {
  rpcUrl: string;
  escrow: string;
  usdc: string;
  allowWrites: boolean;
  mainnet: boolean;
  maxTaskUsdc: number;
  privateKey?: string;
};

function envString(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

function envFlag(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export function resolveConfig(config: SicToolsConfig = {}): ResolvedSicConfig {
  const rpcUrl = config.rpcUrl ?? envString("SIC_RPC_URL");
  const escrow = config.escrow ?? envString("SIC_ESCROW_ADDRESS");
  const usdc = config.usdc ?? envString("SIC_USDC_ADDRESS");

  if (!rpcUrl) throw new Error("SIC tools need an rpcUrl (or SIC_RPC_URL).");
  if (!escrow) throw new Error("SIC tools need an escrow address (or SIC_ESCROW_ADDRESS).");
  if (!usdc) throw new Error("SIC tools need a USDC address (or SIC_USDC_ADDRESS).");

  const allowWrites = config.allowWrites === true;
  const mainnet = config.mainnet === true;

  if (mainnet && process.env.SIC_MAINNET?.trim().toLowerCase() !== "true") {
    throw new Error(
      "Refusing Base mainnet: pass mainnet: true AND set SIC_MAINNET=true in the environment. " +
        "This build is unaudited; test on local Anvil or Base Sepolia first.",
    );
  }

  const maxTaskUsdc = config.maxTaskUsdc ?? Number(envString("SIC_MAX_TASK_USDC") ?? "5");
  if (!Number.isFinite(maxTaskUsdc) || maxTaskUsdc <= 0) {
    throw new Error(`maxTaskUsdc must be a positive number, got ${String(config.maxTaskUsdc)}.`);
  }

  const privateKey = config.privateKey ?? envString("SIC_PRIVATE_KEY");

  return { rpcUrl, escrow, usdc, allowWrites, mainnet, maxTaskUsdc, privateKey };
}
