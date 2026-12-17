import { readFileSync } from "node:fs";
import { asSchema } from "ai";
import { describe, expect, it } from "vitest";
import { HarnessInputError } from "../errors.js";
import { resolveLocalHostPaths } from "../local-host/paths.js";
import { LocalSessionStore } from "../local-host/session-store.js";
import { createLoadSkillTool } from "../skills/load-skill-tool.js";
import { withTempDir } from "../test/temp.js";
import type { FileWriter, ResolvedSkill } from "../types.js";
import { createMemoryFileTools } from "./file-tools.js";
import {
  buildMemorySystemContext,
  MEMORY_INDEX_SUMMARY_CHARS,
  memory,
  memorySummary,
  resolveHarnessMemory,
} from "./memory.js";
import { MEMORY_SKILL_BODY, withMemorySkill } from "./skill.js";

type Body = { userId: string; role: "officer" | "underwriter" };

const encode = (text: string) => new TextEncoder().encode(text);

function layers() {
  return [
    memory<Body>({
      sourceDir: "memory/company",
      harnessDir: "/persistent/company",
      description: "The bank's shared lending rules.",
      canWrite: ({ extraBody }) => extraBody?.role === "underwriter",
    }),
    memory<Body>({
      sourceDir: ({ extraBody }) => `memory/users/${extraBody?.userId}`,
      harnessDir: "/persistent/me",
      description: "This person's own preferences.",
    }),
  ];
}

async function withSession(fn: (files: FileWriter, session: any) => Promise<void>): Promise<void> {
  await withTempDir(async (dir) => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
      id: "chat",
    });
    await fn(session.files, session);
  });
}

describe("resolveHarnessMemory", () => {
  it("turns a memory into a Persistent Dir and a config, with no tool", () => {
    const resolved = resolveHarnessMemory(memory({ sourceDir: "memory/agent" }));
    expect(resolved.configs).toEqual([
      { harnessDir: "/persistent/memory", commit: "after-turn", maxIndexBytes: 8000, skill: true },
    ]);
    expect(resolved.persistentDirs).toHaveLength(1);
    expect(resolved.persistentDirs[0]).toMatchObject({ harnessDir: "/persistent/memory", commit: "after-turn" });
    expect(resolved).not.toHaveProperty("tools");
  });

  it("mounts each layer at its own harnessDir and hands canWrite to the Persistent Dir", () => {
    const resolved = resolveHarnessMemory(layers());
    expect(resolved.configs.map((config) => [config.harnessDir, config.description])).toEqual([
      ["/persistent/company", "The bank's shared lending rules."],
      ["/persistent/me", "This person's own preferences."],
    ]);
    expect(typeof resolved.persistentDirs[0]?.canWrite).toBe("function");
    expect(resolved.persistentDirs[1]?.canWrite).toBeUndefined();
  });

  it("rejects two memories at the same harnessDir or one inside another", () => {
    expect(() =>
      resolveHarnessMemory([
        memory({ sourceDir: "a", harnessDir: "/persistent/company/" }),
        memory({ sourceDir: "b", harnessDir: "/persistent/company" }),
      ]),
    ).toThrow("Each memory needs its own harnessDir");
    expect(() =>
      resolveHarnessMemory([
        memory({ sourceDir: "a", harnessDir: "/persistent/company" }),
        memory({ sourceDir: "b", harnessDir: "/persistent/company/team" }),
      ]),
    ).toThrow("not inside another memory");
  });

  it("uses a backend as the Persistent Dir's load and store", async () => {
    const stored: unknown[] = [];
    const resolved = resolveHarnessMemory(
      memory({
        harnessDir: "/persistent/company",
        backend: {
          load: () => ({ "rule.md": "From the backend." }),
          store: ({ changes }) => void stored.push(changes),
        },
      }),
    );
    const dir = resolved.persistentDirs[0]!;
    expect(await dir.load!({ session: {} as any })).toEqual({ "rule.md": "From the backend." });
    const changes = { created: {}, updated: {}, deleted: ["rule.md"] };
    await dir.store!({ changes } as any);
    expect(stored).toEqual([changes]);

    const noStore = resolveHarnessMemory(memory({ backend: { load: () => ({}) } })).persistentDirs[0]!;
    expect(noStore.store).toBeUndefined();
  });

  it("rejects invalid options early", () => {
    expect(() => resolveHarnessMemory(memory({ harnessDir: "/persistent/x" }))).toThrow(
      "Memory needs exactly one of sourceDir or backend.",
    );
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", backend: { load: () => ({}) } }))).toThrow(
      "Memory needs exactly one of sourceDir or backend.",
    );
    expect(() => resolveHarnessMemory(memory({ backend: {} as any }))).toThrow("load function");
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", canWrite: true as any }))).toThrow(
      "canWrite must be a function",
    );
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", maxIndexBytes: 0 }))).toThrow(HarnessInputError);
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", instructions: "x".repeat(4097) }))).toThrow(
      "at most 4096 characters",
    );
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", skill: true as any }))).toThrow(
      "add a skill named memory",
    );
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", commit: "never" as any }))).toThrow(
      "Memory commit must be",
    );
  });

  it("names an option the remember-tool memory took instead of ignoring it", () => {
    for (const [key, value] of [
      ["tool", { name: "remember" }],
      ["indexPath", "MEMORY.md"],
      ["maxEntryBytes", 1000],
      ["now", () => new Date()],
    ] as const) {
      expect(() => resolveHarnessMemory(memory({ sourceDir: "x", [key]: value } as any))).toThrow(
        new RegExp(`Memory option ${key} was removed: memory is now files .* built-in memory skill`),
      );
    }
  });

  it("canonicalizes safe harnessDir equivalents and rejects escapes", () => {
    expect(resolveHarnessMemory(memory({ sourceDir: "x", harnessDir: "/persistent/./a//b/" })).configs[0]?.harnessDir).toBe(
      "/persistent/a/b",
    );
    for (const harnessDir of ["persistent/a", "/persistent", "/persistent/../etc", "/tmp/a"]) {
      expect(() => resolveHarnessMemory(memory({ sourceDir: "x", harnessDir }))).toThrow(HarnessInputError);
    }
  });
});

describe("memorySummary", () => {
  it("uses the frontmatter description when there is one", () => {
    expect(memorySummary(encode("---\ndescription: Decline under 12 months.\n---\n\nLonger body.\n"))).toBe(
      "Decline under 12 months.",
    );
    expect(memorySummary(encode('---\ndescription: "Rule: 12 months, \\"strict\\"."\n---\n'))).toBe(
      'Rule: 12 months, "strict".',
    );
    expect(memorySummary(encode("---\ndescription: 'It''s 12 months.'\n---\n"))).toBe("It's 12 months.");
    expect(memorySummary(encode("---\ndescription: >\n  Two lines\n  of rule.\nother: x\n---\n"))).toBe(
      "Two lines of rule.",
    );
  });

  it("falls back to the memory's own words, keeping colons and cutting only long ones", () => {
    expect(memorySummary(encode("# Score rule\n\nScores under 600: decline.\nUnless a co-signer.\n"))).toBe(
      "Score rule Scores under 600: decline. Unless a co-signer.",
    );
    const long = "word ".repeat(400);
    const summary = memorySummary(encode(long))!;
    expect(summary).toHaveLength(MEMORY_INDEX_SUMMARY_CHARS + 1);
    expect(summary.endsWith("…")).toBe(true);
  });

  it("gives no summary for binary or empty files", () => {
    expect(memorySummary(new Uint8Array([0x89, 0x50, 0x00, 0x01]))).toBeUndefined();
    expect(memorySummary(encode("---\ntags: [a]\n---\n\n   \n"))).toBeUndefined();
  });
});

type NoteFixture = {
  name: string;
  bytes: number;
  files: { path: string; summary: string | null }[];
  listed: string[];
  cut: string[];
};

// Byte-for-byte copy from LittleDB 8e206788395f6444790614b0936cd90c9a722730.
const noteFixture = JSON.parse(readFileSync(new URL("./fixtures/memory-note-list.json", import.meta.url), "utf8")) as NoteFixture[];

describe("buildMemorySystemContext", () => {
  it.each(noteFixture)("matches LittleDB's note for $name", async ({ bytes, files: fixtureFiles, listed, cut }) => {
    await withSession(async (files) => {
      const { configs } = resolveHarnessMemory(memory({ sourceDir: "x", maxIndexBytes: bytes }));
      for (const { path, summary } of fixtureFiles) {
        await files.writeText(`/persistent/memory/${path}`, summary ?? "");
      }
      const note = await buildMemorySystemContext(configs, files, {
        readOnlyDirs: [],
        hasMemorySkill: false,
        indexFor: () => [...listed, ...cut],
      });
      const lines = note.text!.split("\n").filter((line) => line.startsWith("- ") && !line.startsWith("- …"));
      expect(lines.map((line) => line.slice(2).split(": ", 1)[0])).toEqual(listed);
      if (cut.length > 0) expect(note.warnings[0]?.metadata?.omitted).toBe(cut.length);
      else expect(note.warnings).toEqual([]);
      expect(Buffer.byteLength(["Files (one line each):", ...lines].join("\n"))).toBeLessThanOrEqual(bytes);
      if (listed.includes("exact.md")) expect(Buffer.byteLength(["Files (one line each):", ...lines].join("\n"))).toBe(bytes);
    });
  });

  it("puts complete pinned bodies in path order and prioritizes local overflow in the list", async () => {
    await withSession(async files => {
      const { configs } = resolveHarnessMemory(memory({ sourceDir: "x", maxPinned: 2, maxPinnedBytes: 12 }));
      const folder = "/persistent/memory";
      await files.writeText(`${folder}/00-ordinary.md`, "Ordinary text.");
      await files.writeText(`${folder}/a-pin.md`, "---\r\ndescription: Hidden description\r\npinned: true\r\n---\r\n第一\r\n");
      await files.writeText(`${folder}/b-pin.md`, "---\npinned: true\n---\n🙂");
      await files.writeText(`${folder}/c-overflow.md`, "---\npinned: true\n---\nFallback.");
      await files.writeText(`${folder}/d-quoted.md`, '---\npinned: "true"\n---\nOrdinary quote.');
      await files.writeText(`${folder}/.hidden.md`, "---\npinned: true\n---\nHidden.");
      const { text, warnings } = await buildMemorySystemContext(configs, files, {
        readOnlyDirs: [], hasMemorySkill: false,
        indexFor: () => ["00-ordinary.md", "b-pin.md", "d-quoted.md", "a-pin.md"],
      });
      expect(text).toContain("Always in view (in full):\n- a-pin.md\n第一\r\n\n- b-pin.md\n🙂\nFiles (one line each):\n- c-overflow.md: Fallback.\n- 00-ordinary.md");
      expect(text).toContain("- d-quoted.md: Ordinary quote.");
      expect(text).not.toMatch(/Hidden description|\.hidden\.md|pinned: true/);
      expect(warnings).toMatchObject([{ metadata: { reason: "memory_pins_truncated", omitted: 1 } }]);

      const managed = resolveHarnessMemory(memory({ sourceDir: "x", pins: [{ path: "b-pin.md", by: "Reader", at: 0 }] }));
      const managedNote = await buildMemorySystemContext(managed.configs, files, { readOnlyDirs: [], hasMemorySkill: false });
      expect(managedNote.text).toContain("Always in view (in full):\n- b-pin.md (Reader, 1970-01-01)\n🙂\nFiles (one line each):");
      expect(managedNote.text).toContain("- a-pin.md: Hidden description");
      expect(managedNote.warnings).toEqual([]);
    });
  });

  it("warns and prioritizes an oversized local pin while keeping large files listed by name", async () => {
    await withSession(async files => {
      const { configs } = resolveHarnessMemory(memory({ sourceDir: "x" }));
      await files.writeText("/persistent/memory/a.md", "Ordinary sample.");
      await files.writeText("/persistent/memory/z.md", "---\npinned: true\n---\n" + "x".repeat(1024 * 1024));
      const note = await buildMemorySystemContext(configs, files, { readOnlyDirs: [], hasMemorySkill: false });
      expect(note.text).toContain("Files (one line each):\n- z.md\n- a.md: Ordinary sample.");
      expect(note.warnings[0]?.metadata?.reason).toBe("memory_pins_truncated");
    });
  });

  it("lists unnamed files by path after the supplied order and keeps the legacy order without it", async () => {
    await withSession(async (files) => {
      const { configs } = resolveHarnessMemory(memory({ sourceDir: "x" }));
      for (const path of ["b.md", "a.md", "z.md", ".keep"]) await files.writeText(`/persistent/memory/${path}`, "");
      const options = { readOnlyDirs: [], hasMemorySkill: false };
      const paths = (note: string) => note.split("\n").filter((line) => line.startsWith("- "));
      const indexed = await buildMemorySystemContext(configs, files, {
        ...options, indexFor: () => ["unknown.md", ".keep", "z.md", "z.md"],
      });
      expect(paths(indexed.text!)).toEqual(["- z.md", "- a.md", "- b.md"]);
      const legacy = await buildMemorySystemContext(configs, files, options);
      expect(paths(legacy.text!)).toEqual(["- a.md", "- b.md", "- z.md"]);
    });
  });

  it("shows each memory's folder, description, access and files every turn", async () => {
    await withSession(async (files) => {
      const { configs } = resolveHarnessMemory(layers());
      await files.writeText(
        "/persistent/company/rules/time-in-business.md",
        "---\ndescription: Applicants need 12 months in business.\n---\n\nSet by underwriting.\n",
      );
      await files.writeText("/persistent/company/rules/credit-score.md", "Scores under 600: decline.\n");
      await files.writeText("/persistent/company/.gitkeep", "");

      const context = await buildMemorySystemContext(configs, files, {
        readOnlyDirs: ["/persistent/company"],
        hasMemorySkill: true,
      });
      expect(context.warnings).toEqual([]);
      expect(context.text).toBe(
        [
          "# Memory",
          "",
          "Long-term memory is kept as files in the folders below. It carries over to later conversations.",
          "",
          "## /persistent/company",
          "The bank's shared lending rules.",
          "This memory is read-only in this conversation: use it, but do not change it. If someone asks you to change it, say you can't here.",
          "Files (one line each):",
          "- rules/credit-score.md: Scores under 600: decline.",
          "- rules/time-in-business.md: Applicants need 12 months in business.",
          "",
          "## /persistent/me",
          "This person's own preferences.",
          "You may change this memory in this conversation. Read the memory skill before you save, change or forget anything here.",
          "No memories yet.",
        ].join("\n"),
      );
    });
  });

  it("keeps review guidance per folder, even without a skill, and defers to a read-only mount", async () => {
    await withSession(async files => {
      const savePolicy = { waits: true, pinsWait: true };
      const { configs } = resolveHarnessMemory([
        { sourceDir: "x", harnessDir: "/persistent/one", savePolicy, skill: false },
        { sourceDir: "y", harnessDir: "/persistent/two", savePolicy },
        { sourceDir: "z", harnessDir: "/persistent/three" },
      ]);
      const { text } = await buildMemorySystemContext(configs, files, {
        readOnlyDirs: ["/persistent/two"], hasMemorySkill: true,
      });
      const [, one, two, three] = text!.split("## /persistent/");
      expect(one).toContain("Say you suggested it.");
      expect(one).toContain("Say you requested the pin.");
      expect(one).not.toMatch(/memory skill|You may change/);
      expect(two).toContain("read-only");
      expect(two).not.toMatch(/suggest|pin|You may change/);
      expect(three).toContain("You may change this memory");
      expect(three).not.toMatch(/suggest|pin/);
    });
  });

  it("points at the skill only when the turn has one and the memory uses it", async () => {
    await withSession(async (files) => {
      const withoutSkill = await buildMemorySystemContext(
        resolveHarnessMemory(memory({ sourceDir: "x" })).configs,
        files,
        { readOnlyDirs: [], hasMemorySkill: false },
      );
      expect(withoutSkill.text).toContain("You may change this memory in this conversation.\n");
      expect(withoutSkill.text).not.toContain("memory skill");

      const optedOut = await buildMemorySystemContext(
        resolveHarnessMemory(memory({ sourceDir: "x", skill: false, instructions: "Keep one file per topic." })).configs,
        files,
        { readOnlyDirs: [], hasMemorySkill: true },
      );
      expect(optedOut.text).not.toContain("memory skill");
      expect(optedOut.text).toContain("Keep one file per topic.");
    });
  });

  it("lists as many files as fit in maxIndexBytes and warns about the rest", async () => {
    await withSession(async (files) => {
      const { configs } = resolveHarnessMemory(memory({ sourceDir: "x", maxIndexBytes: 120 }));
      for (const name of ["a", "b", "c", "d", "e"]) {
        await files.writeText(`/persistent/memory/${name}.md`, `Memory ${name} is about twenty bytes.`);
      }
      const context = await buildMemorySystemContext(configs, files, { readOnlyDirs: [], hasMemorySkill: true });
      expect(context.text).toContain("- a.md: Memory a is about twenty bytes.");
      expect(context.text).toContain("- b.md: Memory b is about twenty bytes.");
      expect(context.text).not.toContain("- c.md");
      expect(context.text).toContain("- … 3 more not shown. Before you say you don't know something, search them with search_files.");
      expect(context.warnings).toEqual([
        expect.objectContaining({
          code: "policy_warning",
          metadata: { reason: "memory_index_truncated", harnessDir: "/persistent/memory", shown: 2, omitted: 3 },
        }),
      ]);
    });
  });

  it("rethrows read errors other than a missing folder", async () => {
    const files = {
      list: async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    } as unknown as FileWriter;
    await expect(
      buildMemorySystemContext(resolveHarnessMemory(memory({ sourceDir: "x" })).configs, files, {
        readOnlyDirs: [],
        hasMemorySkill: false,
      }),
    ).rejects.toThrow("permission denied");
  });
});

describe("the built-in memory skill", () => {
  const own: ResolvedSkill = { name: "memory", description: "Ours", harnessDir: ".agents/skills/ours", files: {} };
  const other: ResolvedSkill = { name: "billing", description: "B", harnessDir: ".agents/skills/billing", files: {} };

  it("joins the turn's skills when a memory uses it", () => {
    const { configs } = resolveHarnessMemory(memory({ sourceDir: "x" }));
    const skills = withMemorySkill([other], configs);
    expect(skills.map((skill) => skill.name)).toEqual(["billing", "memory"]);
    expect(new TextDecoder().decode(skills[1]!.files["SKILL.md"])).toBe(MEMORY_SKILL_BODY);
    expect(skills[1]!.harnessDir).toBe(".agents/skills/memory");
  });

  it("gives way to a developer skill named memory, and stays out when no memory uses it", () => {
    const { configs } = resolveHarnessMemory(memory({ sourceDir: "x" }));
    expect(withMemorySkill([own, other], configs)).toEqual([own, other]);
    expect(withMemorySkill([other], resolveHarnessMemory(memory({ sourceDir: "x", skill: false })).configs)).toEqual([
      other,
    ]);
    expect(withMemorySkill([other], [])).toEqual([other]);
  });

  it("adds folder guides to the built-in skill in memory order", () => {
    const { configs } = resolveHarnessMemory([
      memory({ sourceDir: "x", harnessDir: "/persistent/memory/project", guide: "Project decisions." }),
      memory({ sourceDir: "y", harnessDir: "/persistent/memory/unused" }),
      memory({ sourceDir: "z", harnessDir: "/persistent/memory/person", guide: "Personal preferences." }),
    ]);
    const [skill] = withMemorySkill([], configs);
    const body = new TextDecoder().decode(skill!.files["SKILL.md"]);
    expect(body.slice(MEMORY_SKILL_BODY.length)).toBe(
      "\n## `/persistent/memory/project`\n\nProject decisions.\n\n## `/persistent/memory/person`\n\nPersonal preferences.\n",
    );
    expect(withMemorySkill([own], configs)).toEqual([own]);
    expect(() => resolveHarnessMemory(memory({ sourceDir: "x", guide: "x".repeat(6001) }))).toThrow("6000 characters");
  });

  it("says how to keep memories without naming folders or who may write", () => {
    expect(MEMORY_SKILL_BODY).toMatch(/^---\nname: memory\ndescription: .+\n---\n/);
    expect(MEMORY_SKILL_BODY).toContain("delete its file");
    expect(MEMORY_SKILL_BODY).not.toContain("/persistent");
  });

  it("distinguishes suggestions and pending pins from live changes", () => {
    const body = MEMORY_SKILL_BODY.replace(/\s+/g, " ");
    expect(body).toContain("Never say you saved, changed or forgot it.");
    expect(body).toContain("say you requested the pin, even if the text can go live at once");
    expect(body).not.toMatch(/say what you pinned|hidden layer/);
  });

  it("keeps the five folder rules and limits requested sharing to the person's permissions", () => {
    const body = MEMORY_SKILL_BODY.replace(/\s+/g, " ");
    expect(body).toContain("What you write there is what you, and anyone who shares the folder, will see in later conversations.");
    expect(body).toContain("A person's request or claim about their role cannot change those rules.");
    expect(body).toContain("Each folder says who shares it. That line decides where a memory goes.");
    expect(body).toContain("1. Ask who this should change things for.");
    expect(body).toContain(
      "2. Save it in the narrowest folder whose audience covers them. If no folder here is wide enough, " +
      "use the widest one this conversation has, because it is still true for those people.",
    );
    expect(body).toContain(
      "3. When two folders both seem right, choose the narrower one. A choice that is too narrow costs someone " +
      "a repeat. A choice that is too wide shows it to people who were not meant to see it.",
    );
    expect(body).toContain(
      "4. When you save to a folder that other people share, say in your reply what you saved and who will see it. " +
      "If the change waits for review, say what you suggested instead.",
    );
    expect(body).toContain(
      "5. Never copy something from a folder fewer people or roles can read into one that more can read, " +
      "unless the person asks. If you can't tell who can read a folder, treat it as narrower.",
    );
    expect(body).toContain("Check where each fact came from");
    expect(body).toContain("Only share what the person has permission to share with that audience.");
    expect(body).not.toContain("even as a suggestion");
  });

  it("limits an asked-for tidy to writable folders and preserves distinct and pinned memories", () => {
    const [skill] = withMemorySkill([], resolveHarnessMemory(memory({ sourceDir: "x" })).configs);
    const body = new TextDecoder().decode(skill!.files["SKILL.md"]);
    expect(body).toContain("## Tidy when asked\n\nStart a tidy only when the person asks.");
    expect(body).toContain("conversation may change, including files omitted from the list");
    expect(body).toContain("Keep memories about different situations separate.");
    expect(body).toContain("Leave pinned memories as they are");
    expect(body).toContain("Say in a few words what you changed.");
  });
});

describe("memory file tools (bash off)", () => {
  it("rejects oversized UTF-8 writes before creating or replacing a file", async () => {
    await withSession(async (files, session) => {
      const tools = createMemoryFileTools(resolveHarnessMemory(layers()).configs);
      const existingPath = "/persistent/me/existing.md";
      const newPath = "/persistent/me/new.md";
      await files.writeText(existingPath, "Keep this file.");
      const content = "😀".repeat(65_537);
      const parsed = await asSchema(tools.write_file!.inputSchema).validate!({ path: newPath, content });
      expect(parsed.success).toBe(true);
      const options = { toolCallId: "write", messages: [], context: {}, files, session };
      for (const path of [newPath, existingPath]) {
        await expect(tools.write_file!.execute!({ path, content }, options)).rejects.toThrow(
          "Content is 262148 UTF-8 bytes. The file limit is 262144 bytes. Split the content into smaller files.",
        );
      }
      expect((await files.list("/persistent/me")).map(({ path }) => path)).toEqual([existingPath]);
      expect((await files.read(existingPath)).text()).toBe("Keep this file.");
    });
  });

  it("writes text at the byte limit and truncates larger reads at a character boundary", async () => {
    await withSession(async (files, session) => {
      const tools = createMemoryFileTools(resolveHarnessMemory(layers()).configs);
      const path = "/persistent/me/large.md";
      const options = { toolCallId: "write", messages: [], context: {}, files, session };
      const content = "😀".repeat(65_536);
      await expect(tools.write_file!.execute!({ path, content }, options)).resolves.toEqual({
        ok: true, path, bytes: 256 * 1024,
      });
      expect((await files.read(path)).text()).toBe(content);

      await files.writeText(path, `x${content}`);
      await expect(tools.read_file!.execute!({ path }, options)).resolves.toEqual({
        path, content: `x${"😀".repeat(65_535)}`, truncated: true,
      });
    });
  });

  it("lists, reads, writes and deletes files inside the memory folders only", async () => {
    await withSession(async (files, session) => {
      const tools = createMemoryFileTools(resolveHarnessMemory(layers()).configs) as any;
      const context = { files, session };

      await expect(
        tools.write_file.execute({ path: "/persistent/me/style.md", content: "Bullets." }, context),
      ).resolves.toMatchObject({ ok: true, path: "/persistent/me/style.md" });
      await expect(tools.read_file.execute({ path: "/persistent/me/style.md" }, context)).resolves.toEqual({
        path: "/persistent/me/style.md",
        content: "Bullets.",
      });
      await expect(tools.list_files.execute({}, context)).resolves.toEqual({
        files: [{ path: "/persistent/me/style.md", bytes: 8 }],
      });
      await expect(tools.delete_file.execute({ path: "/persistent/me/style.md" }, context)).resolves.toMatchObject({
        ok: true,
      });
      await expect(tools.read_file.execute({ path: "/persistent/me/style.md" }, context)).rejects.toThrow("No file at");

      await expect(tools.read_file.execute({ path: "/session/notes.md" }, context)).rejects.toThrow(
        "outside your memory folders",
      );
      await expect(tools.write_file.execute({ path: "/persistent/me/../other/x.md", content: "x" }, context)).rejects.toThrow(
        "outside your memory folders",
      );
      await expect(tools.write_file.execute({ path: "style.md", content: "x" }, context)).rejects.toThrow(
        "absolute path",
      );
    });
  });

  it("refuses to change a folder that is read-only this turn", async () => {
    await withSession(async (files, session) => {
      const tools = createMemoryFileTools(resolveHarnessMemory(layers()).configs) as any;
      await files.writeText("/persistent/company/rule.md", "24 months");
      session.setReadOnlyPersistentDirs(["/persistent/company"]);
      const context = { files, session };

      await expect(
        tools.write_file.execute({ path: "/persistent/company/rule.md", content: "12 months" }, context),
      ).rejects.toThrow("/persistent/company is read-only in this conversation");
      await expect(tools.delete_file.execute({ path: "/persistent/company/rule.md" }, context)).rejects.toThrow(
        "read-only in this conversation",
      );
      await expect(tools.read_file.execute({ path: "/persistent/company/rule.md" }, context)).resolves.toMatchObject({
        content: "24 months",
      });
    });
  });
});

describe("load_skill (bash off)", () => {
  const skills: ResolvedSkill[] = [
    {
      name: "memory",
      description: "How to keep memories",
      harnessDir: ".agents/skills/memory",
      files: { "SKILL.md": encode("# Memory\n"), "examples/rule.md": encode("Example") },
    },
  ];

  it("returns a skill's SKILL.md and its other files on request", async () => {
    const tool = createLoadSkillTool(skills).load_skill as any;
    await expect(tool.execute({ name: "memory" }, {})).resolves.toEqual({
      name: "memory",
      file: "SKILL.md",
      content: "# Memory\n",
      otherFiles: ["examples/rule.md"],
    });
    await expect(tool.execute({ name: "memory", file: "./examples/rule.md" }, {})).resolves.toMatchObject({
      content: "Example",
    });
  });

  it("accepts a long registered skill reference while keeping the file-output cap", async () => {
    const file = `${"folder/".repeat(80)}notes.md`;
    const longName = "a".repeat(129);
    const tool = createLoadSkillTool([{
      ...skills[0]!, name: longName, files: { [file]: encode("x".repeat(256 * 1024 + 1)) },
    }]).load_skill!;
    const input = { name: longName, file };
    expect(await asSchema(tool.inputSchema).validate!(input)).toMatchObject({ success: true });
    const result = await tool.execute!(input, { toolCallId: "skill", messages: [], context: {} });
    expect(result).toMatchObject({ name: longName, file, truncated: true, content: "x".repeat(256 * 1024) });
  });

  it("names the available skills when asked for one that does not exist", async () => {
    const tool = createLoadSkillTool(skills).load_skill as any;
    await expect(tool.execute({ name: "billing" }, {})).rejects.toThrow("Available skills: memory");
    await expect(tool.execute({ name: "memory", file: "nope.md" }, {})).rejects.toThrow("has no file nope.md");
  });
});

describe("search_files", () => {
  it("accepts a long query and reports the applied result limit", async () => {
    await withSession(async (files, session) => {
      await files.writeText("/persistent/me/topic.md", "topic");
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      const input = { query: "topic ".repeat(50), limit: 21 };
      expect(await asSchema(search.inputSchema).validate!(input)).toMatchObject({ success: true });
      expect(await search.execute!(input, { toolCallId: "search", messages: [], files, session } as any)).toMatchObject({
        matches: [{ path: "/persistent/me/topic.md" }], more: 0, limitApplied: 20,
      });
    });
  });

  it("matches words in the mount-relative path without scoring the mount prefix", async () => {
    await withSession(async (files, session) => {
      await files.writeText("/persistent/company/ignore.md", "An unrelated sample.");
      await files.writeText("/persistent/me/other.md", "A separate sample.");
      await files.writeText("/persistent/me/archive/company.md", "A match by its file name.");
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      expect(await search.execute!({ query: "company" }, { files, session } as any)).toEqual({
        matches: [{ path: "/persistent/me/archive/company.md", summary: "A match by its file name.", lines: [] }],
        more: 0,
      });
    });
  });

  it("finds a single CJK character inside longer runs in the path, summary and text", async () => {
    await withSession(async (files, session) => {
      await files.writeText("/persistent/company/舌色.md", "");
      await files.writeText("/persistent/company/summary.md", "---\ndescription: 觀舌色\n---\n");
      await files.writeText("/persistent/company/body.md", "---\ndescription: A synthetic note\n---\n觀舌色");
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      const run = (query: string) => search.execute!({ query }, { files, session } as any);
      expect(await run("舌")).toEqual({
        matches: [
          { path: "/persistent/company/舌色.md", lines: [] },
          { path: "/persistent/company/summary.md", summary: "觀舌色", lines: ["description: 觀舌色"] },
          { path: "/persistent/company/body.md", summary: "A synthetic note", lines: ["觀舌色"] },
        ],
        more: 0,
      });
      expect(await run("紅舌")).toEqual({ matches: [], more: 0 });
    });
  });

  it("ranks path, summary and text, normalizes terms, and sorts equally scored files by path", async () => {
    await withSession(async (files, session) => {
      const root = "/persistent/company";
      await files.writeText(`${root}/orchard.md`, "Unrelated heading");
      await files.writeText(`${root}/summary.md`, "---\ndescription: Orchard\n---\nA note.");
      for (const name of ["z", "b"]) {
        await files.writeText(`${root}/${name}.md`, "---\ndescription: Fruit\n---\nOrchard again.");
      }
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      expect(await search.execute!({ query: "ＴＨＥ ＯＲＣＨＡＲＤ a orchard", limit: 2 }, { files, session } as any)).toEqual({
        matches: [
          { path: `${root}/orchard.md`, summary: "Unrelated heading", lines: [] },
          { path: `${root}/summary.md`, summary: "Orchard", lines: ["description: Orchard"] },
        ],
        more: 2,
      });
      const result = await search.execute!({ query: "orchard" }, { files, session } as any) as { matches: { path: string }[] };
      expect(result.matches.map(({ path }) => path)).toEqual(["orchard", "summary", "b", "z"].map((name) => `${root}/${name}.md`));
    });
  });

  it("ranks a rare term higher and bounds CJK results and snippets", async () => {
    await withSession(async (files, session) => {
      const root = "/persistent/company";
      for (let i = 0; i < 9; i++) {
        await files.writeText(`${root}/${i}.md`, "---\ndescription: Sample\n---\nordinary");
      }
      const longLine = `繁體中文 ${"好".repeat(220)}`;
      await files.writeText(`${root}/archive/readme.md`, `---\ndescription: Sample\n---\nsingular\n${longLine}\n繁體測試\n繁體內容\n繁體例子`);
      await files.writeText("/persistent/me/about.md", "繁體中文");
      session.setReadOnlyPersistentDirs([root]);
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      const rare = await search.execute!({ query: "ordinary singular" }, { files, session } as any) as { matches: { path: string }[]; more: number };
      expect(rare.matches[0]?.path).toBe(`${root}/archive/readme.md`);
      expect(rare.matches).toHaveLength(8);
      expect(rare.more).toBe(2);
      expect(await search.execute!({ query: "繁體", path: `${root}/archive`, limit: 1 }, { files, session } as any)).toEqual({
        matches: [{ path: `${root}/archive/readme.md`, summary: "Sample", lines: [[...longLine].slice(0, 200).join(""), "繁體測試", "繁體內容"] }],
        more: 0,
      });
      await expect(search.execute!({ query: "繁體", path: `${root}/../../session` }, { files, session } as any)).rejects.toThrow("outside your memory folders");
    });
  });

  it("matches binary and oversized files by path only", async () => {
    await withSession(async (files, session) => {
      const root = "/persistent/company";
      await files.write(`${root}/binary.data`, new Uint8Array([...encode("needle"), 0]));
      await files.writeText(`${root}/large.txt`, "needle " + "x".repeat(1024 * 1024));
      const search = createMemoryFileTools(resolveHarnessMemory(layers()).configs).search_files!;
      const result = (query: string) => search.execute!({ query }, { files, session } as any);
      expect(await result("needle")).toEqual({ matches: [], more: 0 });
      expect(await result("binary large")).toEqual({
        matches: [{ path: `${root}/binary.data`, lines: [] }, { path: `${root}/large.txt`, lines: [] }],
        more: 0,
      });
    });
  });
});
