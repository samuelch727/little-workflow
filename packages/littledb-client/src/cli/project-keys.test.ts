import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const appKey = "ldb_synthetic0app0key0that0is0long0enough0";
const createdAt = "2026-12-28T00:00:00.000Z";
const made = { id: "key_fixture1", key: appKey, prefix: "ldb_synthe", note: "Copy the key now." };
let home: string, app: string, origin: string;
let server: Server;
let calls: { method: string | undefined; url: string | undefined; project: unknown; authorization: string | undefined; body: unknown }[];
let answer: { status?: number; body: unknown };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "littledb-project-keys-"));
  app = join(home, "app");
  await mkdir(app);
  calls = [];
  answer = { status: 201, body: made };
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, project: req.headers["x-littledb-project"], authorization: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = join(home, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({
    url: origin, key: "ldbm_synthetic_saved_login", organization: { slug: "fixture-org", name: "Fixture" }, project: { slug: "shop-project", name: "Shop" },
  }), { mode: 0o600 });
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(home, { recursive: true, force: true });
});

function run(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [cli, "keys", ...args], { cwd: app, env: { HOME: home, PATH: process.env.PATH }, timeout: 10_000 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (typeof code !== "number") return reject(error);
      resolve({ code, stdout, stderr });
    });
  });
}
const envFile = () => join(app, ".env.local");
const git = (...args: string[]) => execFileSync("git", args, { cwd: app, stdio: "ignore" });

test("keys create asks for the two app scopes and prints the key once", async () => {
  const { code, stdout, stderr } = await run("create", "shop");
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(calls).toEqual([{ method: "POST", url: "/v1/keys", project: "shop-project", authorization: "Bearer ldbm_synthetic_saved_login", body: { name: "shop", scopes: ["ingest", "resolve"] } }]);
  expect(stdout).toBe(`Key key_fixture1 for shop-project. LittleDB shows it once.\nLITTLEDB_URL=${origin}\nLITTLEDB_API_KEY=${appKey}\n`);

  const json = await run("create", "shop", "--project", "other", "--json");
  expect(JSON.parse(json.stdout)).toEqual({ id: made.id, prefix: made.prefix, name: "shop", scopes: ["ingest", "resolve"], project: "other", url: origin, key: appKey });
  expect(calls[1]!.project).toBe("other");
});

test.each([
  { label: "a new file", before: undefined, after: (key: string) => `LITTLEDB_URL=${origin}\n${key}\n` },
  { label: "other lines, no last line break", before: "# mine\nMODEL=\"a b\"", after: (key: string) => `# mine\nMODEL="a b"\nLITTLEDB_URL=${origin}\n${key}\n` },
  { label: "blank lines of an example file", before: "# Leave blank\nLITTLEDB_URL=\nLITTLEDB_API_KEY=\n\nMODEL=x\n", after: (key: string) => `# Leave blank\nLITTLEDB_URL=${origin}\n${key}\n\nMODEL=x\n` },
  { label: "Windows line ends and a blank exported key", before: "A=1\r\nexport LITTLEDB_API_KEY=\"\"\r\nB=2\r\n", after: (key: string) => `A=1\r\nexport ${key}\r\nB=2\r\nLITTLEDB_URL=${origin}\r\n` },
  { label: "lines that are only comments", before: "# LITTLEDB_API_KEY=\n", after: (key: string) => `# LITTLEDB_API_KEY=\nLITTLEDB_URL=${origin}\n${key}\n` },
])("--save-to writes $label and never prints the key", async ({ before, after }) => {
  if (before !== undefined) await writeFile(envFile(), before, { mode: 0o644 });
  const { code, stdout, stderr } = await run("create", "shop", "--save-to", ".env.local");
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toBe("Key key_fixture1 (ldb_synthe…) for shop-project is in .env.local.\n");
  expect(await readFile(envFile(), "utf8")).toBe(after(`LITTLEDB_API_KEY=${appKey}`));
  if (process.platform !== "win32") expect((await stat(envFile())).mode & 0o777).toBe(0o600);
  expect(await readdir(app)).toEqual([".env.local"]);
});

test("--save-to keeps a LITTLEDB_URL of the same LittleDB, and --json names the file without the key", async () => {
  await writeFile(envFile(), `LITTLEDB_URL="${origin}/"\n`);
  const { stdout, stderr } = await run("create", "shop", "--save-to", ".env.local", "--json");
  expect(JSON.parse(stdout)).toEqual({ id: made.id, prefix: made.prefix, name: "shop", scopes: ["ingest", "resolve"], project: "shop-project", url: origin, file: ".env.local" });
  expect(stdout + stderr).not.toContain(appKey);
  expect(await readFile(envFile(), "utf8")).toBe(`LITTLEDB_URL="${origin}/"\nLITTLEDB_API_KEY=${appKey}\n`);
});

test.runIf(process.platform !== "win32")("--save-to writes through a link and leaves the link", async () => {
  await writeFile(join(home, "shared.env"), "A=1\n");
  await symlink(join(home, "shared.env"), envFile());
  expect((await run("create", "shop", "--save-to", ".env.local")).code).toBe(0);
  expect(await readFile(join(home, "shared.env"), "utf8")).toBe(`A=1\nLITTLEDB_URL=${origin}\nLITTLEDB_API_KEY=${appKey}\n`);
  expect((await readdir(app, { withFileTypes: true }))[0]!.isSymbolicLink()).toBe(true);
});

test.each([
  { label: "the file has a key", setup: () => writeFile(envFile(), "LITTLEDB_API_KEY=ldb_older_key\n"), says: "already has a LITTLEDB_API_KEY" },
  { label: "the file names another LittleDB", setup: () => writeFile(envFile(), "LITTLEDB_URL=https://elsewhere.example\n"), says: "where you are signed in" },
  { label: "the path is a folder", setup: () => mkdir(envFile()), says: "is not a file" },
])("no key is made when $label", async ({ setup, says }) => {
  await setup();
  const { code, stdout, stderr } = await run("create", "shop", "--save-to", ".env.local");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain(says);
  expect(stderr).not.toContain("ldb_older_key");
  expect(calls).toEqual([]);
});

test("no key is made when the folder is missing", async () => {
  const { code, stderr } = await run("create", "shop", "--save-to", "missing/.env.local");
  expect(code).toBe(1);
  expect(stderr).toContain("No key was made.");
  expect(calls).toEqual([]);
});

test("a refusal leaves the file and the folder as they were", async () => {
  await writeFile(envFile(), "A=1\n");
  await chmod(envFile(), 0o644);
  answer = { status: 403, body: { error: { code: "forbidden", message: "This needs an admin." } } };
  const { code, stderr } = await run("create", "shop", "--save-to", ".env.local");
  expect(code).toBe(1);
  expect(stderr).toContain("This needs an admin.");
  expect(await readFile(envFile(), "utf8")).toBe("A=1\n");
  expect(await readdir(app)).toEqual([".env.local"]);
});

test("an answer without a proper key names the list and prints nothing of it", async () => {
  answer = { status: 201, body: { ...made, key: "ldbm_wrong_kind_of_key_entirely" } };
  const { code, stdout, stderr } = await run("create", "shop");
  expect(code).toBe(1);
  expect(stdout + stderr).not.toContain("ldbm_wrong");
  expect(stderr).toContain("keys list --project shop-project");
});

test("--save-to warns when git could commit the key", async () => {
  git("init", "-q");
  const open = await run("create", "shop", "--save-to", ".env.local");
  expect(open.code).toBe(0);
  expect(open.stderr).toContain("Git does not ignore .env.local.");
  await rm(envFile());
  await writeFile(join(app, ".gitignore"), ".env*.local\n");
  expect((await run("create", "shop", "--save-to", ".env.local")).stderr).toBe("");
  await writeFile(envFile(), "A=1\n");
  git("add", "-f", ".env.local");
  expect((await run("create", "shop", "--save-to", ".env.local")).stderr).toContain("Git tracks .env.local");
});

test("keys list --project shows the project's keys without a full key", async () => {
  const keys = [
    { id: "key_one", name: "Shop\u001b[31m app", prefix: "ldb_abcdef", scopes: ["ingest", "resolve"], createdAt, lastUsedAt: createdAt, revokedAt: null, createdBy: "user_private" },
    { id: "key_two", name: "Old", prefix: "ldb_ghijkl", scopes: ["read"], createdAt, lastUsedAt: null, revokedAt: createdAt, createdBy: null, chatsStatus: "live" },
  ];
  answer = { body: { keys } };
  const { stdout } = await run("list", "--project", "other");
  expect(calls).toMatchObject([{ method: "GET", url: "/v1/keys", project: "other" }]);
  expect(stdout).toBe(`key_one\tactive\tingest,resolve\tShop [31m app\tldb_abcdef…\tlast used ${createdAt}\nkey_two\trevoked\tread\tOld\tldb_ghijkl…\tnever used\n`);
  const json = await run("list", "--project", "other", "--json");
  expect(JSON.parse(json.stdout).keys[1]).toEqual({ id: "key_two", name: "Old", prefix: "ldb_ghijkl", scopes: ["read"], createdAt, lastUsedAt: null, revokedAt: createdAt });
  answer = { body: { keys: [{ ...keys[0], prefix: appKey }] } };
  const leaked = await run("list", "--project", "other");
  expect(leaked.code).toBe(1);
  expect(leaked.stdout + leaked.stderr).not.toContain(appKey);
});

test.each([["create"], ["create", " "], ["create", "a", "b"], ["create", "a", "--save-to", ""], ["create", "a", "--limit", "2"], ["list", "--save-to", ".env.local"], ["revoke", "key_one"]])(
  "keys %s %s is a usage error without a request", async (...args) => {
    const { code, stderr } = await run(...args);
    expect(code).toBe(1);
    expect(stderr).toContain("keys create <name> [--project <slug>] [--save-to <path>]");
    expect(calls).toEqual([]);
  });
