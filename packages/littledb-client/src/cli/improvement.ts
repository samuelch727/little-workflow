import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, type Flags } from "./auth.js";
import { commandHint, privateAgentOpening } from "./messages.js";
import { guardrailRows, lockedFiles, lockPath } from "./locks.js";
import { ApiError } from "./service-api.js";
import { printable } from "./trace-compare.js";

const search = ["subject", "status", "score-name", "min-score", "max-score", "since-hours", "version-id", "environment", "feedback", "limit", "offset"];
const environments = ["production", "trial", "experiment", "any"];
const environmentChoices = environments.join("|");
const commands = {
  queue: ["(--subject <ref> | --proposal <id>)", ["subject", "proposal"]],
  "proposals comments": ["<id>", []],
  "reviews coverage": ["", []],
  "reviews traces": [`--subject <ref> [--status <status>] [--score-name <name>] [--min-score <n>] [--max-score <n>] [--version-id <id>] [--since-hours <n>] [--environment ${environmentChoices}] [--feedback <value>] [--limit <n>] [--offset <n>]`, search],
  "guardrails draft": ["<text|@file|-> [--subject <ref>]", ["subject"]],
  "guardrails list": ["[--subject <ref>]", ["subject"]],
  "guardrails lock": ["<path> [--subject <ref>]", ["subject"]],
  "access show": ["<agent>", []],
  "access allow": ["<agent> (--proposal <id> | --access <json|@file|->)", ["proposal", "access"]],
  "access remove": ["<agent> <access-id>", []],
  "lab list": ["<agent>", []],
  "lab show": ["<agent> <file>", []],
  "lab set": ["<agent> <file> <text|@file|->", []],
  "lab remove": ["<agent> <file>", []],
  "lab on": ["<agent>", []],
  "lab off": ["<agent>", []],
  "cases list": ["<agent>", []],
  "cases add": ["<agent> <run> <answer|@file|-> [--dataset <id>]", ["dataset"]],
  "cases dismiss": ["<agent> <run> [--dataset <id>]", ["dataset"]],
  "questions list": ["[--status open|answered|dismissed]", ["status"]],
  "questions answer": ["<issue> <answer|@file|-> [--every-agent]", []],
  "questions dismiss": ["<issue>", []],
  "installations show": ["<subject>", []],
  "installations revoke": ["<subject> <installation-id>", []],
  "traces flag": ["<trace-id> --span <id> --comment <text> [--expected <text>] [--selection <json>]", ["span", "comment", "expected", "selection"]],
  "agents create": ["<agent> --model <model> --instructions <text|@file|-> [--allowed-origins <json>]", ["model", "instructions", "allowed-origins"]],
  "agents knowledge": ["<agent> --expected-version <id> --files <json|@file|->", ["expected-version", "files"]],
  "test-user": ["<agent> --memory-env <env> [--branch <branch>] [--groups <json>] [--name <name>]", ["memory-env", "branch", "groups", "name"]],
} as const;
type Command = keyof typeof commands;
type Request = <T>(flags: Flags, method: string, path: string, body?: unknown) => Promise<T>;
type Output = (line: string) => void;
const usage = (name: Command) => [name, commands[name][0], "[--project <slug>] [--json]"].filter(Boolean).join(" ");
export const improvementUsage = (Object.keys(commands) as Command[]).map(usage);

export function improvementCommand(argv: string[]): Command | undefined {
  if (argv[0] === "queue") return "queue";
  if (argv[0] === "test-user" && argv.some(arg => arg === "--memory-env" || arg.startsWith("--memory-env="))) return "test-user";
  const name = argv.slice(0, 2).join(" ");
  if (Object.hasOwn(commands, name) && name !== "test-user") return name as Command;
}

const nonempty = z.string().min(1);
const connection = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const deployment = z.object({ id: nonempty }).nullable();
const agentDetail = z.object({ agent: z.object({
  name: nonempty, productionConnection: connection, production: deployment,
  branches: z.array(z.object({ name: nonempty, connection, deployment })),
}) });
const tester = z.object({
  user: z.string().regex(/^u:littledb-test:.+$/),
  token: z.string().max(24_000).regex(/^lut4\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{64}$/),
  expiresAt: z.iso.datetime(), memoryEnv: nonempty, connection,
  chatId: z.string().regex(/^try-memory:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
});
const ownerQuestion = z.object({
  issue: z.object({ number: z.int(), users: z.int() }), agent: z.string().nullable(), text: nonempty,
  status: z.enum(["open", "answered", "dismissed"]), answer: z.string().nullable(),
  answered_at: z.string().nullable(), answered_by_name: z.string().nullable(), every_agent: z.boolean(),
});
const invalidResponse = () => new CliError("LittleDB returned an unexpected response.");
function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw invalidResponse();
  return result.data;
}

/** A flag that takes its text itself, @file or - for stdin. */
export async function readTextArgument(input: string) {
  if (input === "-" && process.stdin.isTTY) throw new CliError("Pipe input on stdin or use @file.");
  try {
    if (input === "-") return await text(process.stdin);
    if (input.startsWith("@")) return await readFile(input.slice(1), "utf8");
    return input;
  } catch {
    throw new CliError("Could not read the input.");
  }
}

function json<T extends z.ZodType>(schema: T, input: string, flag: string): z.output<T> {
  try { return schema.parse(JSON.parse(input)); }
  catch { throw new CliError(`Invalid JSON or fields for --${flag}.`); }
}

function segment(value: string) {
  if (!value || value === "." || value === ".." || /[/\\?#%\p{Cc}]/u.test(value)) throw new CliError("Invalid ID or subject.");
  return encodeURIComponent(value);
}

function agentPath(agent: string) {
  if (!NAME_PATTERN.test(agent)) throw new CliError("Name an agent of this project.");
  return `/subjects/harness%3A${agent}`;
}

/** What the reviews of an agent keep for each other, or one file of it. */
function labPath(agent: string, file?: string) {
  return `${agentPath(agent)}/lab${file === undefined ? "" : `/file?${new URLSearchParams({ path: file })}`}`;
}

function options(name: Command, argv: string[]) {
  const help = commandHint(usage(name));
  const invalid = () => new CliError(`Usage: ${help}`);
  const flags: Flags = {};
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      ...Object.fromEntries(["project", ...commands[name][1]].map(key => [key, { type: "string", multiple: true }])),
      help: { type: "boolean" }, verbose: { type: "boolean" }, json: { type: "boolean" },
      ...(name === "questions answer" && { "every-agent": { type: "boolean" } }),
    } });
  } catch { throw invalid(); }
  if (parsed.values.help) return { help } as const;
  for (const [key, value] of Object.entries<unknown>(parsed.values)) {
    if (typeof value === "boolean") continue;
    if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== "string" || !value[0].trim()) throw invalid();
    flags[key] = value[0];
  }
  const args = parsed.positionals;
  const count = ["queue", "reviews coverage", "reviews traces", "guardrails list", "questions list"].includes(name) ? 0 : ["lab set", "cases add"].includes(name) ? 3
    : ["installations revoke", "access remove", "lab show", "lab remove", "cases dismiss", "questions answer"].includes(name) ? 2 : 1;
  if (args.length !== count || args.some(arg => !arg.trim())) throw invalid();
  const required = (key: string) => {
    if (!flags[key]) throw invalid();
    return flags[key];
  };
  return { args, flags, required, invalid, asJson: parsed.values.json === true, everyAgent: parsed.values["every-agent"] === true };
}

export async function runImprovement(name: Command, argv: string[], request: Request, write: Output, hint: Output) {
  const parsed = options(name, argv.slice(name.split(" ").length));
  if ("help" in parsed) return write(parsed.help!);
  const { args, flags, required, invalid, asJson, everyAgent } = parsed;
  const first = args[0]!;
  const send = async (method: string, path: string, body?: unknown, notFound = "") => {
    try {
      return await request<unknown>(flags.project ? { project: flags.project } : {}, method, path, body);
    } catch (error) {
      // Do not print service diagnostics that may contain a prompt, flag, file metadata or a token.
      if (!(error instanceof ApiError)) {
        if (error instanceof CliError) throw error;
        throw new CliError("Could not confirm the LittleDB response.");
      }
      // Its reasons name a site, a version or a proposal, or repeat an owner's answer. They never hold a prompt or a token.
      if (name.startsWith("access ") || name.startsWith("questions ")) throw error;
      const advice = error.status === 409 ? " Reload the current version or deployment before retrying."
        : error.status === 403 ? " Check your current role and terminal sign-in."
          : error.status === 404 ? notFound : "";
      throw new CliError(`LittleDB returned HTTP ${error.status}.${advice}`);
    }
  };
  const get = (path: string, notFound?: string) => send("GET", path, undefined, notFound);
  const show = (value: unknown) => write(JSON.stringify(value, null, 2));
  switch (name) {
    case "queue":
    case "proposals comments": {
      if (name === "queue") {
        if (!!flags.subject === !!flags.proposal) throw invalid();
        if (flags.subject) return show(await get("/queue?" + new URLSearchParams({ subject: flags.subject })));
      }
      const page = await get("/proposals/" + segment(flags.proposal ?? first),
        name === "proposals comments" ? " Check the proposal ID and project." : undefined);
      // Never print the rest of the proposal page, including candidate content and memory.
      if (name === "proposals comments") return show(checked(z.object({ comments: z.array(z.object({
        id: nonempty, author: z.string(), body: z.string(), createdAt: z.string(),
      })) }), page));
      const { bundle, memberOf, proposal } = checked(z.object({
        bundle: z.record(z.string(), z.unknown()).nullable(), memberOf: z.object({ id: nonempty, title: z.string(), status: z.string() }).nullable(),
        proposal: z.object({ gateReport: z.object({ gates: z.array(z.object({ id: nonempty })) }).nullable() }),
      }), page);
      return show({ bundle, memberOf, combining: proposal.gateReport?.gates.some(gate => gate.id === "combining") ?? false });
    }
    case "reviews coverage": return show(await get("/reviews/coverage"));
    case "reviews traces": {
      required("subject");
      if (flags.environment !== undefined && !environments.includes(flags.environment)) {
        throw new CliError(`Use --environment ${environmentChoices}.`);
      }
      const query = new URLSearchParams();
      for (const key of search) {
        const value = flags[key];
        if (value !== undefined) query.set(key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()), value);
      }
      const page = await get("/review/traces?" + query);
      show(page);
      if (flags.environment === undefined && page && typeof page === "object" && "total" in page && page.total === 0) {
        hint("Searched production only. Use --environment any to search all environments.");
      }
      return;
    }
    case "guardrails draft": {
      const rule = (await readTextArgument(first)).trim();
      if (rule.length < 3 || rule.length > 4000) throw invalid();
      return show(await send("POST", "/guardrails/compile", { text: rule, subject: flags.subject }));
    }
    case "guardrails list": return show(await get("/guardrails?" + new URLSearchParams({
      runs: "false", ...(flags.subject && { subject: flags.subject }),
    })));
    case "guardrails lock": {
      const path = lockPath(first);
      const { guardrails } = checked(guardrailRows, await get("/guardrails?runs=false"));
      const where = flags.subject ?? "every agent of the project";
      const held = guardrails.find(row => row.status === "active" && row.subject === (flags.subject ?? null) && lockedFiles(row).includes(path));
      if (held) {
        hint(`${path} is already locked on ${where}.`);
        return show({ id: held.id });
      }
      const rule = { text: `${path}: never changed by LittleDB.`, subject: flags.subject, checks: { protect: { files: [path] } }, status: "active" };
      const { guardrail } = checked(z.object({ guardrail: z.object({ id: nonempty }) }), await send("POST", "/guardrails", rule));
      hint(`Locked ${path} on ${where}. LittleDB can't change it. You still can.`);
      return show(guardrail);
    }
    case "access show": return show(await get(`/agents/${segment(first)}/access`));
    case "access allow": {
      if (!!flags.proposal === !!flags.access) throw invalid();
      const body = flags.proposal ? { proposalId: flags.proposal } : { access: json(z.array(z.looseObject({ kind: nonempty })), await readTextArgument(flags.access!), "access") };
      const { allowed, started } = checked(z.object({
        allowed: z.array(z.object({ id: nonempty, text: nonempty, secret: z.string().nullable() })), started: z.array(z.string()),
      }), await send("PUT", `/agents/${segment(first)}/access`, body));
      for (const { text, secret } of allowed) {
        hint(`Code that LittleDB changes in ${first} may ${text}.${secret ? ` Set the secret if ${first} doesn't have it: ${commandHint(`secrets set ${first} ${secret}`)}` : ""}`);
      }
      if (started.length) hint(`Testing now: ${started.join(", ")}.`);
      return show({ allowed, started });
    }
    case "access remove": return show(checked(z.object({ ok: z.literal(true) }),
      await send("DELETE", `/agents/${segment(first)}/access/${segment(args[1]!)}`)));
    case "lab list": return show(await get(labPath(first), " Check the agent name and project."));
    case "lab show": {
      const file = checked(z.object({ text: z.string(), digest: nonempty }), await get(labPath(first, args[1]), " See the files with lab list."));
      return asJson ? show(file) : write(file.text);
    }
    case "lab set": {
      await send("PUT", `${labPath(first)}/file`, { path: args[1], text: await readTextArgument(args[2]!) }, " Check the agent name and project.");
      return hint(`Saved ${args[1]}. The next review of ${first} reads it.`);
    }
    case "lab remove":
      await send("DELETE", labPath(first, args[1]), undefined, " See the files with lab list.");
      return hint(`Deleted ${args[1]}.`);
    case "lab on":
    case "lab off": {
      const enabled = name === "lab on";
      await send("PATCH", labPath(first), { enabled }, " Check the agent name and project.");
      return hint(enabled ? `Reviews of ${first} keep files for each other.` : `Reviews of ${first} keep nothing from now on. The files stay until you delete them.`);
    }
    case "cases list": return show(await get(`${agentPath(first)}/suggested-cases`, " Check the agent name and project."));
    case "cases add":
    case "cases dismiss": {
      const run = args[1]!, answer = name === "cases add" ? { expected: await readTextArgument(args[2]!) } : { dismiss: true };
      const dataset = flags.dataset ?? checked(z.object({ datasetId: nonempty.nullable() }),
        await get(`${agentPath(first)}/suggested-cases`, " Check the agent name and project.")).datasetId;
      if (!dataset) throw new CliError(`${first} has no test cases yet. Name the dataset that this one goes to with --dataset.`);
      const { split } = checked(z.object({ split: z.enum(["dev", "holdout"]).nullable() }),
        await send("POST", `/datasets/${segment(dataset)}/suggestions/${segment(run)}`, answer, " See the runs with cases list."));
      return hint(split ? `${run} is a ${split} test case now.` : `${run} is no test case, and it isn't suggested again.`);
    }
    case "questions list": {
      const status = flags.status ?? "open";
      if (!Object.hasOwn(ownerQuestion.shape.status.enum, status)) throw invalid();
      const page = await get("/questions?" + new URLSearchParams({ status }));
      if (asJson) return show(page);
      const { questions } = checked(z.object({ questions: z.array(ownerQuestion) }), page);
      if (!questions.length) return write(`No ${status} questions.`);
      const project = flags.project ? ` --project ${flags.project}` : "";
      for (const { issue: { number, users }, agent, text, answer, answered_at, answered_by_name, every_agent } of questions) {
        const about = [agent, users && `${users} ${users === 1 ? "person" : "people"}`].filter(Boolean).join(", ");
        write(printable(`#${number}${about && ` ${about}`}: ${text}`));
        if (status === "open") {
          write(`  ${commandHint(`questions answer ${number} "<answer>"${project}`)}`);
          continue;
        }
        const end = [status === "answered" ? "Answered" : "Dismissed", answered_at?.slice(0, 10), answered_by_name && `by ${answered_by_name}`].filter(Boolean).join(" ");
        write(printable(`  ${end}${every_agent ? ", for every agent" : ""}${answer === null ? "" : `: ${answer}`}`));
      }
      if (status === "open") hint(`No such rule? ${commandHint(`questions dismiss <issue>${project}`)}`);
      return;
    }
    case "questions answer":
    case "questions dismiss": {
      const path = `/issues/${segment(first.replace(/^#/, ""))}/question`;
      if (name === "questions dismiss") {
        checked(z.object({ ok: z.literal(true) }), await send("POST", `${path}/dismiss`));
        return hint("No rule. The agent stays as it is.");
      }
      const answer = (await readTextArgument(args[1]!)).trim();
      if (!answer) throw invalid();
      const saved = checked(z.object({ rule: nonempty, review: z.boolean() }),
        await send("POST", `${path}/answer`, { answer, ...(everyAgent && { everyAgent }) }));
      if (asJson) show(saved);
      else write(printable(saved.rule));
      return hint(`Added to the business rules of ${everyAgent ? "every agent" : "the agent"}. ${saved.review ? "A review starts in a minute." : "The next review reads them."}`);
    }
    case "installations show": {
      const installation = z.object({ installationId: nonempty, hash: nonempty, config: z.record(z.string(), z.unknown()) });
      return show(checked(z.object({ installation: installation.nullable() }), await get(`/subjects/${segment(first)}/installation`)));
    }
    case "installations revoke": {
      if (!/^[a-zA-Z0-9]{1,128}$/.test(args[1]!)) throw invalid();
      return show(checked(z.object({ ok: z.literal(true) }),
        await send("DELETE", `/subjects/${segment(first)}/installations/${segment(args[1]!)}`)));
    }
    case "traces flag": {
      const selection = flags.selection && json(z.strictObject({
        quote: nonempty, prefix: z.string().optional(), suffix: z.string().optional(),
        path: z.enum(["text", "reasoning", "result"]).optional(),
      }), flags.selection, "selection");
      const result = await send("POST", `/traces/${segment(first)}/flags`, {
        spanId: required("span"), comment: required("comment"), expected: flags.expected, selection,
      }, " Check the trace and span IDs.");
      return show(checked(z.object({ id: nonempty, anchor: z.object({
        status: z.enum(["exact", "loose"]), start: z.number(), end: z.number(), path: z.string(),
      }).nullable() }), result));
    }
    case "agents create": {
      if (!NAME_PATTERN.test(first)) throw invalid();
      const model = required("model");
      const instructions = await readTextArgument(required("instructions"));
      if (!instructions.trim()) throw invalid();
      const allowedOrigins = flags["allowed-origins"] && json(z.array(z.string()), flags["allowed-origins"], "allowed-origins");
      const result = await send("POST", "/agents", { name: first, model, instructions, allowedOrigins });
      const created = checked(z.object({ agent: z.object({
        id: nonempty, name: z.literal(first), subject: z.object({ id: nonempty, slug: z.literal(first) }),
      }) }), result);
      const access = z.object({ agent: z.object({ users: z.enum(["anonymous", "signed"]), allowedOrigins: z.array(z.string()) }) }).safeParse(result);
      show(created);
      if (access.success) {
        const { users, allowedOrigins } = access.data.agent;
        if (users === "anonymous" && allowedOrigins.includes("*")) {
          hint(`Warning: This agent allows anonymous users from any origin. To require sign-in, use ${commandHint("settings set <agent> --users signed")}.`);
        } else if (users === "signed" && allowedOrigins.length === 0) {
          hint(`This agent is private. Try it with ${commandHint(`chat ${first}`)}. To deliberately allow anonymous visitors with project write access, replace the example origin in ${privateAgentOpening(first)}`);
        }
      }
      return;
    }
    case "agents knowledge": {
      if (!NAME_PATTERN.test(first)) throw invalid();
      const expectedVersionId = required("expected-version");
      const blob = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.int().nonnegative() });
      const file = z.strictObject({ ...blob.shape, path: nonempty, type: nonempty, text: z.strictObject({
        ...blob.shape, by: z.enum(["as-is", "cloudflare-tomarkdown", "model", "person"]), model: nonempty.optional(),
      }).nullable() });
      const files = json(z.array(file), await readTextArgument(required("files")), "files");
      return show(checked(z.object({ versionId: nonempty, number: z.int() }),
        await send("PUT", `/agents/${first}/knowledge`, { expectedVersionId, files })));
    }
    case "test-user": {
      const memoryEnv = required("memory-env");
      if (!NAME_PATTERN.test(first) || !NAME_PATTERN.test(memoryEnv) || memoryEnv === "production" ||
          (flags.branch && !NAME_PATTERN.test(flags.branch))) throw invalid();
      const keys = flags.groups && json(z.record(z.string(), z.string()), flags.groups, "groups");
      const path = `/agents/${first}`;
      const { agent } = checked(agentDetail, await get(path, " Check the agent name and project."));
      if (agent.name !== first) throw invalidResponse();
      const selected = flags.branch ? agent.branches.find(branch => branch.name === flags.branch)
        : { deployment: agent.production, connection: agent.productionConnection };
      if (!selected?.deployment) throw new CliError("No matching deployment for test memory.");
      const reply = checked(tester, await send("POST", path + "/test-user", {
        memoryEnv, connection: selected.connection, expectedDeploymentId: selected.deployment.id, keys, name: flags.name,
      }, " Check the memory environment name and selected deployment."));
      if (reply.memoryEnv !== memoryEnv || reply.connection !== selected.connection) throw invalidResponse();
      return show(reply);
    }
  }
}
