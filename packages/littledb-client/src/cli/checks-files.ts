import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { CliError } from "./auth.js";

export const CASE_ID = "littledb.caseId";
const CASE_PARAMS = "littledb.params";
const name = z.string().trim().min(1).max(200);
const availableName = (value: string) => !/^littledb\.obligation(?:\.|$)/.test(value);
const scoreName = z.string().refine(availableName).optional();
const judgeModel = z.string().transform((value, ctx) => {
  if (!value) return value;
  const text = value.trim();
  const slash = text.indexOf("/");
  const connection = slash < 0 ? (text.toLowerCase().startsWith("deepseek-") ? "deepseek" : "anthropic") : text.slice(0, slash);
  const model = slash < 0 ? text : text.slice(slash + 1);
  if (!/^[a-z0-9-]{2,32}$/.test(connection) || !model || /[\u0000-\u0020\u007f]/u.test(model)) {
    ctx.addIssue({ code: "custom", message: "Use <connection-name>/<model-id>." });
    return z.NEVER;
  }
  return `${connection}/${model}`;
});

// Match the pinned server's evaluator config, including the defaults it returns on list.
const judge = z.strictObject({
  rubric: z.string().min(10).max(20_000),
  scoreName: z.string().max(200).refine(availableName).optional(),
  scale: z.enum(["binary", "scale"]).default("binary"),
  pass: z.string().min(10).max(2_000).optional(),
  fail: z.string().min(10).max(2_000).optional(),
  applies: z.string().min(1).max(2_000).optional(),
  examples: z.array(z.strictObject({
    input: z.string().max(2_000), output: z.string().max(2_000),
    verdict: z.enum(["pass", "fail", "n/a"]), why: z.string().max(500),
    traceId: z.string().max(200).optional(), sessionId: z.string().max(200).optional(),
    issueIds: z.array(z.string().max(200)).max(100).optional(),
  })).max(6).optional(),
  model: judgeModel.optional(),
  maxRequestBytes: z.number().int().min(1_024).max(1_000_000).default(65_536),
  includeSteps: z.boolean().default(true),
  includeContext: z.union([z.boolean(), z.array(z.string().min(1).max(200)).min(1).max(100)]).default(false),
});
const spec = z.strictObject({
  id: z.string().min(1).max(200), hash: z.string().min(1).max(200),
  inputHashes: z.array(z.string().min(1).max(200)).min(1).max(2_000),
  provenance: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("spec"), id: z.string().min(1).max(200), hash: z.string().min(1).max(200) }),
    z.strictObject({ kind: z.literal("person"), actor: z.string().min(1).max(200) }),
    z.strictObject({ kind: z.literal("model"), model: z.string().optional() }),
  ]),
}).optional();
const path = z.string().min(1).max(200);
const scalar = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);
const condition = z.strictObject({
  eq: scalar.optional(), ne: scalar.optional(),
  gt: z.number().optional(), gte: z.number().optional(), lt: z.number().optional(), lte: z.number().optional(),
  in: z.array(scalar).max(100).optional(), contains: z.string().min(1).max(500).optional(),
  matches: z.string().min(1).max(500).optional(), exists: z.boolean().optional(),
}).refine(value => Object.keys(value).length > 0);
const paths = z.array(path).min(1).max(100);
const where = z.record(path, condition).refine(value => Object.keys(value).length > 0);
const dataRules = z.array(z.strictObject({
  name: z.string().min(1).max(200), message: z.string().min(1).max(2_000).optional(),
  when: z.strictObject({
    each: path.optional(), where: where.optional(),
    count: z.strictObject({ of: path, where: where.optional(), is: condition }).optional(),
    blank: paths.optional(), repeats: path.optional(),
    unseen: z.strictObject({ field: path, id: path, where: where.optional() }).optional(),
    says: z.strictObject({ terms: paths, in: paths }).optional(),
  }).refine(({ each, repeats, unseen, ...rest }) =>
    (repeats || unseen || Object.keys(rest).length > 0) && (each || (!repeats && !unseen))),
})).min(1).max(100);
const codeFields = { scoreName, spec };
const containsFields = { ...codeFields, value: z.string(), caseSensitive: z.boolean().default(false) };
const code = z.discriminatedUnion("check", [
  z.strictObject({ check: z.literal("contains"), ...containsFields }),
  z.strictObject({ check: z.literal("not_contains"), ...containsFields }),
  z.strictObject({ check: z.literal("not_contains_terms"), termsPath: z.string().min(1).max(200), ...codeFields }),
  z.strictObject({ check: z.literal("regex"), pattern: z.string(), mode: z.enum(["must_match", "must_not_match"]).optional(),
    flags: z.string().default("i"), ...codeFields }),
  z.strictObject({ check: z.literal("equals_expected"), ...codeFields }),
  z.strictObject({ check: z.literal("json_valid"), ...codeFields }),
  z.strictObject({ check: z.literal("matches_output_shape"), ...codeFields }),
  z.strictObject({
    check: z.literal("data_rules"), tool: z.string().min(1).max(200).optional(), over: z.literal("run").optional(), rules: dataRules, ...codeFields,
  }).refine(({ tool, over }) => !tool || !over, { path: ["over"] }),
  z.strictObject({ check: z.literal("max_cost"), usd: z.number().min(0), ...codeFields }),
  z.strictObject({ check: z.literal("max_latency"), ms: z.number().min(0), ...codeFields }),
]);
const rules = z.strictObject({
  scoreName: z.string().max(200).refine(availableName).optional(),
  labels: z.strictObject({ path, id: path, describe: z.array(path).min(1).max(50) }),
  seenPath: path.optional(),
  known: z.array(path).max(100).optional(),
  instructions: z.string().min(1).max(20_000).optional(),
  model: judgeModel.optional(),
  maxRequestBytes: z.number().int().min(1_024).max(1_000_000).default(65_536),
  rules: z.array(z.strictObject({
    name: z.string().min(1).max(200), message: z.string().min(1).max(2_000).optional(),
    when: z.union([
      z.strictObject({ label: z.record(path, condition), unseen: path.optional() }),
      z.strictObject({ unlabelled: z.literal(true) }),
    ]),
  })).min(1).max(100),
});
const evaluatorFields = {
  name: name.refine(availableName), sampleRate: z.number().min(0).max(1).default(0),
  enabled: z.boolean().default(true), role: z.enum(["watch", "gate"]).default("gate"),
};
const evaluator = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("judge"), config: judge, ...evaluatorFields }),
  z.strictObject({ kind: z.literal("code"), config: code, ...evaluatorFields }),
  z.strictObject({ kind: z.literal("rules"), config: rules, ...evaluatorFields }),
]);
const testCase = z.strictObject({
  id: z.string().refine(value => value.trim().length > 0),
  input: z.json(),
  expected: z.json().optional(),
  split: z.enum(["dev", "holdout"]).default("dev"),
  metadata: z.record(z.string(), z.json()).default({}),
  params: z.unknown().optional(),
});

export type Evaluator = z.infer<typeof evaluator>;
export type CheckCase = Omit<z.infer<typeof testCase>, "params"> & { line: number };
export type CheckFile =
  | { kind: "eval"; file: string; body: Evaluator }
  | { kind: "dataset"; file: string; name: string; cases: CheckCase[] }
  | { kind: "guardrail"; file: string; text: string };
type CheckDirectory = "evals" | "cases" | "guardrails";

function invalid(location: string, field: string, reason: string): never {
  throw new CliError(`${location}: ${field}: ${reason}.`);
}

function checked<T>(schema: z.ZodType<T>, value: unknown, location: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const path = issue.path.map(String);
  if (issue.code === "unrecognized_keys") path.push(issue.keys[0]!);
  return invalid(location, path.join(".") || "file", issue.code === "unrecognized_keys" ? "unknown field" : "invalid or missing value");
}

function json(text: string, location: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return invalid(location, "JSON", "invalid syntax");
  }
}

async function entries(folder: string, directory: CheckDirectory, extension: string) {
  const path = join(folder, directory);
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    return invalid(directory, "directory", "could not read");
  });
  if (!entry) return [];
  if (!entry.isDirectory()) return invalid(directory, "directory", "expected a regular directory");
  const children = await readdir(path, { withFileTypes: true }).catch(() => invalid(directory, "directory", "could not read"));
  return children.filter(child => child.name.endsWith(extension)).map(child => {
    const file = `${directory}/${child.name}`;
    if (!child.isFile()) return invalid(file, "file", "expected a regular file");
    return file;
  }).sort();
}

async function fileList(folder: string) {
  const root = await lstat(folder).catch(() => undefined);
  if (!root?.isDirectory() && !root?.isSymbolicLink()) throw new CliError("Choose a readable checks folder.");
  const [evals, datasets, guardrails] = await Promise.all([
    entries(folder, "evals", ".json"), entries(folder, "cases", ".jsonl"), entries(folder, "guardrails", ".md"),
  ]);
  return { evals, datasets, guardrails };
}

export async function hasCheckFiles(folder: string) {
  const { evals, datasets, guardrails } = await fileList(folder);
  return evals.length + datasets.length + guardrails.length > 0;
}

export async function readCheckFiles(folder: string): Promise<CheckFile[]> {
  const { evals, datasets, guardrails } = await fileList(folder);
  const text = (file: string) => readFile(join(folder, file), "utf8").catch(() => invalid(file, "file", "could not read"));
  const files: CheckFile[] = [];
  const seenEvals = new Set<string>();
  for (const file of evals) {
    const body = checked(evaluator, json(await text(file), file), file);
    if (seenEvals.has(body.name)) invalid(file, "name", "duplicate evaluator name");
    seenEvals.add(body.name);
    files.push({ kind: "eval", file, body });
  }
  const seenDatasets = new Set<string>();
  for (const file of datasets) {
    const dataset = checked(name, basename(file, ".jsonl"), file);
    if (seenDatasets.has(dataset)) invalid(file, "name", "duplicate dataset name");
    seenDatasets.add(dataset);
    const lines = (await text(file)).split(/\r?\n/);
    const cases: CheckCase[] = [];
    const ids = new Set<string>();
    for (const [index, value] of lines.entries()) {
      if (!value.trim()) continue;
      const location = `${file}:${index + 1}`;
      const { params, ...row } = checked(testCase, json(value, location), location);
      if (params !== undefined) invalid(location, "params", "LittleDB does not support file-supplied session parameters on API-created items");
      for (const reserved of [CASE_ID, CASE_PARAMS]) {
        if (Object.hasOwn(row.metadata, reserved)) invalid(location, `metadata.${reserved}`, "reserved metadata key");
      }
      if (ids.has(row.id)) invalid(location, "id", "duplicate case ID");
      ids.add(row.id);
      cases.push({ ...row, line: index + 1 });
    }
    files.push({ kind: "dataset", file, name: dataset, cases });
  }
  for (const file of guardrails) {
    const rule = checked(z.string().trim().min(3).max(4_000), await text(file), file);
    files.push({ kind: "guardrail", file, text: rule });
  }
  return files;
}
