import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const name = "fixture-agent";
const agentPath = `/v1/agents/${name}`;
const deployment = "dep_fixture";
const version = "ver_fixture";
const project = { slug: "fixture-project", name: "Fixture project" };
const key = "ldbm_synthetic_create_agent_test";
const templates = ["node", "next", "existing-node", "existing-next"];
const instructions = "Synthetic instructions from published LittleDB content.";
const knowledge = Buffer.from([0, 255, 4, 128]);
const knowledgePath = "fixture/original.bin";

// Mirrors the built-in LittleDB standard agent's prompt override and model-free export.
const agent = Buffer.from(`import { createHarness, localHost } from "@little-stack/harness";
export const managed = { bootstrap: {}, resolveOnly: true, knowledge: true };
type Context = { littledb?: { content?: { instructions?: unknown } } };
export default createHarness<any, Context>({
  host: localHost(),
  turnOptions: ({ extraBody }) => {
    const instructions = extraBody?.littledb?.content?.instructions;
    return typeof instructions === "string" ? { system: instructions } : {};
  },
});
`);
const sourceFiles = new Map([
  ["agent.ts", agent],
  ["package.json", Buffer.from('{"private":true,"type":"module","dependencies":{"@little-stack/harness":"0.2.0-alpha.6"}}')],
  [".gitignore", Buffer.from("synthetic-agent-ignore\n")],
]);
const entry = (path, bytes) => ({ path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
const source = [...sourceFiles].map(([path, bytes]) => entry(path, bytes));
const hashes = new Map(source.map(({ path, sha256 }) => [sha256, sourceFiles.get(path)]));
const original = entry(knowledgePath, knowledge);
const inlineText = "\ufeffSynthetic inline café 雪 🐈\r\n";
const inline = { ...entry("fixture/guide.md", Buffer.from(inlineText)), kind: "inline", text: inlineText };
const missing = path => assert.rejects(stat(path), { code: "ENOENT" });

export async function verifyLittleAgent({ root, cli, version: packageVersion, install }) {
  const home = join(root, "agent-home");
  const config = join(home, ".config/littledb");
  await mkdir(config, { recursive: true });
  const emptyHome = join(root, "agent-empty-home");
  await mkdir(emptyHome);
  const env = {
    HOME: home, PATH: process.env.PATH, LITTLE_DEMO: "1", NEXT_TELEMETRY_DISABLED: "1",
    NO_PROXY: "*", npm_config_cache: process.env.npm_config_cache ?? join(root, "agent-npm-cache"),
  };
  const requests = [];
  let marker = "standard";
  let detailId = deployment;
  let pullError;
  let download = knowledge;
  let inlineContent = inline.text;
  let uploaded;
  const unexpected = [];
  const server = createServer(async (req, res) => {
    const { method, url, headers } = req;
    requests.push({ method, url });
    const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      assert.equal(headers.authorization, `Bearer ${key}`);
      assert.equal(headers["x-littledb-project"], project.slug);
      if (method === "GET" && url === agentPath)
        return json({ agent: { builtIn: marker, production: { id: detailId } } });
      if (method === "GET" && url === `${agentPath}/pull`) {
        if (pullError) return json({ error: pullError }, 502);
        return json({ deployment, managed: true, source, content: {
          version, instructions, knowledge: [original, { ...inline, text: inlineContent }],
        } });
      }
      const sourceUrl = `${agentPath}/deployments/${deployment}/source/`;
      if (method === "GET" && url?.startsWith(sourceUrl)) {
        const bytes = hashes.get(url.slice(sourceUrl.length));
        assert(bytes);
        return res.end(bytes);
      }
      if (method === "GET" && url === `${agentPath}/deployments/${deployment}/pull/${version}/knowledge/${original.sha256}`)
        return res.end(download);
      if (url === `${agentPath}/deployments/source`) {
        if (method === "GET") return json({ source: [] });
        assert.equal(method, "POST");
        const data = await readRequest(req);
        const { bytes, sha256 } = entry("", data);
        return json({ bytes, sha256 });
      }
      if (method === "POST" && url === `${agentPath}/deployments`) {
        uploaded = JSON.parse((await readRequest(req)).toString());
        return json({
          deployment: { number: 2 }, branch: { url: "http://127.0.0.1/fixture", production: true },
          productionUrl: "http://127.0.0.1/fixture", agent: { productionBranch: uploaded.branch },
        });
      }
      throw new Error(`Unexpected fixture request ${method} ${url}`);
    } catch (error) {
      unexpected.push(error);
      return json({ error: "Unexpected fixture request" }, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    await writeFile(join(config, "config.json"), JSON.stringify({
      url, agentsUrl: url, key, project, organization: { slug: "fixture-org", name: "Fixture org" },
    }), { mode: 0o600 });
    const run = async (command, args, cwd, { exit = 0, extraEnv = {}, outputOnFailure = false } = {}) => {
      try {
        const result = await execute(command, args, { cwd, env: { ...env, ...extraEnv }, timeout: 60_000 });
        assert.equal(exit, 0, `expected exit ${exit}: ${args.join(" ")}`);
        return result.stdout;
      } catch (error) {
        if (exit !== 0 && error.code === exit) return outputOnFailure ? error.stdout : error.stderr;
        throw new Error(`${command} ${args.join(" ")} failed:\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
      }
    };
    const create = (args, options) => run(cli, args, root, options);
    const target = join(root, "agent-rejected");
    const createFlags = [target, "--agent", name, "--yes", "--no-install"];
    const fails = { exit: 1 };
    assert.match(await create([target, "--agent", "../fixture", "--plan"], fails), /Invalid agent name/);
    assert.match(await create([...createFlags, "--littledb-url", url, "--project", project.slug], {
      ...fails, extraEnv: { HOME: emptyHome },
    }), /littledb login --url .* --project fixture-project/);
    assert.match(await create([...createFlags, "--littledb-url", url, "--project", "another-project"], fails), /littledb login .*--project another-project/);
    assert.equal(requests.length, 0);
    marker = null;
    assert.match(await create(createFlags, fails), /littledb pull fixture-agent/);
    assert.equal(requests.at(-1).url, agentPath);
    marker = "standard";
    detailId = "dep_other";
    assert.match(await create(createFlags, fails), /Production changed/);
    assert.equal(requests.at(-1).url, `${agentPath}/pull`);
    detailId = deployment;
    pullError = "Synthetic published knowledge could not be exported";
    assert.match(await create(createFlags, fails), /Synthetic published knowledge could not be exported/);
    pullError = undefined;
    download = Buffer.from([9, 255, 4, 128]);
    assert.match(await create(createFlags, fails), /did not match its deployment/);
    download = knowledge;
    await missing(target);
    const requestsBeforeInlineFailure = requests.length;
    inlineContent = inline.text.replace("Synthetic", "synthetic");
    assert.match(await create(createFlags, fails), /Inline knowledge did not match/);
    assert.deepEqual(requests.slice(requestsBeforeInlineFailure).map(({ url }) => url), [agentPath, `${agentPath}/pull`]);
    await missing(target);
    inlineContent = inline.text;
    assert.deepEqual(await readdir(emptyHome), []);

    for (const template of templates) {
      const dir = join(root, `pulled-${template}`);
      const existing = template.startsWith("existing-");
      const isNext = template.endsWith("next");
      const agents = template === "next" ? "src/agents" : "agents";
      const folder = join(dir, agents, name);
      if (existing) {
        await mkdir(dir);
        const pkg = { private: true, scripts: { custom: "echo fixture" }, ...(isNext && { dependencies: { next: "^16.3.8", react: "^19.2.7" } }) };
        await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
        await writeFile(join(dir, ".gitignore"), "existing-ignore\n");
        if (isNext) {
          await mkdir(join(dir, "app"));
          await writeFile(join(dir, "tsconfig.json"), '{"compilerOptions":{"moduleResolution":"bundler"}}');
        }
      }
      const args = [dir, "--template", template, "--agent", name, "--package-manager", "npm", "--littledb-url", url, "--project", project.slug];
      const plan = JSON.parse(await create([...args, "--plan"]));
      assert.equal(plan.options.agent, name);
      assert.equal(plan.options.littledb, true);
      for (const path of ["agent.ts", "instructions.md", `knowledge/${knowledgePath}`, `knowledge/${inline.path}`])
        assert(plan.files.some(file => file.path === `${agents}/${name}/${path}`), path);
      assert(!JSON.stringify(plan).includes(instructions));
      assert(!JSON.stringify(plan).includes("Synthetic inline"));
      await missing(folder);
      if (!existing) await missing(dir);
      await create([...args, "--yes", "--no-install"]);
      const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      assert.equal(manifest.dependencies["@little-stack/littledb"], packageVersion);
      assert.equal(manifest.scripts["little:deploy"], `littledb deploy ${agents}/${name}`);
      if (existing) assert.equal(manifest.scripts.custom, "echo fixture");
      assert(!String(await readFile(join(dir, ".gitignore"))).includes("synthetic-agent-ignore"));
      assert.deepEqual(await readFile(join(folder, "agent.ts")), agent);
      assert.equal(await readFile(join(folder, "instructions.md"), "utf8"), instructions);
      assert.deepEqual(await readFile(join(folder, "knowledge", knowledgePath)), knowledge);
      assert.deepEqual(await readFile(join(folder, "knowledge", inline.path)), Buffer.from(inlineText));
      await missing(join(folder, "package.json"));
      await missing(join(folder, ".gitignore"));
      await missing(join(dir, agents, "support"));
      if (isNext) assert.match(await readFile(join(dir, agents, "server.ts"), "utf8"), /"fixture-agent"/);
      if (template === "node" || template === "next") {
        await install(dir, template);
        const preload = await observeModelInstructions(dir);
        const extraEnv = { NODE_OPTIONS: `--import ${preload}` };
        if (template === "node") {
          const session = await runChat(dir, { ...env, ...extraEnv });
          assert.match(session, /model received pulled instructions/);
          assert.match(session, /Hello from Little/);
        }
        assert.match(await run("npm", ["run", "little:smoke"], dir, { extraEnv }), /model received pulled instructions[\s\S]*Little keyless smoke passed/);
        await run("npm", ["run", "little:typecheck"], dir);
      }
      if (template === "node") {
        await run("git", ["init", "-q"], dir);
        assert.match(await run("npm", ["run", "little:deploy"], dir), /Deployed fixture-agent v2/);
        assert.equal(uploaded.manifest.managed, true);
        assert(uploaded.manifest.source.some(({ path }) => path === "agent.ts"));
        assert(uploaded.manifest.source.some(({ path }) => path === "instructions.md"));
        assert(!uploaded.manifest.source.some(({ path }) => path === "package.json"));
        await writeFile(join(folder, "knowledge", knowledgePath), Buffer.from([0, 254, 4, 128]));
        const conflict = JSON.parse(await create([...args, "--plan"], { exit: 1, outputOnFailure: true }));
        assert(conflict.conflicts.some(message => message.includes(knowledgePath)));
        assert.deepEqual(await readFile(join(folder, "knowledge", knowledgePath)), Buffer.from([0, 254, 4, 128]));
      }
    }

    // Interrupt creation after the project and journal are on disk, during the install step.
    const mockBin = join(root, "agent-mock-bin");
    const ready = join(root, "agent-install-ready");
    const interrupted = join(root, "pulled-interrupted");
    await mkdir(mockBin);
    await writeFile(join(mockBin, "npm"), `#!/usr/bin/env node
const parent = process.ppid;
require("node:fs").writeFileSync(process.env.FIXTURE_READY, "");
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 10);
`, { mode: 0o700 });
    const child = spawn(cli, [interrupted, "--agent", name, "--yes", "--install", "--package-manager", "npm"], {
      cwd: root, env: { ...env, PATH: `${mockBin}:${env.PATH}`, FIXTURE_READY: ready }, stdio: "ignore",
    });
    const exited = once(child, "exit");
    try {
      for (let attempt = 0; attempt < 300; attempt++) {
        if (await stat(ready).catch(() => undefined)) break;
        if (child.exitCode !== null) throw new Error("Create exited before recovery fixture was ready.");
        await delay(20);
      }
      await stat(ready);
      assert.deepEqual(await readFile(join(interrupted, "agents", name, "knowledge", knowledgePath)), knowledge);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    assert.match(await create([interrupted, "--rollback"], { extraEnv: { HOME: emptyHome } }), /Recovered unchanged CLI-owned files/);
    assert.deepEqual(await readdir(interrupted), []);
    assert.deepEqual(unexpected, []);
    console.log("Passed packed --agent preview, four templates, inline knowledge validation, refusal paths, rollback, local prompts and fake deployment");
    return { templates, inlineKnowledge: "verified", smokeAndTypecheck: ["node", "next"], chatPrompt: "verified", interruptedRollback: "verified", fakeDeploy: "verified" };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function readRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function observeModelInstructions(dir) {
  const mock = join(dir, "observe-model.mjs");
  const preload = join(dir, "observe-model-hook.mjs");
  await writeFile(mock, `import assert from "node:assert/strict";
import { MockLanguageModelV3 as Mock } from "ai/test";
export class MockLanguageModelV3 extends Mock {
  constructor(options) {
    super({ ...options, doStream: async (call) => {
      assert(call.prompt.some(message => message.role === "system" && message.content.includes(${JSON.stringify(instructions)})), "missing pulled system prompt");
      console.log("model received pulled instructions");
      return options.doStream(call);
    } });
  }
}
`);
  await writeFile(preload, `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai/test" && context.parentURL?.includes("/scripts/little-models/demo-model.ts"))
      return next("./observe-model.mjs", { ...context, parentURL: import.meta.url });
    return next(specifier, context);
  }
});
`);
  return preload;
}

async function runChat(dir, env) {
  const child = spawn("npm", ["run", "little:agent"], { cwd: dir, env, timeout: 30_000, stdio: "pipe" });
  const chunks = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  child.stderr.on("data", chunk => chunks.push(chunk));
  child.stdin.end("hello\n:exit\n");
  const [status] = await once(child, "exit");
  const stdout = Buffer.concat(chunks).toString();
  assert.equal(status, 0, stdout);
  return stdout;
}
