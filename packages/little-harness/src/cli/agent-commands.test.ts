import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  connectorsCommand,
  newCommand,
  resolveConnectorReplTools,
  testCommand,
} from "./agent-commands.js";
import { resolveProvider } from "./provider-catalog.js";
import { scaffoldDependencyVersions } from "./scaffold-versions.js";

const descriptorPath = resolve(import.meta.dirname, "../connectors/descriptors.ts");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp() {
  const d = await mkdtemp(join(tmpdir(), "lh-cli-"));
  dirs.push(d);
  return d;
}
const has = async (p: string) => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

it("new scaffolds an agent under agents/", async () => {
  const cwd = await tmp();
  const code = await newCommand(["billing"], { cwd, stdout: () => {} });
  expect(code).toBe(0);
  expect(await has(join(cwd, "agents", "billing", "agent.ts"))).toBe(true);
});

it("new scaffolds an agent with the selected provider and model", async () => {
  const cwd = await tmp();
  const code = await newCommand(["billing", "--provider", "openai", "--model", "gpt-5.2"], {
    cwd,
    stdout: () => {},
  });
  expect(code).toBe(0);
  const agentTs = await readFile(join(cwd, "agents", "billing", "agent.ts"), "utf8");
  expect(agentTs).toContain('import { openai } from "@ai-sdk/openai";');
  expect(agentTs).toContain('model: openai("gpt-5.2")');
});

it("new adds the selected provider package to the workspace package.json", async () => {
  const projectRoot = await tmp();
  await writeFile(join(projectRoot, "package.json"), JSON.stringify({ name: "support-agents" }));
  expect(await newCommand(["billing", "--provider", "openai", "--model", "gpt-5.2"], {
    cwd: projectRoot,
    stdout: () => {},
  })).toBe(0);

  const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  expect(packageJson.dependencies).toMatchObject({
    "@ai-sdk/openai": resolveProvider("openai").packageVersion,
    ai: scaffoldDependencyVersions().ai,
    "@little-stack/harness": scaffoldDependencyVersions().littleHarness,
  });
});

it("new without a name returns a usage error", async () => {
  let err = "";
  const code = await newCommand([], { cwd: await tmp(), stderr: (t) => { err += t; } });
  expect(code).toBe(1);
  expect(err).toMatch(/usage/i);
});

it("new defaults to OpenAI and prints help without writing files", async () => {
  const cwd = await tmp();
  let output = "";
  expect(await newCommand(["--help"], { cwd, stdout: text => { output += text; } })).toBe(0);
  expect(output).toContain("Usage: little-harness new");
  expect(await has(join(cwd, "agents"))).toBe(false);
  expect(await newCommand(["support"], { cwd })).toBe(0);
  expect(await readFile(join(cwd, "agents/support/agent.ts"), "utf8")).toContain('from "@ai-sdk/openai"');
});

it("new rejects unsupported options before scaffolding", async () => {
  const cwd = await tmp();
  for (const flag of ["--yes", "--no-install", "--here", "--bogus"]) {
    let error = "";
    expect(await newCommand(["support", flag], { cwd, stderr: text => { error += text; } })).toBe(1);
    expect(error).toContain(`Unknown option: ${flag}`);
  }
  expect(await has(join(cwd, "agents"))).toBe(false);
});

it("test fails clearly for an unknown agent", async () => {
  const cwd = await tmp();
  let err = "";
  const code = await testCommand(["ghost"], ".little-harness", { cwd, stderr: (t) => { err += t; } });
  expect(code).toBe(1);
  expect(err).toMatch(/ghost/);
});

it("connectors lists discovered connectors and reports skipped candidates", async () => {
  const cwd = await tmp();
  const agentDir = join(cwd, "agents", "support");
  const connectorsDir = join(agentDir, "connectors");
  await mkdir(connectorsDir, { recursive: true });
  await writeFile(join(agentDir, "agent.ts"), "export default {};\n");
  await writeFile(
    join(connectorsDir, "slack.ts"),
    `import { chatSdkConnector } from ${JSON.stringify(descriptorPath)};
     export default chatSdkConnector({ userName: "support", adapter: { name: "slack", create: () => ({}) }, state: () => ({}) });`,
  );
  // A flat helper that is not a connector descriptor — must be reported as a skipped candidate,
  // not silently dropped.
  await writeFile(join(connectorsDir, "notes.ts"), `export default { title: "not a connector" };`);

  let out = "";
  const code = await connectorsCommand(["support"], ".little-harness", { cwd, stdout: (t) => { out += t; } });

  expect(code).toBe(0);
  expect(out).toContain("Connectors for 'support':");
  expect(out).toContain("slack");
  expect(out).toContain("chat-sdk");
  expect(out).toContain(join(connectorsDir, "slack.ts"));
  expect(out).toContain("Skipped connector candidates:");
  expect(out).toContain("notes");
});

it("connectors reports no connectors for an agent without a connectors dir", async () => {
  const cwd = await tmp();
  const agentDir = join(cwd, "agents", "support");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "agent.ts"), "export default {};\n");

  let out = "";
  const code = await connectorsCommand(["support"], ".little-harness", { cwd, stdout: (t) => { out += t; } });

  expect(code).toBe(0);
  expect(out).toContain("No connectors found for 'support'.");
});

it("connectors fails clearly for an unknown agent", async () => {
  const cwd = await tmp();
  let err = "";
  const code = await connectorsCommand(["ghost"], ".little-harness", { cwd, stderr: (t) => { err += t; } });
  expect(code).toBe(1);
  expect(err).toMatch(/ghost/);
});

it("resolveConnectorReplTools inventory includes descriptor-carried tools merged with folder extensions", async () => {
  const cwd = await tmp();
  const agentDir = join(cwd, "agents", "support");
  const toolsDir = join(agentDir, "connectors", "slack", "tools");
  await mkdir(toolsDir, { recursive: true });
  await writeFile(join(agentDir, "agent.ts"), "export default {};\n");
  await writeFile(
    join(agentDir, "connectors", "slack", "connector.ts"),
    `import { chatSdkConnector } from ${JSON.stringify(descriptorPath)};
     export default chatSdkConnector({
       userName: "support",
       adapter: { name: "slack", create: () => ({ name: "slack" }) },
       state: () => ({}),
       tools: {
         postToChannel: { description: "Descriptor tool.", inputSchema: {}, execute: async () => ({ ok: true }) },
         descriptorOnly: { description: "Descriptor-only tool.", inputSchema: {}, execute: async () => ({ ok: true }) },
       },
     });`,
  );
  // A folder extension with the same name must win per-name over the descriptor tool.
  await writeFile(
    join(toolsDir, "postToChannel.ts"),
    `export default { description: "Folder tool.", inputSchema: {}, execute: async () => ({ ok: "folder" }) };`,
  );

  const inventory = await resolveConnectorReplTools(agentDir, "slack", {});

  expect(inventory.kind).toBe("chat-sdk");
  // Descriptor-carried tools now appear in the inventory (previously omitted), merged with folder.
  expect(inventory.toolNames).toEqual(["descriptorOnly", "postToChannel"]);
  expect((inventory.connectorTools.postToChannel as { description?: string }).description).toBe("Folder tool.");
  expect((inventory.connectorTools.descriptorOnly as { description?: string }).description).toBe(
    "Descriptor-only tool.",
  );
});

it("new fills bare project dependencies and marker without replacing existing choices", async () => {
  const cwd = await tmp();
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "existing", scripts: { custom: "echo kept" }, devDependencies: { zod: "^4.0.0" } }));
  let output = "";
  expect(await newCommand(["billing", "--provider", "gateway"], { cwd, stdout: (t) => { output += t; } })).toBe(0);
  const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
  expect(pkg.dependencies).toMatchObject({ "@little-stack/harness": scaffoldDependencyVersions().littleHarness, ai: scaffoldDependencyVersions().ai });
  expect(pkg.dependencies.zod).toBeUndefined();
  expect(pkg.devDependencies.zod).toBe("^4.0.0");
  expect(pkg.scripts.custom).toBe("echo kept");
  expect(JSON.parse(await readFile(join(cwd, "little-harness.json"), "utf8"))).toEqual({ agents: "agents" });
  expect(output.trim().split("\n").at(-1)).toBe("Next: pnpm install");
  expect(await readFile(join(cwd, "agents/billing/skills/answer-clearly/SKILL.md"), "utf8")).toContain("name: answer-clearly");
});

it("new preserves an existing harness marker", async () => {
  const cwd = await tmp();
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "existing" }));
  const marker = '{"agents":"custom-agents","custom":true}\n';
  await writeFile(join(cwd, "little-harness.json"), marker);
  expect(await newCommand(["billing", "--provider", "gateway"], { cwd })).toBe(0);
  expect(await readFile(join(cwd, "little-harness.json"), "utf8")).toBe(marker);
});

it.each([false, true])("new omits install advice when package unchanged (package exists=%s)", async (packageExists) => {
  const cwd = await tmp();
  const original = JSON.stringify({ name: "existing", dependencies: { "@little-stack/harness": "^0.2.0-alpha.3", ai: "^7.0.0", zod: "^4.4.3" } });
  if (packageExists) await writeFile(join(cwd, "package.json"), original);
  let output = "";
  expect(await newCommand(["billing", "--provider", "gateway"], { cwd, stdout: (t) => { output += t; } })).toBe(0);
  expect(output).not.toContain("pnpm install");
  if (packageExists) expect(await readFile(join(cwd, "package.json"), "utf8")).toBe(original);
  else expect(await has(join(cwd, "package.json"))).toBe(false);
  const instructions = await readFile(join(cwd, "agents/billing/instructions.md"), "utf8");
  expect(instructions).toBe("You are a helpful agent.\n\nUse the `answer-clearly` skill when you answer a question.\n");
  expect(await readFile(join(cwd, "agents/billing/agent.ts"), "utf8")).toContain("// or delete this and edit instructions.md");
});
