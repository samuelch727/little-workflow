import { readFileSync, readdirSync } from "node:fs";
import { join, matchesGlob, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { parseParityFile } from "./migrate-check.js";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const skillDirectory = join(repository, "skills", "littledb-migrate");
const fixtureDirectory = join(repository, "migration-fixtures");
const sources = ["vercel-ai-sdk", "openai-agents-sdk", "langgraph"];

test("migration skill has versioned front matter, linked references and fewer than 1,000 words", () => {
  const skill = readFileSync(join(skillDirectory, "SKILL.md"), "utf8");
  const frontMatter = /^---\r?\n([\s\S]+?)\r?\n---\r?\n/.exec(skill)?.[1];
  expect(frontMatter).toBeDefined();
  expect(frontMatter).toMatch(/^name: littledb-migrate$/m);
  expect(frontMatter).toMatch(/^description: \S.+$/m);
  const { version } = JSON.parse(readFileSync(join(repository, "packages/littledb-client/package.json"), "utf8"));
  expect(/^metadata:\r?\n  version: "([^"]+)"$/m.exec(frontMatter ?? "")?.[1]).toBe(version);

  const references = new Set([...skill.matchAll(/\]\((references\/[^)]+)\)/g)].map((match) => match[1]));
  const files = readdirSync(join(skillDirectory, "references")).map((file) => `references/${file}`);
  expect(references.size).toBe(9);
  expect(references).toEqual(new Set(files));
  expect(skill.trim().split(/\s+/).length).toBeLessThan(1_000);
});

test.each(sources)("%s fixture has five recorded cases accepted by parseParityFile", (source) => {
  const contents = readFileSync(join(fixtureDirectory, source, "littledb-migration/parity.jsonl"), "utf8");
  const cases = parseParityFile(contents);
  expect(cases).toHaveLength(5);
  expect(new Set(cases.map(({ id }) => id)).size).toBe(cases.length);
  expect(cases.some(({ input }) => typeof input === "object" && input.messages.length > 1)).toBe(true);
});

test("workspace package globs exclude all migration fixture paths", () => {
  const workspace = readFileSync(join(repository, "pnpm-workspace.yaml"), "utf8");
  const packages = /^packages:[ \t]*(?:#[^\r\n]*)?\r?\n((?:[ \t]+[^\r\n]*\r?\n)+)/m.exec(workspace)?.[1];
  expect(packages, "Expected a block list of workspace package globs").toBeDefined();
  const globs = (packages ?? "").trimEnd().split(/\r?\n/).filter((line) => !/^\s*(#|$)/.test(line)).map((line) => {
    const entry = /^\s*-\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:#.*)?$/.exec(line);
    expect(entry, `Unsupported workspace glob: ${line}`).toBeTruthy();
    return entry?.[1] ?? entry?.[2] ?? entry?.[3] ?? "";
  });
  const includes = globs.filter((glob) => !glob.startsWith("!"));
  const excludes = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  expect(includes.length).toBeGreaterThan(0);

  const paths = readdirSync(fixtureDirectory, { encoding: "utf8", recursive: true }).map((path) =>
    `migration-fixtures/${path.split(sep).join("/")}`);
  for (const path of ["migration-fixtures", ...paths]) {
    const included = includes.some((glob) => matchesGlob(path, glob));
    const excluded = excludes.some((glob) => matchesGlob(path, glob));
    expect(included && !excluded, `${path} falls inside the pnpm workspace`).toBe(false);
  }
});
