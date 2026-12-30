import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";
import { CliError, origin, savedApiConnection, savedLogin, type ServiceConfig } from "./auth.js";
import { approvalBodyLimit, approvalRequestLimit, approvalEnvelopeLimit, requestApproval } from "./approvals.js";
import { CASE_ID, readCheckFiles, type CheckCase, type CheckFile } from "./checks-files.js";
import { commandHint } from "./messages.js";
import { configuredFetch } from "./service-api.js";
import { printable } from "./trace-compare.js";
import { workflowFolderEntry } from "./workflow-folder-deploy.js";

export const checksUsage = "checks apply [folder] [--subject harness:<slug>|workflow:<slug>] [--project <slug>] [--dry-run] [--guardrails] [--no-approval] [--json]";
export const checkDataUsage = "checks data <eval> <file.json> [--project <slug>] [--json]";
const slug = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const subjectPattern = /^(?:harness|workflow):[a-z0-9][a-z0-9._-]{0,62}$/;
const projectSlug = /^[a-z0-9][a-z0-9-]{0,62}$/;
const keyError = "Set LITTLEDB_API_KEY to a LittleDB project key with read and write permissions.";
const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const named = z.object({ id, name: z.string(), subject_kind: z.string().nullable(), subject_slug: z.string().nullable() });
const projectResponse = z.object({ project: z.object({ id, slug: z.string().regex(projectSlug) }) });
const evaluatorsResponse = z.object({
  evaluators: z.array(named.extend({
    kind: z.string(), config: z.json(), sample_rate: z.number(), enabled: z.boolean(), role: z.string(),
  })),
});
const datasetsResponse = z.object({ datasets: z.array(named) });
const datasetCreated = z.object({ dataset: z.object({ id }) });
const guardrailsResponse = z.object({
  guardrails: z.array(z.object({ text: z.string(), subject: z.string().nullable() })),
});
const dataChecked = z.looseObject({
  verdict: z.enum(["pass", "fail", "unsure"]),
  broken: z.array(z.looseObject({ rule: z.string(), message: z.string().optional(), at: z.array(z.string()), terms: z.array(z.string()).optional() })),
  unread: z.array(z.string()),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const datasetItems = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(z.object({
    id, input: z.json(), expected: z.json(), split: z.string(), metadata: z.record(z.string(), z.json()),
    archived: z.boolean(), verification: z.enum(["unverified", "reviewed", "attested_import"]),
    inputHash: digest, expectedHash: digest,
    expectedProvenance: z.object({ specVersion: z.string().max(200).optional() }).optional(),
  })),
});
type Item = z.infer<typeof datasetItems>["items"][number];
type Output = (line: string) => void;
type Result = { file: string; status: "created" | "same" | "differs" | "skipped"; reason?: string; draft?: unknown };
type ImportItem = { id: string; inputHash: string; expectedHash: string; specVersion?: string };
type Action = { method: "POST"; path: string; body: { kind: "import"; items: ImportItem[] } };
type ChecksOptions = { project?: string | undefined; dryRun?: boolean; guardrails?: boolean; json?: boolean; approval?: boolean };

export function checksProjectKey() {
  const key = process.env.LITTLEDB_API_KEY;
  if (!key || !/^ldb_[A-Za-z0-9_-]+$/.test(key)) throw new CliError(keyError);
  return key;
}

class CheckRequestError extends CliError {
  constructor(readonly status: number, message: string) { super(message); }
}

function client(connection: ServiceConfig) {
  return async function request<T>(method: "GET" | "POST", path: string, schema: z.ZodType<T>, body?: unknown, file?: string) {
    const response = await configuredFetch(connection, method, path, body === undefined ? undefined : JSON.stringify(body), {
      ...(connection.project ? { "x-littledb-project": connection.project } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }, "error");
    const label = file ? `${file}: ` : "";
    const data: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const detail = z.object({ error: z.object({ code: z.string().regex(/^[a-z_]+$/), message: z.string().optional() }) })
        .safeParse(data);
      const code = detail.success ? detail.data.error.code : undefined;
      // Only server diagnostics known to contain no submitted input, answer, or secret.
      const message = detail.success ? detail.data.error.message ?? "" : "";
      const safe = /^(?:This needs the "(?:read|write)" permission\.|This key belongs to another project\.|An evaluator with that name exists\.|A dataset with that name exists\.|This check is inactive or has not passed its controls\.|These items are \d+ bytes together; add at most \d+ bytes at once\.)$/.test(message);
      const scope = !safe || !connection.key.startsWith("ldb_") || response.status !== 403 || !message.includes("permission")
        ? "" : ` ${keyError}`;
      throw new CheckRequestError(response.status, `${label}${method} ${path.split("?")[0]} failed (HTTP ${response.status}${code ? `, ${code}` : ""}).${safe ? ` ${message}` : ""}${scope}`);
    }
    const result = schema.safeParse(data);
    if (!result.success) throw new CliError(`${label}Invalid LittleDB response from ${method} ${path.split("?")[0]}.`);
    return result.data;
  };
}
type Request = ReturnType<typeof client>;

/** The project key in the environment, or without one the saved terminal sign-in. */
async function connect(chosen: string | undefined, url?: string): Promise<ServiceConfig> {
  const project = chosen ?? process.env.LITTLEDB_PROJECT;
  if (project !== undefined && !projectSlug.test(project)) throw new CliError("Choose a valid project slug with --project.");
  if (!process.env.LITTLEDB_API_KEY) return savedApiConnection(project);
  return { key: checksProjectKey(), url: origin(url ?? process.env.LITTLEDB_URL ?? (await savedLogin())?.url ?? ""), project };
}

function subjectOf(row: z.infer<typeof named>) {
  return `${row.subject_kind}:${row.subject_slug}`;
}

async function listItems(request: Request, dataset: string, file: string, archived = false) {
  const items: Item[] = [];
  for (let offset = 0; ; ) {
    const page = await request("GET", `/datasets/${dataset}?limit=1000&offset=${offset}${archived ? "&archived=true" : ""}`, datasetItems, undefined, file);
    items.push(...page.items);
    offset += page.items.length;
    if (offset >= page.total) return items;
    if (!page.items.length) throw new CliError(`${file}: LittleDB returned an incomplete dataset page.`);
  }
}

function casesById(items: Item[]) {
  const index = new Map<string, Item[]>();
  for (const item of items) {
    const key = item.metadata[CASE_ID];
    if (typeof key !== "string") continue;
    const matches = index.get(key) ?? [];
    matches.push(item);
    index.set(key, matches);
  }
  return index;
}

function sameCase(row: CheckCase, item: Item) {
  return !item.archived && row.split === item.split && isDeepStrictEqual(row.input, item.input) &&
    isDeepStrictEqual(row.expected ?? null, item.expected) &&
    isDeepStrictEqual({ ...row.metadata, [CASE_ID]: row.id }, item.metadata);
}

function pendingAnswers(rows: CheckCase[], items: Map<string, Item[]>) {
  const pending: ImportItem[] = [];
  for (const row of rows) {
    if (row.expected === undefined || row.expected === null) continue;
    const matches = items.get(row.id);
    const item = matches?.length === 1 ? matches[0] : undefined;
    if (!item || item.verification !== "unverified" || !sameCase(row, item)) continue;
    const { id, inputHash, expectedHash, expectedProvenance } = item;
    const specVersion = expectedProvenance?.specVersion;
    pending.push({ id, inputHash, expectedHash, ...(specVersion ? { specVersion } : {}) });
  }
  return pending;
}

function approvalBatches(pending: Map<string, ImportItem[]>): Action[][] {
  const batches: Action[][] = [];
  let batch: Action[] = [];
  const envelopeLength = (actions: Action[]) => JSON.stringify({
    requests: actions.map(({ method, path, body }) => ({
      method, path, bodyJson: JSON.stringify(body), bodySha256: "0".repeat(64),
    })),
  }).length;
  for (const [dataset, items] of pending) {
    const path = `/v1/datasets/${dataset}/expected/attest`;
    let body: Action["body"] = { kind: "import", items: [] };
    const add = () => {
      const action: Action = { method: "POST", path, body };
      if (batch.length >= approvalRequestLimit || batch.some(value => value.path === path) ||
          envelopeLength([...batch, action]) > approvalEnvelopeLimit) {
        batches.push(batch);
        batch = [];
      }
      batch.push(action);
    };
    for (const item of items) {
      if (body.items.length && JSON.stringify({ ...body, items: [...body.items, item] }).length > approvalBodyLimit) {
        add();
        body = { kind: "import", items: [] };
      }
      body.items.push(item);
    }
    if (body.items.length) add();
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function attest(
  pending: Map<string, ImportItem[]>, connection: ServiceConfig, project: { id: string; slug: string },
  request: Request, warn: Output,
) {
  const batches = approvalBatches(pending);
  if (!batches.length) return;
  const count = [...pending.values()].reduce((sum, items) => sum + items.length, 0);
  warn(`${count} unverified expected answer(s) need ${batches.length} browser approval request(s).`);
  const terminal = await savedApiConnection(project.slug, { approval: true }).catch(() => undefined);
  if (!terminal || terminal.url !== connection.url) {
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    warn("Expected answers remain unverified. Sign in to this LittleDB origin and project, then run:");
    for (const actions of batches) {
      const requests = actions.map(({ path, body }) => ({ datasetId: path.split("/")[3], ...body }));
      warn(commandHint(`datasets attest-expected --project ${project.slug} --batch ${quote(JSON.stringify(requests))}`));
    }
    return;
  }
  const target = await client(terminal)("GET", "/settings?projectOnly=true", projectResponse);
  if (target.project.id !== project.id) throw new CliError("Expected answers remain unverified. The saved sign-in selects a different project.");
  for (const actions of batches) {
    await requestApproval({ project: project.slug, write: warn }, actions, undefined, terminal);
  }
  let remaining = 0;
  for (const [dataset, items] of pending) {
    const latest = new Map((await listItems(request, dataset, dataset)).map(item => [item.id, item]));
    for (const requested of items) {
      const item = latest.get(requested.id);
      if (!item || item.verification === "unverified" || item.inputHash !== requested.inputHash ||
          item.expectedHash !== requested.expectedHash) remaining++;
    }
  }
  if (remaining) warn(`${remaining} expected answer(s) remain unverified. Check the approval results in LittleDB.`);
}

export async function applyChecks(
  folder: string, subject: string, files: CheckFile[], flags: ChecksOptions, write: Output, warn: Output,
  deployment?: ServiceConfig,
) {
  if (!files.length) {
    const message = "No check files found.";
    write(flags.json ? JSON.stringify({ results: [], message }) : message);
    return;
  }
  const deploymentOrigin = deployment ? origin(deployment.url) : undefined;
  const connection = await connect(flags.project, deploymentOrigin);
  const request = client(connection);
  const { project: target } = await request("GET", "/settings?projectOnly=true", projectResponse);
  if (deployment && deployment.key !== connection.key) {
    const { project: deployed } = await client({ ...deployment, url: deploymentOrigin! })("GET", "/settings?projectOnly=true", projectResponse);
    if (deployed.id !== target.id) throw new CliError("LITTLEDB_API_KEY selects a different project from the deployment.");
  }
  const evalFiles = files.filter(file => file.kind === "eval");
  const caseFiles = files.filter(file => file.kind === "dataset");
  const guardrailFiles = files.filter(file => file.kind === "guardrail");
  const readEvaluators = async () => (await request("GET", "/evaluators", evaluatorsResponse)).evaluators;
  const readDatasets = async () => (await request("GET", "/datasets", datasetsResponse)).datasets;
  const [evaluators, datasets, guardrails] = await Promise.all([
    evalFiles.length ? readEvaluators() : [],
    caseFiles.length ? readDatasets() : [],
    guardrailFiles.length && flags.guardrails
      ? request("GET", `/guardrails?runs=false&subject=${encodeURIComponent(subject)}`, guardrailsResponse).then(result => result.guardrails) : [],
  ]);

  const results: Result[] = [];
  const pending = new Map<string, ImportItem[]>();
  const report = (result: Result) => {
    results.push(result);
    if (!flags.json) {
      write(`${result.file}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
      if (result.draft !== undefined) write(JSON.stringify(result.draft, null, 2));
    }
  };

  for (const { file, body } of evalFiles) {
    let existing = evaluators.find(row => row.name === body.name);
    if (!existing && flags.dryRun) {
      report({ file, status: "skipped", reason: "dry run: would create" });
      continue;
    }
    if (!existing) {
      try {
        await request("POST", "/evaluators", z.unknown(), { ...body, subject }, file);
        report({ file, status: "created" });
        continue;
      } catch (error) {
        if (!(error instanceof CheckRequestError) || error.status !== 409) throw error;
        existing = (await readEvaluators()).find(row => row.name === body.name);
        if (!existing) throw error;
      }
    }
    if (subjectOf(existing) !== subject) {
      report({ file, status: "differs", reason: "other subject" });
    } else {
      const same = isDeepStrictEqual(body.config, existing.config) && body.kind === existing.kind &&
        body.enabled === existing.enabled && body.role === existing.role && body.sampleRate === existing.sample_rate;
      report({ file, status: same ? "same" : "differs" });
    }
  }

  for (const { file, name, cases } of caseFiles) {
    let existing = datasets.find(row => row.name === name);
    if (!existing && flags.dryRun) {
      report({ file, status: "skipped", reason: "dry run: would create" });
      continue;
    }
    let dataset: string;
    let created = false;
    if (!existing) {
      try {
        dataset = (await request("POST", "/datasets", datasetCreated, { name, subject }, file)).dataset.id;
        created = true;
      } catch (error) {
        if (!(error instanceof CheckRequestError) || error.status !== 409) throw error;
        existing = (await readDatasets()).find(row => row.name === name);
        if (!existing) throw error;
        dataset = existing.id;
      }
    } else {
      dataset = existing.id;
    }
    if (existing && subjectOf(existing) !== subject) {
      report({ file, status: "differs", reason: "other subject" });
      continue;
    }
    const byId = created ? new Map<string, Item[]>() : casesById([
      ...await listItems(request, dataset, file), ...await listItems(request, dataset, file, true),
    ]);
    const missing = cases.filter(row => !byId.has(row.id));
    const different = cases.filter(row => {
      const found = byId.get(row.id);
      return found !== undefined && (found.length !== 1 || !sameCase(row, found[0]!));
    });
    const reason = [
      ...different.map(row => `line ${row.line} differs`),
      ...(missing.length && flags.dryRun ? [`dry run: would add ${missing.length} case(s)`] : []),
      ...(different.length && missing.length && !flags.dryRun ? [`added ${missing.length} missing case(s)`] : []),
    ].join(", ");
    if (!flags.dryRun) {
      // This is the server's per-request item maximum, not a file or run limit.
      for (let index = 0; index < missing.length; index += 5_000) {
        const rows = missing.slice(index, index + 5_000);
        const items = rows.map(({ id, line: _line, metadata, ...row }) => ({ ...row, metadata: { ...metadata, [CASE_ID]: id } }));
        await request("POST", `/datasets/${dataset}/items`, z.unknown(), { items },
          `${file} (lines ${rows[0]!.line}–${rows.at(-1)!.line})`);
      }
      const needsRead = missing.some(row => row.expected !== undefined && row.expected !== null);
      const answers = pendingAnswers(cases, needsRead ? casesById(await listItems(request, dataset, file)) : byId);
      if (answers.length) pending.set(dataset, answers);
    }
    const status = different.length ? "differs" : created || missing.length && !flags.dryRun ? "created"
      : missing.length ? "skipped" : "same";
    report({ file, status, ...(reason ? { reason } : {}) });
  }

  const drafts = guardrailFiles.filter(({ text }) => !guardrails.some(row =>
    row.text === text && row.subject === subject));
  if (drafts.length && flags.guardrails && !flags.dryRun) {
    warn("Compiling guardrails can use reviewer model credit. Drafts are unsaved. Review and save them under Guardrails in the LittleDB app.");
  }
  for (const check of guardrailFiles) {
    const { file, text } = check;
    if (!flags.guardrails) report({ file, status: "skipped", reason: "pass --guardrails to compare or compile" });
    else if (!drafts.includes(check)) report({ file, status: "same" });
    else if (flags.dryRun) report({ file, status: "skipped", reason: "dry run: would compile an unsaved draft" });
    else {
      const { draft } = await request("POST", "/guardrails/compile", z.object({ draft: z.record(z.string(), z.json()) }), { text, subject }, file);
      report({ file, status: "skipped", reason: "compiled an unsaved draft; review and save in the LittleDB app", draft });
    }
  }
  if (flags.json) write(JSON.stringify({ results }));
  if (flags.approval !== false) return attest(pending, connection, target, request, warn);
  const unread = [...pending.values()].reduce((sum, items) => sum + items.length, 0);
  if (unread) warn(`${unread} expected answer(s) wait for a person. Use Review answers on the dataset's page.`);
}

/** Applies a data rules check to a JSON file. Nothing is stored. Exit code 1 for anything but a pass. */
async function checkData(argv: string[], write: Output) {
  const usage = new CliError(`Usage: ${commandHint(checkDataUsage)}`);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      project: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    throw usage;
  }
  const { positionals: [chosen, file, ...extra], values } = parsed;
  if (values.help) return write(usage.message);
  if (!chosen || !file || extra.length) throw usage;
  const text = await readFile(file, "utf8").catch(() => { throw new CliError(`${file}: could not read.`); });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new CliError(`${file}: invalid JSON.`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new CliError(`${file}: expected a JSON object.`);

  const request = client(await connect(values.project));
  const { evaluators } = await request("GET", "/evaluators", evaluatorsResponse);
  const found = evaluators.find(row => row.id === chosen) ?? evaluators.find(row => row.name === chosen);
  if (!found) throw new CliError(`No eval is named “${chosen}”.`);
  const config = z.object({ check: z.literal("data_rules") }).safeParse(found.config);
  if (found.kind !== "code" || !config.success) throw new CliError("Only a data_rules check can check data. This eval reads runs.");
  const result = await request("POST", `/evaluators/${found.id}/check`, dataChecked, { data }, file);
  if (result.verdict !== "pass") process.exitCode = 1;
  if (values.json) return write(JSON.stringify(result));
  write({ pass: "Pass. Every rule holds.", fail: "Fail.", unsure: "Not sure. Some rules couldn't be read." }[result.verdict]);
  for (const { rule, message, at, terms } of result.broken) {
    write(printable(`  ${rule}: ${at.join(", ")}${terms?.length ? ` (${terms.join(", ")})` : ""}${message ? `. ${message}` : ""}`));
  }
  for (const line of result.unread) write(printable(`  ${line}`));
}

export async function runChecks(argv: string[], write: Output, warn: Output) {
  if (argv[0] === "data") return checkData(argv.slice(1), write);
  const usage = () => new CliError(`Usage: ${commandHint(checksUsage)}\n       ${commandHint(checkDataUsage)}`);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      subject: { type: "string" }, project: { type: "string" }, "dry-run": { type: "boolean" },
      guardrails: { type: "boolean" }, json: { type: "boolean" }, "no-approval": { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch {
    throw usage();
  }
  const { positionals: [action, path, ...extra], values, tokens } = parsed;
  if (values.help) return write(usage().message);
  const options = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
  if (action !== "apply" || extra.length || new Set(options).size !== options.length) throw usage();
  const folder = resolve(path ?? ".");
  const files = await readCheckFiles(folder);
  const subject = values.subject ?? (files.length ? defaultSubject(folder) : "");
  if (files.length && !subjectPattern.test(subject)) throw new CliError("Use --subject harness:<slug> or workflow:<slug>.");
  return applyChecks(folder, subject, files, {
    project: values.project, dryRun: !!values["dry-run"], guardrails: !!values.guardrails, json: !!values.json, approval: !values["no-approval"],
  }, write, warn);
}

function defaultSubject(folder: string) {
  const kind = workflowFolderEntry(folder) || basename(resolve(folder, "..")) === "workflows" ? "workflow" : "harness";
  const name = basename(folder).toLowerCase();
  return `${kind}:${slug.test(name) ? name : ""}`;
}
