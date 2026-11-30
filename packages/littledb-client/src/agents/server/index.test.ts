import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { build } from "esbuild";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { signUserToken } from "./index.js";

// Synthetic plan #348 vectors 1 and 3, as committed in LittleDB #355.
const secret = "test-user-secret-not-a-real-one";
const chatVector = "lut3.eyJzdWIiOiJ1c2VyLTEiLCJhdWQiOiJzdXBwb3J0LW1haW4iLCJpYXQiOjE3OTUwMDAwMDAsImV4cCI6MTc5NTAwMDMwMH0.S4ev3Bf4HqBZgWEj-8pk87MeysfDxv-yxuyya0sEKuo";
const deleteVector = "lut3.eyJzdWIiOiJ1c2VyLTEiLCJhdWQiOiJzdXBwb3J0LW1haW4iLCJpYXQiOjE3OTUwMDAwMDAsImV4cCI6MTc5NTAwMDA2MCwianRpIjoianRpLTAwMDAwMDAxIiwidXNlIjoiZGVsZXRlIiwib3AiOiJvcC0wMDAwMDAwMSJ9.vPlvwyHdL8dj4DB80-hjMfIINhS7bB-an556uc-c8Jw";
const nowSeconds = 1_795_000_000;
const options = { user: "user-1", connection: "support-main" };
const deletion = {
  ...options,
  expiresInSeconds: 60,
  jti: "jti-00000001",
  use: "delete" as const,
  op: "op-00000001",
};
const invalidClaims = /^Invalid lut3 token claims\.$/;

describe("signUserToken", () => {
  // Compare equality without printing the tokens on failure.
  it("matches the fixed-clock default chat vector", async () => {
    expect(await signUserToken(secret, options, nowSeconds) === chatVector).toBe(true);
  });

  it("matches the same chat vector with the defaults specified explicitly", async () => {
    const explicit = { ...options, use: "chat" as const, expiresInSeconds: 300 };
    expect(await signUserToken(secret, explicit, nowSeconds) === chatVector).toBe(true);
  });

  it("matches the fixed-clock deletion vector", async () => {
    expect(await signUserToken(secret, deletion, nowSeconds) === deleteVector).toBe(true);
  });

  it("includes signed memory keys and the name when supplied", async () => {
    const keys = { project_1: "project-value", org: "org-value", [`a${"b".repeat(31)}`]: "x".repeat(200) };
    const name = "N".repeat(200);
    const token = await signUserToken(secret, { ...options, keys, name }, nowSeconds);
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(claims).toMatchObject({ keys, name });
    expect(token.length).toBeLessThanOrEqual(24_000);
    expect(await signUserToken(secret, { ...options, keys: undefined, name: undefined }, nowSeconds) === chatVector).toBe(true);
  });

  it("signs a one-character display name", async () => {
    const token = await signUserToken(secret, { ...options, name: "Q" }, nowSeconds);
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(claims.name).toBe("Q");
  });

  it.each<[string, unknown]>([
    ["an empty name", ""],
    ["a non-string name", 123],
    ["a name longer than 200 characters", "x".repeat(201)],
    ["an ASCII control character", "a\nb"],
    ["the DEL control character", "a\u007fb"],
    ["a non-ASCII control character", "a\u0080b"],
  ])("refuses %s", async (_description, name) => {
    await expect(signUserToken(secret, { ...options, name: name as string }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  it.each<[string, unknown]>([
    ["person", { person: "x" }],
    ["agent", { agent: "x" }],
    ["scope", { scope: "x" }],
    ["empty key", { "": "x" }],
    ["long key", { ["a".repeat(33)]: "x" }],
    ["uppercase key", { Project: "x" }],
    ["key beginning with a digit", { "1project": "x" }],
    ["punctuated key", { "project.name": "x" }],
    ["empty value", { project: "" }],
    ["long value", { project: "x".repeat(201) }],
    ["non-string value", { project: 1 }],
    ["slash", { project: "a/b" }],
    ["control character", { project: "a\nb" }],
    ["non-ASCII control character", { project: "a\u0080b" }],
    ["array", ["x"]],
    ["null", null],
    ["21 keys", Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`key${index}`, "x"]))],
  ])("refuses memory keys containing %s", async (_name, keys) => {
    await expect(signUserToken(secret, { ...options, keys: keys as Record<string, string> }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  it("refuses values that would exceed the wire limit", async () => {
    const keys = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, "\ud800".repeat(200)]));
    await expect(signUserToken(secret, { ...options, keys }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  const invalidSecrets: [string, unknown][] = [
    ["empty", ""],
    ["missing", undefined],
    ["numeric", 42],
    ["boxed", new String("synthetic")],
  ];
  it.each(invalidSecrets)("refuses a %s secret with a fixed error", async (_name, value) => {
    await expect(signUserToken(value as string, options, nowSeconds)).rejects.toThrow(
      /^A non-empty lut3 secret is required\.$/,
    );
  });

  const malformedOptions: [string, unknown][] = [
    ["missing options", undefined],
    ["null options", null],
    ["array options", []],
  ];
  it.each(malformedOptions)("refuses %s with a fixed error", async (_name, value) => {
    await expect(signUserToken(secret, value as Parameters<typeof signUserToken>[1], nowSeconds))
      .rejects.toThrow(invalidClaims);
  });

  const invalidOptions: [string, Record<string, unknown>][] = [
    ["an empty subject", { user: "" }],
    ["a subject longer than 200 UTF-16 code units", { user: "😀".repeat(101) }],
    ["a non-string subject", { user: 42 }],
    ["an empty connection", { connection: "" }],
    ["a connection longer than 100 characters", { connection: "a".repeat(101) }],
    ["a connection with a disallowed character", { connection: "support.main" }],
    ["a connection with a trailing newline", { connection: "support-main\n" }],
    ["an audience list", { connection: ["support-main"] }],
    ["a zero lifetime", { expiresInSeconds: 0 }],
    ["a negative lifetime", { expiresInSeconds: -1 }],
    ["a lifetime over 3,600 seconds", { expiresInSeconds: 3_601 }],
    ["a fractional lifetime", { expiresInSeconds: 1.5 }],
    ["a string lifetime", { expiresInSeconds: "300" }],
    ["a bigint lifetime", { expiresInSeconds: 300n }],
    ["a short token identifier", { jti: "short" }],
    ["an overlong token identifier", { jti: "a".repeat(101) }],
    ["a token identifier with a disallowed character", { jti: "jti:00000001" }],
    ["an unsupported use", { use: "read" }],
    ["deletion without an operation ID", { use: "delete" }],
    ["a short deletion operation ID", { use: "delete", op: "short" }],
    ["an overlong deletion operation ID", { use: "delete", op: "a".repeat(101) }],
    ["a deletion operation ID with a disallowed character", { use: "delete", op: "op:00000001" }],
    ["an operation ID on a chat token", { op: "op-00000001" }],
    ["the reserved chat claim", { chat: "chat-1" }],
    ["the reserved sealed claim", { sealed: null }],
  ];
  it.each(invalidOptions)("refuses %s with a fixed error", async (_name, fields) => {
    await expect(signUserToken(secret, { ...options, ...fields }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  const invalidTimes: [string, unknown][] = [
    ["a negative clock", -1],
    ["a fractional clock", nowSeconds + 0.5],
    ["a non-finite clock", Infinity],
    ["a nonnumeric clock", "1795000000"],
    ["an unsafe clock", Number.MAX_SAFE_INTEGER + 1],
    ["an unsafe resulting expiry", Number.MAX_SAFE_INTEGER],
  ];
  it.each(invalidTimes)("refuses %s with a fixed error", async (_name, value) => {
    await expect(signUserToken(secret, options, value as number)).rejects.toThrow(invalidClaims);
  });
});

describe("built agents/server export", () => {
  const packageRoot = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
  const specifier = "@little-stack/littledb/agents/server";
  const dist = join(packageRoot, "dist", "agents", "server");
  const implementation = join(dist, "index.js");
  const declaration = join(dist, "index.d.ts");
  const nodeApis = /\b(?:node:|Buffer\b|process\b|require\b)/;

  function bundleServerEntry(conditions: string[]) {
    return build({
      absWorkingDir: packageRoot,
      // A re-export works with either the signer or the stub's empty export list.
      stdin: { contents: 'export * from "@little-stack/littledb/agents/server";', resolveDir: packageRoot },
      platform: "neutral",
      conditions,
      bundle: true,
      format: "iife",
      globalName: "littleDbServer",
      write: false,
      metafile: true,
    });
  }

  const conditionCases: [string[], string][] = [
    [["workerd", "worker", "browser"], "index.js"],
    [["edge-light", "worker", "browser"], "index.js"],
    [["deno"], "index.js"],
    [["bun"], "index.js"],
    [["node"], "index.js"],
    [["worker"], "index.js"],
    [["browser"], "browser.js"],
    [["worker", "browser"], "browser.js"],
  ];
  it.each(conditionCases)("bundles %j from the built %s", async (conditions, artifact) => {
    const result = await bundleServerEntry(conditions);
    const imports = Object.values(result.metafile!.inputs)
      .flatMap((input) => input.imports)
      .filter((entry) => entry.original === specifier);
    expect(imports.map((entry) => resolve(packageRoot, entry.path))).toEqual([join(dist, artifact)]);
  });

  it("keeps the built browser client isolated from the server entry", async () => {
    const clientEntry = join(packageRoot, "dist", "agents", "client", "index.js");
    const result = await build({
      absWorkingDir: packageRoot,
      entryPoints: [clientEntry],
      platform: "browser",
      format: "esm",
      bundle: true,
      write: false,
      metafile: true,
    });

    const { inputs, outputs } = result.metafile!;
    const client = Object.values(outputs).find(({ entryPoint }) =>
      entryPoint && resolve(packageRoot, entryPoint) === clientEntry);
    expect(client?.exports, "expected dist/agents/client/index.js to export littleAgent").toContain("littleAgent");

    const serverArtifacts = [implementation, join(dist, "browser.js")];
    const serverImports = Object.keys(inputs)
      .map((input) => resolve(packageRoot, input))
      .filter((input) => serverArtifacts.includes(input));
    expect(serverImports, "built agents/client imports the signer or its browser stub").toEqual([]);
  });

  it("signs both vectors in the built workerd bundle with Web Crypto globals", async () => {
    const result = await bundleServerEntry(["workerd", "worker", "browser"]);
    const bundle = result.outputFiles![0]!.text;
    expect(bundle).not.toMatch(nodeApis);

    const context = createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa });
    runInContext(bundle, context);
    const { signUserToken: signInBundle } = context.littleDbServer as { signUserToken: typeof signUserToken };
    expect(await signInBundle(secret, options, nowSeconds) === chatVector).toBe(true);
    expect(await signInBundle(secret, deletion, nowSeconds) === deleteVector).toBe(true);
  });

  const declarationCases: [string, ts.ModuleResolutionKind, ts.ModuleKind][] = [
    ["bundler", ts.ModuleResolutionKind.Bundler, ts.ModuleKind.ESNext],
    ["nodenext", ts.ModuleResolutionKind.NodeNext, ts.ModuleKind.NodeNext],
  ];
  it.each(declarationCases)("resolves the emitted declarations from a %s consumer", (_name, moduleResolution, module) => {
    // Resolve through node_modules from outside the package to avoid self-reference source remapping.
    const consumer = mkdtempSync(join(tmpdir(), "littledb-server-consumer-"));
    try {
      const scope = join(consumer, "node_modules", "@little-stack");
      mkdirSync(scope, { recursive: true });
      symlinkSync(packageRoot, join(scope, "littledb"), "junction");

      const { resolvedModule } = ts.resolveModuleName(
        specifier, join(consumer, "index.mts"), { moduleResolution, module }, ts.sys,
        undefined, undefined, ts.ModuleKind.ESNext,
      );
      expect(resolvedModule?.extension).toBe(ts.Extension.Dts);
      expect(resolvedModule?.resolvedFileName).toBe(declaration);
      expect(readFileSync(declaration, "utf8")).toContain("export type SignUserTokenOptions");
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  });

  it("imports the fresh built package in native Node ESM and signs both vectors", () => {
    const source = join(packageRoot, "src", "agents", "server", "index.ts");
    expect(statSync(implementation).mtimeMs).toBeGreaterThanOrEqual(statSync(source).mtimeMs);
    expect(readFileSync(implementation, "utf8")).toContain("globalThis.crypto.subtle");

    const script = `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";

      const fixture = JSON.parse(readFileSync(0, "utf8"));
      assert.equal(import.meta.resolve(fixture.specifier), fixture.expectedUrl);
      const { signUserToken } = await import(fixture.specifier);
      for (const { name, options, expected } of fixture.cases) {
        const actual = await signUserToken(fixture.secret, options, fixture.nowSeconds);
        assert.ok(actual === expected, name + " vector differs");
      }
    `;
    execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: packageRoot,
      env: {},
      input: JSON.stringify({
        specifier,
        expectedUrl: pathToFileURL(implementation).href,
        secret,
        nowSeconds,
        cases: [
          { name: "chat", options, expected: chatVector },
          { name: "deletion", options: deletion, expected: deleteVector },
        ],
      }),
    });
  });
});
