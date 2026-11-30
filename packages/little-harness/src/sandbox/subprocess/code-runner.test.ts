import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";
import { sha256Hex } from "../../events/durability.js";
import type { CodeBundle, CodeIO, CodeRunLimits } from "../../reviewer-code-contract.js";
import { createInProcessCodeRunnerForTests, createSubprocessCodeRunner } from "../../sandbox.js";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const worker = new URL("../../../dist/sandbox/subprocess/code-runner-worker.js", import.meta.url);
const entry = { file: "sum.ts", export: "run" };
const runner = createSubprocessCodeRunner();
const denied: CodeIO = { callTool: async () => ({ status: "error", reason: "denied" }) };
const bundle = (source: string, modules: Record<string, string> = {}): CodeBundle => ({
  hash: `sha256:${sha256Hex([source, modules])}`,
  modules: { [entry.file]: source, ...modules },
});
const limits = (options: Partial<CodeRunLimits> = {}): CodeRunLimits => ({
  cpuMs: 1000,
  memoryBytes: 8 * 1024 * 1024,
  outputBytes: 1024,
  deadlineAtMs: Date.now() + 4000,
  ...options,
});

beforeAll(() => {
  if (!existsSync(worker)) execFileSync("pnpm", ["build"], { cwd: packageRoot, stdio: "ignore" });
}, 120_000);

it("runs linked ESM and sends only inert arguments to the host broker", async () => {
  const callTool = vi.fn<CodeIO["callTool"]>(async (_name, value) => ({ status: "ok", value }));
  const code = bundle(`
    import { increment } from "./math.js";
    export async function run(input, io) {
      return await io.callTool("sum", { sum: increment(input.n) });
    }
  `, { "math.ts": "export const increment = (n) => n + 1;" });

  await expect(runner.run(code, entry, { n: 3 }, { callTool }, limits()))
    .resolves.toEqual({ status: "ok", value: { status: "ok", value: { sum: 4 } } });
  expect(callTool).toHaveBeenCalledExactlyOnceWith("sum", { sum: 4 });
});

it("preserves a broker refusal as a typed value", async () => {
  const code = bundle('export const run = async (_, io) => io.callTool("sum", null);');
  await expect(runner.run(code, entry, null, denied, limits())).resolves.toEqual({
    status: "ok",
    value: { status: "error", reason: "denied" },
  });
});

it("starts with fresh module state for every invocation", async () => {
  const code = bundle("let count = 0; export const run = () => ++count;");
  for (const result of await Promise.all([
    runner.run(code, entry, null, denied, limits()),
    runner.run(code, entry, null, denied, limits()),
  ])) {
    expect(result).toEqual({ status: "ok", value: 1 });
  }
});

it("reports a missing bundle-local dependency as execution failure", async () => {
  const code = bundle('import { increment } from "./math.js"; export const run = increment;');
  await expect(runner.run(code, entry, null, denied, limits())).resolves.toEqual({
    status: "fallback",
    reason: "execution_failed",
  });
});

it("rejects non-inert JSON output and accounts for UTF-8 bytes", async () => {
  await expect(runner.run(bundle("export const run = () => ({ a: undefined });"), entry, null, denied, limits()))
    .resolves.toEqual({ status: "fallback", reason: "invalid_output" });
  const code = bundle('export const run = () => "é";');
  await expect(runner.run(code, entry, null, denied, limits({ outputBytes: 3 })))
    .resolves.toEqual({ status: "fallback", reason: "result_too_large" });
  await expect(runner.run(code, entry, null, denied, limits({ outputBytes: 4 })))
    .resolves.toEqual({ status: "ok", value: "é" });
});

it("stops finite arithmetic at a guest CPU checkpoint", async () => {
  const code = bundle(`
    export function run() {
      let sum = 0;
      for (let i = 0; i < 100_000_000; i++) sum += i;
      return sum;
    }
  `);
  await expect(runner.run(code, entry, null, denied, limits({ cpuMs: 10 })))
    .resolves.toEqual({ status: "fallback", reason: "cpu_limit" });
});

it("enforces the guest heap ceiling and classifies an ambiguous stop", async () => {
  const code = bundle("export const run = () => new Uint8Array(4 * 1024 * 1024).length;");
  await expect(runner.run(code, entry, null, denied, limits({ memoryBytes: 1024 * 1024 })))
    .resolves.toEqual({ status: "fallback", reason: "resource_limit" });
});

it("refuses unsupported sizes and expired deadlines before broker dispatch", async () => {
  const code = bundle('export const run = (_, io) => io.callTool("sum", null);');
  const callTool = vi.fn<CodeIO["callTool"]>();
  const io = { callTool };
  await expect(runner.run(code, entry, null, io, limits({ memoryBytes: 128 * 1024 * 1024 })))
    .resolves.toEqual({ status: "fallback", reason: "runner_unavailable" });
  await expect(runner.run(code, entry, null, io, limits({ deadlineAtMs: Date.now() - 1 })))
    .resolves.toEqual({ status: "fallback", reason: "deadline_exceeded", cancellation: "confirmed" });
  expect(callTool).not.toHaveBeenCalled();
});

it("closes the worker at the deadline during a broker call and discards a late result", async () => {
  const code = bundle(`
    export async function run(_, io) {
      await io.callTool("first", null);
      return await io.callTool("second", null);
    }
  `);
  let finish!: (value: Awaited<ReturnType<CodeIO["callTool"]>>) => void;
  const callTool = vi.fn<CodeIO["callTool"]>(() => new Promise((resolve) => { finish = resolve; }));
  await expect(runner.run(code, entry, null, { callTool }, limits({ deadlineAtMs: Date.now() + 1000 })))
    .resolves.toEqual({ status: "fallback", reason: "deadline_exceeded", cancellation: "unconfirmed" });
  expect(callTool).toHaveBeenCalledExactlyOnceWith("first", null);
  finish({ status: "ok", value: 7 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(callTool).toHaveBeenCalledTimes(1);
});

it("runs trusted registered fixtures without evaluating their module text", async () => {
  const code = bundle("fixture text only");
  const local = createInProcessCodeRunnerForTests((hash, point) =>
    hash === code.hash && point.export === "run" ? (input) => input : undefined,
  );
  await expect(local.run(code, entry, { n: 3 }, denied, limits())).resolves.toEqual({
    status: "ok",
    value: { n: 3 },
  });
});

it("revokes an in-process fixture's broker after settlement", async () => {
  let savedIO: CodeIO | undefined;
  const callTool = vi.fn<CodeIO["callTool"]>();
  const local = createInProcessCodeRunnerForTests(() => (_input, io) => {
    savedIO = io;
    return null;
  });
  await expect(local.run(bundle("fixture"), entry, null, { callTool }, limits()))
    .resolves.toEqual({ status: "ok", value: null });
  await expect(savedIO?.callTool("sum", null)).resolves.toEqual({ status: "error", reason: "expired" });
  expect(callTool).not.toHaveBeenCalled();
});
