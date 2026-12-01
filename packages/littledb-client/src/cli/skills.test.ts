import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const config = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  homedir: () => config.home,
}));

const origin = "https://littledb.example";
const key = "ldbm_synthetic_terminal_key";
const folder = () => join(config.home, ".config", "littledb");
const source = () => join(config.home, "Directory Name");
const request = vi.fn<typeof fetch>();
const output = vi.fn();
const skillsPath = "/v1/org/skills";
const importPath = skillsPath + "/import";

beforeEach(async () => {
  config.home = await mkdtemp(join(tmpdir(), "skill-upload-"));
  await mkdir(folder(), { recursive: true });
  await writeFile(join(folder(), "config.json"), JSON.stringify({
    url: origin, key, agentsUrl: null, organization: { name: "Synthetic Org", slug: "synthetic-org" },
  }));
  await mkdir(source());
  vi.stubEnv("LITTLEDB_URL", undefined);
  vi.stubEnv("npm_command", undefined);
  request.mockReset().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  output.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(config.home, { recursive: true, force: true });
});

const summary = {
  id: "skl_0123456789abcdefghjkmnpqrs",
  name: "synthetic-tiles",
  latestVersion: 2,
  archivedAt: null,
  agentCount: 1,
  description: "Sort synthetic tiles.\u202e",
};

test("lists active and archived skills across pages using the saved organization", async () => {
  const archived = { ...summary, id: "skl_00000000000000000000000000", name: "archived-tiles", archivedAt: 1000, agentCount: 0 };
  request.mockResolvedValueOnce(Response.json({ skills: [summary], nextCursor: "next cursor" }));
  request.mockResolvedValueOnce(Response.json({ skills: [archived], nextCursor: null }));
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_override");
  vi.stubEnv("LITTLEDB_PROJECT", "other-project");
  await main(["skills", "list"]);

  const init = {
    method: "GET", redirect: "manual",
    headers: { authorization: `Bearer ${key}`, "x-littledb-org": "synthetic-org" },
  };
  expect(request.mock.calls).toEqual([
    [origin + skillsPath, init], [origin + skillsPath + "?cursor=next+cursor", init],
  ]);
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual({ skills: [summary, archived] });
  expect(output.mock.calls[0]![0]).toContain("\\u202e");
});

test.each([
  { ref: summary.name, args: [], version: 2 },
  { ref: summary.id, args: ["--version", "1"], version: 1 },
])("shows the selected released files for $ref", async ({ ref, args, version }) => {
  const agents = [{ agent: "desk", version: 1 }];
  const selected = { version: { number: version, description: "Fixture" }, files: [{ path: "SKILL.md", text: "Fixture\u001b\u202e" }] };
  request.mockResolvedValueOnce(Response.json({ skill: summary, agents }));
  request.mockResolvedValueOnce(Response.json(selected));

  await main(["skills", "show", ref, ...args]);
  expect(request).toHaveBeenNthCalledWith(1, `${origin}${skillsPath}/${ref}`, expect.objectContaining({ method: "GET" }));
  expect(request).toHaveBeenNthCalledWith(2, `${origin}${skillsPath}/${summary.id}/versions/${version}/files`, expect.objectContaining({ method: "GET" }));
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual({ skill: summary, agents, ...selected });
  expect(output.mock.calls[0]![0]).toContain("\\u001b\\u202e");
});

test("reports the effect on pins and only sends the archive request with --yes", async () => {
  request.mockResolvedValueOnce(Response.json({ skill: summary, agents: [{ agent: "desk", version: 1 }] }));
  await main(["skills", "archive", summary.name]);
  expect(request).toHaveBeenCalledExactlyOnceWith(origin + skillsPath + "/" + summary.name, expect.objectContaining({ method: "GET" }));
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual({
    skill: summary, message: "Pass --yes to archive this skill. 1 agent keeps its pinned version.",
  });

  const archived = { skill: summary.id, archivedAt: 1000 };
  request.mockClear().mockResolvedValueOnce(Response.json(archived));
  await main(["skills", "archive", summary.id, "--yes"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(origin + skillsPath + "/" + summary.id + "/archive", expect.objectContaining({ method: "POST" }));
  expect(JSON.parse(output.mock.calls[1]![0])).toEqual(archived);
});

test("rejects malformed input and credentials before a request and refuses redirects and errors", async () => {
  await expect(main(["skills", "show", "../skills"])).rejects.toThrow("skills show");
  await expect(main(["skills", "show", summary.name, "--version", "0"])).rejects.toThrow("positive integer");
  await expect(main(["skills", "archive", summary.name, "--yes=false"])).rejects.toThrow("skills archive");
  vi.stubEnv("LITTLEDB_URL", "https://another.example");
  await expect(main(["skills", "list"])).rejects.toThrow("different LittleDB origin");
  vi.stubEnv("LITTLEDB_URL", undefined);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_override");
  const configPath = join(folder(), "config.json");
  const saved = JSON.stringify({ url: origin, key });
  await rm(configPath);
  await expect(main(["skills", "list"])).rejects.toThrow("login to sign in");
  expect(request).not.toHaveBeenCalled();
  await writeFile(configPath, saved);
  request.mockResolvedValueOnce(Response.redirect("https://another.example", 307));
  await expect(main(["skills", "show", summary.name])).rejects.toThrow("Redirects are disabled.");
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(Response.json({ error: { message: `Denied. ${key}\u202e` } }, { status: 403 }));
  await expect(main(["skills", "archive", summary.name, "--yes"])).rejects.toThrow(/HTTP 403.*\[redacted\]/);
  expect(output).not.toHaveBeenCalled();
});

test("previews a folder using the signed-in organization and leaves confirmation explicit", async () => {
  const text = "Sort synthetic tiles.\u202e";
  await writeFile(join(source(), "SKILL.md"), text);
  await mkdir(join(source(), "references"));
  await writeFile(join(source(), "references", "tiles.txt"), "Synthetic supporting file.");
  await writeFile(join(source(), ".env"), "SYNTHETIC=excluded");
  await writeFile(join(config.home, "outside.txt"), "Outside the upload.");
  await symlink(join(config.home, "outside.txt"), join(source(), "link.txt"));
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_override");
  const result = { previewId: "sip_example", skills: [{ skill: "sic_example", text }] };
  request.mockResolvedValueOnce(Response.json(result));

  await main(["skills", "upload", "preview", source(), "--into", "skl_example"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(origin + importPath + "/preview", {
    method: "POST", redirect: "manual",
    headers: {
      "content-type": "application/json", authorization: `Bearer ${key}`, "x-littledb-org": "synthetic-org",
    },
    body: JSON.stringify({
      upload: {
        files: [
          { path: "references/tiles.txt", text: "Synthetic supporting file." },
          { path: "SKILL.md", text },
        ],
        into: "skl_example",
      },
    }),
  });
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual(result);
  expect(output.mock.calls[0]![0]).toContain("\\u202e");

  request.mockClear().mockResolvedValueOnce(Response.json({ skill: "skl_example", version: 2 }, { status: 201 }));
  await main(["skills", "upload", "confirm", "sip_example", "sic_example", "--into", "skl_example"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(origin + importPath, expect.objectContaining({
    body: JSON.stringify({ previewId: "sip_example", skill: "sic_example", into: "skl_example" }),
  }));
  expect(JSON.parse(output.mock.calls[1]![0])).toEqual({ skill: "skl_example", version: 2 });
});

test("previews a single Markdown file and passes supplied metadata only at confirmation", async () => {
  const path = join(source(), "Synthetic notes.md");
  await writeFile(path, "Sort synthetic tiles.\n");
  await main(["skills", "upload", "preview", path]);
  expect(request).toHaveBeenCalledExactlyOnceWith(origin + importPath + "/preview", expect.objectContaining({
    body: JSON.stringify({ upload: { files: [{ path: "Synthetic notes.md", text: "Sort synthetic tiles.\n" }] } }),
  }));
  await main(["skills", "upload", "confirm", "sip_example", "sic_example", "--name", "tiles", "--description", "Sort tiles."]);
  expect(request).toHaveBeenLastCalledWith(origin + importPath, expect.objectContaining({
    body: JSON.stringify({ previewId: "sip_example", skill: "sic_example", name: "tiles", description: "Sort tiles." }),
  }));
});

test("refuses malformed and oversized files before contacting LittleDB", async () => {
  const path = join(source(), "SKILL.md");
  await writeFile(path, Buffer.from([0xff]));
  const argv = ["skills", "upload", "preview", path];
  await expect(main(argv)).rejects.toThrow("must be UTF-8");
  await writeFile(path, "x".repeat(64 * 1024 + 1));
  await expect(main(argv)).rejects.toThrow("at most 64 KiB");
  expect(request).not.toHaveBeenCalled();
});

test("refuses an origin mismatch, redirects and server-rejected credentials", async () => {
  const argv = ["skills", "upload", "confirm", "sip_example", "sic_example"];
  vi.stubEnv("LITTLEDB_URL", "https://another.example");
  await expect(main(argv)).rejects.toThrow("different LittleDB origin");
  expect(request).not.toHaveBeenCalled();
  vi.stubEnv("LITTLEDB_URL", undefined);
  request.mockResolvedValueOnce(Response.redirect("https://another.example", 307));
  await expect(main(argv)).rejects.toThrow("Redirects are disabled.");
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(Response.json({
    error: { message: `Run littledb login to upload organization skills. ${key}` },
  }, { status: 403 }));
  await expect(main(argv)).rejects.toThrow(/Run littledb login.*\[redacted\]/);
  expect(output).not.toHaveBeenCalled();
});
