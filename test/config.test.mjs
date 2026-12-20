// Config-level safety tests. No chain, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig } from "../src/config.ts";

const base = { rpcUrl: "http://127.0.0.1:18545", escrow: "0x0000000000000000000000000000000000000001", usdc: "0x0000000000000000000000000000000000000002" };

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("defaults: read-only, no mainnet, 5 USDC per-task ceiling", () => {
  withEnv({ SIC_MAINNET: undefined, SIC_MAX_TASK_USDC: undefined }, () => {
    const cfg = resolveConfig(base);
    assert.equal(cfg.allowWrites, false);
    assert.equal(cfg.mainnet, false);
    assert.equal(cfg.maxTaskUsdc, 5);
    assert.equal(cfg.privateKey, undefined);
  });
});

test("missing escrow target is an error, never a default", () => {
  withEnv({ SIC_RPC_URL: undefined, SIC_ESCROW_ADDRESS: undefined, SIC_USDC_ADDRESS: undefined }, () => {
    assert.throws(() => resolveConfig({}), /rpcUrl/);
    assert.throws(() => resolveConfig({ rpcUrl: base.rpcUrl }), /escrow/);
    assert.throws(() => resolveConfig({ rpcUrl: base.rpcUrl, escrow: base.escrow }), /USDC/);
  });
});

test("writes need the literal boolean true (env cannot switch them on)", () => {
  withEnv({ SIC_MAINNET: undefined, SIC_ALLOW_WRITES: "true", SIC_MCP_ALLOW_WRITES: "true" }, () => {
    assert.equal(resolveConfig(base).allowWrites, false);
    assert.equal(resolveConfig({ ...base, allowWrites: "true" }).allowWrites, false);
    assert.equal(resolveConfig({ ...base, allowWrites: true }).allowWrites, true);
  });
});

test("Base mainnet is refused unless mainnet:true AND SIC_MAINNET=true", () => {
  withEnv({ SIC_MAINNET: undefined }, () => {
    assert.throws(() => resolveConfig({ ...base, mainnet: true }), /SIC_MAINNET/);
    assert.equal(resolveConfig({ ...base }).mainnet, false);
  });
  withEnv({ SIC_MAINNET: "false" }, () => {
    assert.throws(() => resolveConfig({ ...base, mainnet: true }), /SIC_MAINNET/);
  });
  withEnv({ SIC_MAINNET: "true" }, () => {
    assert.equal(resolveConfig({ ...base, mainnet: true }).mainnet, true);
    // SIC_MAINNET=true alone does not imply mainnet intent in the config
    assert.equal(resolveConfig({ ...base }).mainnet, false);
  });
});

test("per-task ceiling can be lowered by SIC_MAX_TASK_USDC, never non-positive", () => {
  withEnv({ SIC_MAINNET: undefined, SIC_MAX_TASK_USDC: "1" }, () => {
    assert.equal(resolveConfig(base).maxTaskUsdc, 1);
  });
  withEnv({ SIC_MAINNET: undefined, SIC_MAX_TASK_USDC: "0" }, () => {
    assert.throws(() => resolveConfig(base), /maxTaskUsdc/);
  });
});
