import { withNextServer } from "./verify-next-server.mjs";
import { verifyLittleAgent } from "./verify-little-agent.mjs";
import { writeFileSync } from "node:fs";
// Clean consumer qualification, with no workspace dependency resolution or provider keys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const value = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const version = JSON.parse(await readFile(join(repo, "packages/create/package.json"), "utf8")).version;
const candidateTarball = (flag, name) => resolve(value(flag) ?? join(tmpdir(), "little-setup-packs", `little-stack-${name}-${version}.tgz`));
const tarball = candidateTarball("--tarball", "create");
const workflowTarball = candidateTarball("--workflow-tarball", "workflow");
const harnessTarball = candidateTarball("--harness-tarball", "harness");
const managers = args.includes("--existing-only") ? [] : args.includes("--managers") ? value("--managers").split(",") : ["npm", "pnpm"];
const templates = args.includes("--templates") ? value("--templates").split(",") : ["node", "next"];
const frameworkTemplates = templates.filter(name => name === "node" || name === "next");
const scopedTarballs = {
  "@little-stack/harness": harnessTarball,
  "@little-stack/workflow": workflowTarball,
  "@little-stack/littledb": candidateTarball("--littledb-tarball", "littledb"),
};
const littledbTarball = scopedTarballs["@little-stack/littledb"];
function overrideHarness(pkg, manager) {
  pkg.dependencies["@little-stack/harness"] = `file:${harnessTarball}`;
  if (manager === "pnpm") pkg.pnpm = { ...pkg.pnpm, overrides: { ...pkg.pnpm?.overrides, "@little-stack/harness": `file:${harnessTarball}` } };
  // npm only accepts an override of a direct dependency as a reference to that dependency's spec.
  else pkg.overrides = { ...pkg.overrides, "@little-stack/harness": "$@little-stack/harness" };
}
const evidenceBase = process.env.LITTLE_SETUP_EVIDENCE_DIR || tmpdir();
await mkdir(evidenceBase, { recursive: true });
const root = await mkdtemp(join(evidenceBase, "little-install-matrix-"));
console.log(`Qualification fixtures and logs: ${root}`);
function run(command, argv, cwd, name, expectedStatus = 0) {
  const result = spawnSync(command, argv, { cwd, encoding: "utf8", env: { ...process.env, LITTLE_DEMO: "1", NEXT_TELEMETRY_DISABLED: "1" }, maxBuffer: 10 * 1024 * 1024 });
  if (name) writeFileSync(join(root, `${name}.log`), `${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (result.status !== expectedStatus) throw new Error(`${command} ${argv.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  return expectedStatus === 0 ? result.stdout : result.stderr;
}
const packedManifest = archive => JSON.parse(run("tar", ["-xOf", archive, "package/package.json"], root));
const packed = packedManifest(tarball);
assert.equal(packed.name, "@little-stack/create");
assert.equal(packed.publishConfig.tag, "alpha");
assert.deepEqual(packed.bin, { "create-little-stack": "./dist/cli.js" });
assert(packed.exports["."]);
assert.equal(packed.dependencies["@little-stack/workflow"], undefined);
assert(!JSON.stringify(packed).match(/workspace:|little-compute|@little-stack\/compute/));
assert.equal(packed.dependencies["@little-stack/littledb"], packed.version);
const createFiles = run("tar", ["-tzf", tarball], root).trim().split("\n");
for (const file of ["dist/cli.js", "dist/index.d.ts", "README.md", "LICENSE", "templates/README.md"]) {
  assert(createFiles.includes(`package/${file}`), file);
}
assert(!createFiles.some(file => !file.startsWith("package/templates/") && /(?:^|\/)(?:src|tests?|__snapshots__)\/|\.(?:test|spec)\./.test(file)));
assert(!createFiles.some(file => file.startsWith("package/templates/fixture-use-case/")));
const workflowPacked = packedManifest(workflowTarball);
const harnessPacked = packedManifest(harnessTarball);
assert.equal(workflowPacked.name, "@little-stack/workflow");
assert.equal(harnessPacked.name, "@little-stack/harness");
assert.equal(workflowPacked.version, packed.version);
assert.equal(harnessPacked.version, packed.version);
assert.equal(workflowPacked.exports["./scaffold"], undefined);
assert.equal(packed.dependencies["@little-stack/harness"], `^${packed.version}`);
function assertPackedSkill(archive, name, manifest) {
  const path = `package/skills/${name}/SKILL.md`;
  const listing = run("tar", ["-tzf", archive], root).split("\n");
  assert(listing.includes(path), `Missing packed skill: ${path}`);
  const skill = run("tar", ["-xOf", archive, path], root);
  assert.deepEqual([...skill.matchAll(/^This release: `([^`]+)`/gm)].map(match => match[1]),
    [`${manifest.name}@${manifest.version}`], `Packed ${name} skill release must match package version`);
}
assertPackedSkill(workflowTarball, "little-workflow", workflowPacked);
assertPackedSkill(harnessTarball, "little-harness", harnessPacked);
const consumer = join(root, "cli-consumer");
await mkdir(consumer);
const consumerPackage = { private: true, dependencies: {} };
overrideHarness(consumerPackage, "npm");
await writeFile(join(consumer, "package.json"), JSON.stringify(consumerPackage));
run("npm", ["install", "--ignore-scripts", tarball, workflowTarball, littledbTarball, "ai@^7"], consumer, "cli-install");
await readFile(join(consumer, "node_modules/@little-stack/workflow/skills/little-workflow/SKILL.md"));
await readFile(join(consumer, "node_modules/@little-stack/harness/skills/little-harness/SKILL.md"));
const cli = join(consumer, "node_modules/.bin/create-little-stack");
const workflowCli = join(consumer, "node_modules/.bin/little");
const harnessCli = join(consumer, "node_modules/.bin/little-harness");
assert.equal(run(harnessCli, ["--version"], consumer).trim(), packed.version);
assert.equal(run(workflowCli, ["--version"], consumer).trim(), packed.version);
assert.match(run(cli, ["--help"], consumer), /npm create @little-stack@alpha[\s\S]*--rollback/);
const catalog = JSON.parse(run(cli, ["--list-templates", "--json"], consumer, "bundled-template-list"));
const packedNames = createFiles.flatMap(file => file.match(/^package\/templates\/([^/]+)\/template\.json$/)?.[1] ?? []);
assert.deepEqual(catalog.map(({ name }) => name).sort(), packedNames.sort());
const unknownTemplate = run(cli, ["--template", "nope"], consumer, "bundled-template-unknown", 1);
assert.match(unknownTemplate, /Valid templates: node, next, existing-next, existing-node/);
const bundledTemplates = templates.filter(name => !frameworkTemplates.includes(name)).map(name => {
  const entry = catalog.find(template => template.name === name);
  assert(entry, `Unknown qualification template: ${name}`);
  return entry;
});
run(process.execPath, ["--input-type=module", "-e", `
  import assert from "node:assert/strict";
  import * as create from "@little-stack/create";
  assert.deepEqual(Object.keys(create).sort(), ["applySetupPlan", "planSetup", "recoverSetup"]);
`], consumer, "create-exports");
const retired = join(root, "retired-commands");
await mkdir(retired);
for (const [command, name, label] of [
  [workflowCli, "setup", "little-setup"],
  [workflowCli, "init", "little-init"],
  [harnessCli, "init", "little-harness-init"],
]) {
  assert.equal(run(command, [name, "my-app"], retired, label, 1).trim(), `Unknown command: ${name}`);
}
await assert.rejects(stat(join(retired, "my-app")), { code: "ENOENT" });

async function verifyAddCommands(dir, workflow, name) {
  run(workflowCli, ["add", "workflow", "verification"], dir, `${name}-add-workflow`);
  run(workflowCli, ["add", "harness", "--agent", "verification-agent", "--workflow-name", "verification"], dir, `${name}-add-harness`);
  const manifest = JSON.parse(await readFile(join(dir, "little-workflow.json"), "utf8"));
  assert.equal(manifest.workflows.verification, "./workflows/verification");
  assert.equal(Boolean(manifest.workflows.starter_echo), workflow);
  assert((await stat(join(dir, "workflows/verification/workflow.ts"))).isFile());
  const { agents } = JSON.parse(await readFile(join(dir, "little-harness.json"), "utf8"));
  assert((await stat(join(dir, agents, "verification-agent/workflows/verification.ts"))).isFile());
  const packageJson = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  assert.equal(packageJson.dependencies["@little-stack/harness"], packed.version);
  if (workflow) assert.equal(packageJson.dependencies["@little-stack/workflow"], packed.version);
}

{
  const client = JSON.parse(run("tar", ["-xOf", littledbTarball, "package/package.json"], root));
  assert.equal(client.name, "@little-stack/littledb");
  assert.equal(client.version, packed.version);
  assert.notEqual(client.private, true);
  assertPackedSkill(littledbTarball, "littledb", client);
  for (const peer of ["@little-stack/harness", "@little-stack/workflow"]) {
    assert.equal(client.peerDependencies[peer], `^${packed.version}`);
    assert.equal(client.peerDependenciesMeta[peer].optional, true);
  }
  const listing = run("tar", ["-tzf", littledbTarball], root).trim().split("\n");
  for (const file of ["package/README.md", "package/LICENSE", "package/dist/cli.js", "package/skills/littledb/SKILL.md"]) assert(listing.includes(file), file);
  await readFile(join(consumer, "node_modules/@little-stack/littledb/skills/littledb/SKILL.md"));
  assert(!listing.some(file => /(?:^|\/)(?:vendor|src|test|tests|node_modules)\/|\.(?:test|spec)\.[^/]+$/.test(file)), "client pack must exclude source, tests and vendor folders");
  assert.match(run("tar", ["-xOf", littledbTarball, "package/dist/cli.js"], root), /^#!\/usr\/bin\/env node\n/);
  const installedClient = join(consumer, "node_modules/.bin/littledb");
  assert.equal(run(installedClient, ["--version"], consumer).trim(), packed.version);
  assert.match(run(installedClient, ["--help"], consumer, "littledb-help-with-peers"), /login \[--url/);
  for (const command of ["login", "deploy", "chat", "secrets"]) {
    assert.match(run(installedClient, [command, "--help"], consumer), /littledb/);
  }
  const empty = join(root, "littledb-plan");
  const plan = JSON.parse(run(cli, [empty, "--plan", "--littledb"], root, "littledb-setup-plan"));
  assert(plan.files.length > 0);
  assert(!JSON.stringify(plan).includes("LittleDB is unpublished"));
  await assert.rejects(stat(empty), { code: "ENOENT" });
  const standalone = join(root, "client-without-peers");
  await mkdir(standalone);
  await writeFile(join(standalone, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", "--ignore-scripts", littledbTarball], standalone, "littledb-standalone-install");
  for (const peer of ["harness", "workflow"]) {
    assert.throws(() => run(process.execPath, ["-e", `require.resolve('@little-stack/${peer}')`], standalone));
  }
  assert.match(run(join(standalone, "node_modules/.bin/littledb"), ["--help"], standalone, "littledb-help-without-peers"), /login \[--url/);
  assert.match(run(process.execPath, ["--input-type=module", "-e", "import {createLittleDB} from '@little-stack/littledb'; console.log(typeof createLittleDB)"], standalone), /function/);
  run(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { selectionIn, textSelection } from '@little-stack/littledb/selection';
    assert.equal(typeof selectionIn, 'function');
    assert.equal(textSelection('alpha bravo', 6, 11).quote, 'bravo');
  `], standalone, "littledb-selection-import");
  console.log("Passed LittleDB packed metadata, bin, CLI help with/without peers, root and selection imports, and managed setup plan");
}
const agentEvidence = await verifyLittleAgent({
  root, cli, version: packed.version,
  async install(dir, template) {
    const path = join(dir, "package.json");
    const manifest = await readFile(path, "utf8");
    const pkg = JSON.parse(manifest);
    overrideHarness(pkg, "npm");
    pkg.dependencies["@little-stack/littledb"] = `file:${littledbTarball}`;
    await writeFile(path, JSON.stringify(pkg));
    run("npm", ["install", "--ignore-scripts"], dir, `pulled-${template}-install`);
    await writeFile(path, manifest);
  },
});
run("npm", ["pack", "--ignore-scripts", "--pack-destination", root], join(consumer, "node_modules/@little-stack/create"), "npm-pack-outside");
const evidence = [];
for (const manager of managers) {
  assert(["npm", "pnpm", "yarn"].includes(manager));
  for (const template of frameworkTemplates) for (const workflow of [false, true]) {
    const name = `${manager}-${template}-${workflow ? "workflow" : "harness"}`;
    const dir = join(root, name);
    const flags = [dir, "--template", template, "--package-manager", manager, "--yes", "--no-install", ...(workflow ? ["--workflow"] : [])];
    run(cli, flags, root, `${name}-generate`);
    const manifest = await readFile(join(dir, "package.json"), "utf8");
    const pkg = JSON.parse(manifest);
    assert(!JSON.stringify(pkg).match(/workspace:|latest|littledb|little-compute|@little-stack\/compute/));
    assert.equal(pkg.dependencies["@little-stack/harness"], packed.version);
    assert.equal(pkg.dependencies["@little-stack/workflow"], workflow ? packed.version : undefined);
    // Install the packed candidates, then restore the intended version pins.
    if (workflow) pkg.dependencies["@little-stack/workflow"] = `file:${workflowTarball}`;
    overrideHarness(pkg, manager);
    await writeFile(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
    run(manager, ["install", "--ignore-scripts", ...(manager === "pnpm" ? ["--no-frozen-lockfile"] : [])], dir, `${name}-install`);
    if (workflow) run("npm", ["rebuild", "better-sqlite3", "--ignore-scripts=false"], dir, `${name}-native`);
    await writeFile(join(dir, "package.json"), manifest);
    run(cli, [...flags, "--verify"], root, `${name}-verify`);
    const rerun = JSON.parse(run(cli, [...flags, "--plan"], root));
    assert.deepEqual(rerun.files, []);
    if (template === "next") {
      run(process.execPath, [join(dir, "node_modules/next/dist/bin/next"), "build"], dir, `${name}-build`);
      assert.deepEqual(JSON.parse(run(cli, [...flags, "--plan"], root)).files, []);
      // Below Linux's ephemeral range (32768-60999): the installs above can leave an
      // outgoing connection or TIME_WAIT on a port in that range, and listen() then fails.
      const port = 23000 + evidence.length;
      const url = `http://localhost:${port}`;
      await withNextServer({ command: process.execPath, args: [join(dir, "node_modules/next/dist/bin/next"), "start", "--hostname", "localhost", "--port", String(port)], cwd: dir, url, logPath: join(root, `${name}-server.log`), env: { ...process.env, LITTLE_DEMO: "1", NEXT_TELEMETRY_DISABLED: "1" } }, async () => {
        const request = { messages: [{ id: "test", role: "user", parts: [{ type: "text", text: "hello" }] }], userId: "not-auth", id: "not-a-server-session" };
        const response = await fetch(`${url}/api/little/chat`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(request) });
        assert.equal(response.status, 200);
        const stream = await response.text();
        assert.match(stream, /Hello from Little/);
        if (workflow) assert.match(stream, /starter_echo/);
        assert.equal((await fetch(`${url}/api/little/chat`, { method: "POST", body: "{broken" })).status, 400);
        assert.equal((await fetch(`${url}/api/little/chat`, { method: "POST", headers: { origin: "https://untrusted.example" }, body: JSON.stringify(request) })).status, 403);
      });
    }
    await verifyAddCommands(dir, workflow, name);
    evidence.push({ manager, template, workflow, install: "passed", typecheck: "passed", keyless: "passed", build: template === "next" ? "passed" : "n/a", rerun: "no-op" });
    console.log(`Passed ${name}`);
  }
  for (const template of bundledTemplates) {
    const name = `${manager}-${template.name}`;
    const dir = join(root, name);
    const options = [dir, "--template", template.name, "--package-manager", manager, "--yes"];
    if (template.nativeBuild?.length) {
      const refusal = run(cli, [...options, "--install"], root, `${name}-native-consent`, 1);
      assert.match(refusal, /install requires explicit --allow-native-build/);
    }
    const flags = [...options, "--no-install", ...(template.nativeBuild?.length ? ["--allow-native-build"] : [])];
    run(cli, flags, root, `${name}-generate`);
    const path = join(dir, "package.json");
    const manifest = await readFile(path, "utf8");
    const pkg = JSON.parse(manifest);
    assert.equal(pkg.name, name);
    assert(!manifest.includes("__LITTLE_STACK_VERSION__"));
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [dependency, spec] of Object.entries(pkg[section] ?? {})) {
        assert(!/^(?:workspace|catalog|link|file):/.test(spec), `${name}: ${dependency} must be standalone`);
        if (Object.hasOwn(scopedTarballs, dependency)) {
          assert.equal(spec, packed.version);
          pkg[section][dependency] = `file:${scopedTarballs[dependency]}`;
        }
      }
    }
    // Resolve the packed SDK candidates when one of them depends on another.
    if (pkg.dependencies?.["@little-stack/harness"]) overrideHarness(pkg, manager);
    await writeFile(path, JSON.stringify(pkg, null, 2));
    run(manager, ["install", "--ignore-scripts", ...(manager === "pnpm" ? ["--no-frozen-lockfile"] : [])], dir, `${name}-install`);
    if (template.nativeBuild?.length) run("npm", ["rebuild", ...template.nativeBuild, "--ignore-scripts=false"], dir, `${name}-native`);
    await writeFile(path, manifest);
    run(cli, [...flags, "--verify"], root, `${name}-verify`);
    assert.deepEqual(JSON.parse(run(cli, [...flags, "--plan"], root, `${name}-rerun`)).files, []);
    evidence.push({ manager, template: template.name, install: "passed", keyless: "passed", verify: template.verify, rerun: "no-op" });
    console.log(`Passed ${name}`);
  }
}
// Existing Next layouts use custom scripts, aliases, config, env and a pre-existing chat route.
for (const src of frameworkTemplates.includes("next") ? [false, true] : []) {
  const name = `existing-${src ? "src-app" : "app"}`;
  const dir = join(root, name), app = src ? "src/app" : "app";
  await mkdir(join(dir, app, "api/chat"), { recursive: true });
  const preserved = {
    "package.json": JSON.stringify({ name, private: true, ...(src ? { type: "module" } : {}), scripts: { dev: "custom-dev", build: "custom-build" }, dependencies: { next: src ? "^16.3.8" : "^15.5.27", react: src ? "^19.2.7" : "^18.3.1", "react-dom": src ? "^19.2.7" : "^18.3.1" }, devDependencies: { "@types/react": src ? "^19.2.0" : "^18.3.0", "@types/react-dom": src ? "^19.2.0" : "^18.3.0" } }, null, 2),
    "tsconfig.json": '{ // custom alias\n"compilerOptions":{"moduleResolution":"bundler","paths":{"~/*":["./src/*"]},"jsx":"react-jsx"}}',
    "next.config.mjs": 'export default { poweredByHeader: false };\n',
    ".env.local": "CUSTOM_VALUE=unchanged\n",
    [`${app}/layout.tsx`]: 'import type {ReactNode} from "react"; export default function Layout({children}:{children:ReactNode}) {return <html><body>{children}</body></html>}',
    [`${app}/api/chat/route.ts`]: 'export function POST() {return new Response("existing route");}',
  };
  for (const [path, text] of Object.entries(preserved)) await writeFile(join(dir, path), text);
  run("git", ["init", "-q"], dir);
  const flags = ["--here", "--template", "existing-next", "--workflow", "--yes", "--no-install"];
  run(cli, flags, dir, `${name}-generate`);
  for (const [path, text] of Object.entries(preserved)) if (path !== "package.json") assert.equal(await readFile(join(dir, path), "utf8"), text);
  const manifest = await readFile(join(dir, "package.json"), "utf8");
  const pkg = JSON.parse(manifest);
  assert.equal(pkg.scripts.dev, "custom-dev"); assert.equal(pkg.scripts.build, "custom-build");
  pkg.dependencies["@little-stack/workflow"] = `file:${workflowTarball}`;
  overrideHarness(pkg, "npm");
  await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
  run("npm", ["install", "--ignore-scripts"], dir, `${name}-install`);
  run("npm", ["rebuild", "better-sqlite3", "--ignore-scripts=false"], dir, `${name}-native`);
  await writeFile(join(dir, "package.json"), manifest);
  run(cli, [...flags, "--verify"], dir, `${name}-verify`);
  run(process.execPath, [join(dir, "node_modules/next/dist/bin/next"), "build"], dir, `${name}-build`);
  assert.deepEqual(JSON.parse(run(cli, [...flags, "--plan"], dir)).files, []);
  const port = src ? 23902 : 23901; // below the ephemeral range, as above
  const url = `http://localhost:${port}`;
  await withNextServer({ command: process.execPath, args: [join(dir, "node_modules/next/dist/bin/next"), "start", "--hostname", "localhost", "--port", String(port)], cwd: dir, url, logPath: join(root, `${name}-server.log`), env: { ...process.env, LITTLE_DEMO: "1", NEXT_TELEMETRY_DISABLED: "1" } }, async () => {
    const response = await fetch(`${url}/api/little/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ id: "test", role: "user", parts: [{ type: "text", text: "hello" }] }] }) });
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, /Hello from Little/); assert.match(stream, /starter_echo/);
  });

  evidence.push({ template: name, manager: "npm", workflow: true, install: "passed", typecheck: "passed", keyless: "passed", build: "passed", customScripts: "preserved", existingChat: "preserved", rerun: "no-op" });
  await verifyAddCommands(dir, true, name);
  console.log(`Passed ${name}`);
}
await writeFile(join(root, "evidence.json"), JSON.stringify({ version: packed.version, tarball, agentEvidence, evidence }, null, 2));
console.log(`Packed agent import and all ${evidence.length} starter consumer cases passed. Evidence: ${join(root, "evidence.json")}`);
