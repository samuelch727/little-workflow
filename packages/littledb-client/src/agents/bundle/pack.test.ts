import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as esbuild from "esbuild";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captureAgentSource } from "../../cli/agent-folder.js";
import { bundleAgent } from "./index.js";
import { buildFromPack, type FolderFiles, type PackagePack } from "./pack.js";

let root: string;
let dir: string;
const write = async (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
};

const tool = (body: string, imports = "") => `import { z } from "zod"; import { tool } from "ai";\n${imports}\n` +
  `export default tool({ description: "A tool", inputSchema: z.object({ text: z.string() }), execute: async ({ text }: { text: string }) => { ${body} } });\n`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-pack-"));
  dir = join(root, "agents", "desk");
  await write({
    "agents/desk/package.json": `{ "name": "desk", "type": "module" }`,
    "agents/desk/tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }`,
    "agents/desk/agent.ts": `import { createHarness } from "@little-stack/harness";\nexport default createHarness({ model: "x" as never });\n`,
    "agents/desk/instructions.md": "Answer well.\n",
    "agents/desk/tools/one.ts": tool("return esm(text) + classic.run(text) + clean(text) + shared + data.a;",
      `import classic from "classic"; import { esm } from "esm-only"; import { clean } from "@/clean.js"; import { shared } from "../../../shared/words.js"; import data from "../lib/data.json";`),
    "agents/desk/tools/two.ts": tool("return pick(text) + (await import(\"late\")).late;", `import { pick } from "partly-pure"; import type { Note } from "../lib/clean.js";`),
    "agents/desk/lib/clean.ts": "export type Note = string;\nexport class Cleaner { static name2 = 1; }\nexport const clean = (text: string) => text.trim() + Cleaner.name;\n",
    "agents/desk/lib/data.json": `{ "a": 1 }`,
    "agents/desk/skills/style/SKILL.md": "---\nname: style\ndescription: How to write\n---\nShort.\n",
    "agents/desk/skills/style/notes/more.md": "More.\n",
    "agents/desk/skills/coded/skill.ts": `import { defineSkill } from "@little-stack/harness";\nexport default defineSkill({ name: "coded", description: "Coded", content: "Do it." });\n`,
    "shared/words.ts": `export const shared: string = "words";\nexport const unused = 2;\n`,
    "node_modules/classic/package.json": `{ "name": "classic", "version": "1.0.0", "main": "./lib/main.js" }`,
    "node_modules/classic/lib/main.js": `let extra; try { extra = require("not-installed"); } catch {}\nconst fs = require("fs");\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.default = { run: () => "default" };\nexports.run = (text) => require("./part").part + text + Boolean(extra) + typeof fs.readFileSync;\n`,
    "node_modules/classic/lib/part.js": `exports.part = "part";\n`,
    "node_modules/esm-only/package.json": `{ "name": "esm-only", "version": "1.0.0", "type": "module", "exports": { "import": "./index.js", "require": "./index.cjs" } }`,
    "node_modules/esm-only/index.js": `import classic from "classic";\nexport const esm = (text) => text + typeof classic.run;\n`,
    "node_modules/esm-only/index.cjs": `throw new Error("the wrong file");\n`,
    "node_modules/partly-pure/package.json": `{ "name": "partly-pure", "version": "1.0.0", "sideEffects": ["./effect.js"], "module": "./index.js", "main": "./index.cjs" }`,
    "node_modules/partly-pure/index.js": `import "./effect.js"; import "./nothing.js"; export { pick } from "./pick.js"; export { other } from "./other.js";\n`,
    "node_modules/partly-pure/effect.js": `globalThis.partly = "effect";\n`,
    "node_modules/partly-pure/nothing.js": `globalThis.partly = "must go away";\n`,
    "node_modules/partly-pure/pick.js": `export const pick = (text) => text;\n`,
    "node_modules/partly-pure/other.js": `export const other = globalThis.other = "must go away too";\n`,
    "node_modules/late/package.json": `{ "name": "late", "version": "1.0.0" }`,
    "node_modules/late/index.js": `exports.late = "late";\n`,
  });
  // What a deployment shares with the runtime comes from this repository.
  const require = createRequire(import.meta.url);
  await mkdir(join(root, "node_modules/@little-stack"), { recursive: true });
  for (const name of ["ai", "zod", "@little-stack/harness"]) {
    let folder = dirname(require.resolve(name));
    while (createRequireName(require, folder) !== name) folder = dirname(folder);
    await symlink(folder, join(root, "node_modules", name));
  }
});
afterEach(() => rm(root, { recursive: true, force: true }));

function createRequireName(require: NodeJS.Require, folder: string): string | undefined {
  try { return (require(join(folder, "package.json")) as { name?: string }).name; } catch { return undefined; }
}

async function deployed(): Promise<{ bundle: string; files: Record<string, string>; pack: PackagePack | undefined }> {
  const result = await bundleAgent(dir);
  const captured = await captureAgentSource(dir);
  if (!("source" in captured)) throw new Error("The folder is too large.");
  const files = Object.fromEntries(captured.source.map(({ file, data }) => [file.path, Buffer.from(data).toString("utf8")]));
  // The pack crosses the wire as JSON.
  const pack = await result.packages(files);
  return { bundle: result.bundle, files, pack: pack && JSON.parse(JSON.stringify(pack)) as PackagePack };
}

it("builds the same bytes from the folder's files and the packages of its deploy", async () => {
  const { bundle, files, pack } = await deployed();
  expect(bundle).toContain("effect");
  expect(bundle).not.toContain("must go away");
  expect(pack).toBeDefined();
  await rm(root, { recursive: true, force: true });
  expect((await buildFromPack(esbuild, files, pack!)).bundle).toBe(bundle);
  expect(Object.keys(pack!.files).sort()).toEqual([
    ...["classic/lib/main.js", "classic/lib/part.js", "esm-only/index.js", "late/index.js", "partly-pure/effect.js", "partly-pure/index.js",
      "partly-pure/nothing.js", "partly-pure/other.js", "partly-pure/pick.js"].map((path) => `../../node_modules/${path}`),
    "../../shared/words.ts",
  ]);
  expect(pack!.names).toEqual({
    "@/clean.js": "lib/clean.ts", classic: "../../node_modules/classic/lib/main.js", "esm-only": "../../node_modules/esm-only/index.js",
    late: "../../node_modules/late/index.js", "partly-pure": "../../node_modules/partly-pure/index.js",
  });
});

it("rebuilds sibling mocks with their tools but keeps them out of the tool inventory", async () => {
  await write({
    "agents/desk/tools/one.mock.ts": "export default () => 'mock-one';",
    "agents/desk/tools/two.mock.cjs": "module.exports = () => 'mock-two';",
    "agents/desk/tools/unrelated.cjs": "throw new Error('not a tool');",
  });
  const { bundle, files, pack } = await deployed();
  expect(pack).toBeDefined();
  const built = await buildFromPack(esbuild, files, pack!);
  expect(built.found.tools).toEqual(["tools/one.ts", "tools/two.ts"]);
  expect(built.bundle).toBe(bundle);
  expect(built.bundle).toContain("mock-one");
  expect(built.bundle).toContain("mock-two");
  const { "tools/two.ts": _deleted, ...orphan } = files;
  await expect(buildFromPack(esbuild, orphan, pack!)).rejects.toThrow("two.mock.cjs");
});

it("builds a changed folder as the developer's own build would", async () => {
  const { files, pack } = await deployed();
  const changes: FolderFiles = {
    "tools/one.ts": files["tools/one.ts"]!.replace("return esm", "return helper(text) + esm").replace(`import classic`, `import { helper } from "../lib/helper"; import classic`),
    "tools/three.ts": tool("return pick(text) + other + clean(text) + classic.run(text);", `import { pick, other } from "partly-pure"; import { clean } from "../lib/clean.js"; import * as classic from "classic";`),
    "lib/helper/index.ts": `import { shared } from "../../../../shared/words";\nexport const helper = (text: string): string => text + shared;\n`,
    "instructions.md": "Answer better.\n",
  };
  const { "tools/two.ts": _deleted, ...kept } = files;
  const built = await buildFromPack(esbuild, { ...kept, ...changes }, pack!);
  await rm(join(dir, "tools/two.ts"));
  await write(Object.fromEntries(Object.entries(changes).map(([path, text]) => [`agents/desk/${path}`, text])));
  expect(built.bundle).toBe((await bundleAgent(dir)).bundle);
  expect(built.found.tools).toEqual(["tools/one.ts", "tools/three.ts"]);
  expect(built.instructions).toBe("Answer better.");
});

it.each([
  ["a package that the deployment doesn't use", `import pad from "left-pad"; export default pad;`, `Could not resolve "left-pad". The developer's deployment doesn't use this package, and LittleDB installs none.`],
  ["a file that isn't there", `import { gone } from "../lib/gone.js"; export default gone;`, `Could not resolve "../lib/gone.js"`],
  ["a file outside that the deployment didn't read", `import secret from "../../../other.json"; export default secret;`, `Could not resolve "../../../other.json"`],
  ["an absolute path", `import passwd from "/etc/passwd"; export default passwd;`, `Could not resolve "/etc/passwd"`],
  ["a name that isn't exported", `import { gone } from "../agent.js"; export default gone;`, `No matching export in "agent.ts" for import "gone"`],
  ["broken code", `export default {`, `Expected`],
])("says what is wrong with %s", async (_name, text, message) => {
  const { files, pack } = await deployed();
  await expect(buildFromPack(esbuild, { ...files, "tools/one.ts": text }, pack!)).rejects.toMatchObject({
    problems: [{ text: expect.stringContaining(message), file: "tools/one.ts", line: 1, column: expect.any(Number), code: text }],
  });
});

it("keeps practice files out of the code", async () => {
  const { files, pack } = await deployed();
  await expect(buildFromPack(esbuild, { ...files, "evals/answers.ts": "export default 1;", "tools/one.ts": `export { default } from "../evals/answers.js";` }, pack!))
    .rejects.toThrow("The deployment imports files from evals/.");
});

it("says what is wrong with the folder as a whole", async () => {
  const { files: { "agent.ts": agent, ...files }, pack } = await deployed();
  await expect(buildFromPack(esbuild, { ...files, "agent.ts": agent!, "tools/one.ts": "export const one = 1;" }, pack!))
    .rejects.toMatchObject({ problems: [{ text: `No matching export in "tools/one.ts" for import "default"` }] });
  await expect(buildFromPack(esbuild, files, pack!)).rejects.toMatchObject({ problems: [{ text: "The folder has no agent.ts." }] });
});

it("keeps a file that git ignores with the packages, and sends none when the build would differ", async () => {
  await write({ "agents/desk/tools/one.ts": tool("return made;", `import { made } from "../lib/made.js";`), "agents/desk/lib/made.ts": `export const made = "generated";\n` });
  const { files, bundle } = await deployed();
  const { "lib/made.ts": ignored, ...source } = files;
  const result = await bundleAgent(dir);
  const pack = await result.packages(source);
  expect(pack!.files["lib/made.ts"]).toBe(ignored);
  expect((await buildFromPack(esbuild, source, pack!)).bundle).toBe(bundle);
  expect(await result.packages({ ...source, "instructions.md": "Another text." })).toBeUndefined();
});

it("leaves the packages that LittleDB provides to its runtime, and lets a changed folder use them", async () => {
  await write({
    "node_modules/with-bash/package.json": `{ "name": "with-bash", "version": "1.0.0", "type": "module" }`,
    "node_modules/with-bash/index.js": `import { Bash } from "just-bash";\nexport const shell = () => new Bash();\n`,
    "agents/desk/tools/two.ts": tool("return typeof shell() + text;", `import { shell } from "with-bash";`),
  });
  const { bundle, files, pack } = await deployed();
  expect(bundle).toContain('from"./lib-shell.js"');
  expect(Object.keys(pack!.files).filter((path) => path.includes("just-bash"))).toEqual([]);
  expect((await buildFromPack(esbuild, files, pack!)).bundle).toBe(bundle);
  // The reviewer can add a workflow to an agent that had none.
  const workflow = `import { asHarnessWorkflow, defineWorkflow } from "@little-stack/workflow";\nexport default asHarnessWorkflow(defineWorkflow({ id: "check" } as never), { definitionIdentity: "check-1" });\n`;
  const changed = await buildFromPack(esbuild, { ...files, "workflows/check.ts": workflow }, pack!);
  expect(changed.found.workflows).toEqual(["workflows/check.ts"]);
  expect(changed.bundle).toContain('from"./lib-workflow.js"');
});
