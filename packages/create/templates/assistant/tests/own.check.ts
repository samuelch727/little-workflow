import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { root } from "./app.ts";

const run = promisify(execFile);

test("npm run own leaves an app of your own company, with nothing of the sample", async t => {
  const folder = mkdtempSync(join(tmpdir(), "own-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // `template.json` is not in an app that was made with `npm create`.
  const stays = ["node_modules", ".next", "data", ".env.local", "tsconfig.tsbuildinfo", "template.json"];
  // Another test can read the agent at the same moment. Its file `.little-agent-inspect-…` is there only until it has.
  cpSync(root, folder, { recursive: true, filter: path => !stays.includes(basename(path)) && !basename(path).startsWith(".little-agent-") });
  symlinkSync(join(root, "node_modules"), join(folder, "node_modules"));
  const node = (...args: string[]) => run(process.execPath, args, { cwd: folder, env: { ...process.env, DATA_FOLDER: undefined, NODE_TEST_CONTEXT: undefined } });

  // LittleDB learns for everyone from the sample's chats. It hears that real people come now, or you get the command for it.
  const asked: string[] = [];
  const littledb = createServer((request, response) => {
    request.on("data", body => asked.push(`${request.method} ${request.url} ${body}`)).on("end", () => response.end("{}"));
  }).listen(0, "127.0.0.1");
  t.after(() => { littledb.close(); });
  await once(littledb, "listening");
  const settings = join(folder, ".env.local");
  const at = (url: string) => writeFileSync(settings, `LITTLEDB_URL=${url}\nLITTLEDB_API_KEY=key\nNEXT_PUBLIC_AGENT_URL=${url}/agent\n`);
  at("http://127.0.0.1:1");
  assert.match((await node("--input-type=module", "-e", 'await (await import("./connect.ts")).leaveSample()')).stdout, /littledb groups close company main --project own-/u);
  at(`http://127.0.0.1:${(littledb.address() as AddressInfo).port}`);

  await assert.rejects(node("own.ts"), /npm run own -- "Acme"/u);
  assert.deepEqual(asked, []);
  const { stdout } = await node("own.ts", "Fern & Co");
  assert.match(stdout, /This is the app of Fern & Co now\./u);
  assert.doesNotMatch(stdout, /groups close/u);
  assert.deepEqual(asked, ['POST /v1/guide {"own":true}']);
  rmSync(settings);
  await assert.rejects(node("own.ts", "Acme"));

  const files = globSync("**/*", { cwd: folder, exclude: name => name === "node_modules" }).filter(file => statSync(join(folder, file)).isFile() && !file.startsWith("drizzle"));
  const about = files.filter(file => /[Bb]ikes?\b|\bPB-\d|Velo Parts|[Rr]efund|find_orders|order_note|<!-- \/?sample/u.test(readFileSync(join(folder, file), "utf8")));
  assert.deepEqual(about, []);

  writeFileSync(join(folder, "look.ts"), `
import { bundleAgent } from "@little-stack/littledb/agents/bundle";
import { company } from "./lib/brand.ts";
import { agentFolder } from "./agents/assistant/local.ts";
const tools = async () => (await bundleAgent(agentFolder)).manifest.tools.map(({ name }) => name).sort();
console.log(JSON.stringify({ company, tools: await tools() }));
`);
  const [types, tests, look] = await Promise.all([
    node("node_modules/typescript/bin/tsc", "--noEmit", "--incremental", "false", "-p", ".").catch((error: { stdout: string }) => error),
    node("--test", ...globSync("tests/*.check.ts", { cwd: folder })).catch((error: { stdout: string }) => error),
    node("look.ts"),
  ]);
  assert.equal(types.stdout, "");
  assert.match(tests.stdout, /^# fail 0$|ℹ fail 0/mu, tests.stdout);
  assert.deepEqual(JSON.parse(look.stdout.trim().split("\n").at(-1)!), {
    company: "Fern & Co", tools: ["ask_database", "ask_helper", "build_app", "call_app", "change_database", "change_document", "edit_ui", "find_app_calls", "find_databases", "find_documents", "keep_file", "look", "make_document", "make_input", "offer_workflow", "open_page", "read_document", "read_files", "read_function", "read_input", "read_web_page", "save_page", "search_web", "show_ui", "try_page", "write_function", "write_todos"],
  });
  await assert.rejects(node("dev.ts"), /No model answers here yet/u);
});
