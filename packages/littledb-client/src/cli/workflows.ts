import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkflowContent, WorkflowFieldOrder } from "@little-stack/workflow";
import { NAME_PATTERN } from "../agents/protocol.js";
import type { OutputShape } from "../contract.js";
import { compareShapes } from "../output-shape.js";
import { isRecord } from "../util.js";
import { workflowGraphUsage } from "./administration.js";
import { CliError, type Flags } from "./auth.js";
import { ApiError } from "./service-api.js";
import { fieldOrder, pointerAt } from "./workflow-pull-files.js";

const commands = {
  create: { usage: "<slug> --file <content.json> [--name <name>]", flags: ["file", "name"] },
  draft: { usage: "<slug> [--json]", flags: ["json"] },
  edit: { usage: "<slug> --file <content.json> [--version <id>]", flags: ["file", "version"] },
  try: { usage: "<slug> --input <json|@file> [--version <id>]", flags: ["input", "version"] },
  publish: { usage: "<slug> [--version <id>]", flags: ["version"] },
  approve: { usage: "<slug> <runId> [--version <id>] [--approval-id <id>] [--note <text>]", flags: ["version", "approval-id", "note"] },
  reject: { usage: "<slug> <runId> [--version <id>] [--approval-id <id>] [--note <text>]", flags: ["version", "approval-id", "note"] },
} as const;
type Action = keyof typeof commands;
type Request = <T>(
  method: "GET" | "POST" | "PUT", path: string, body?: unknown, onStatus?: (status: number) => void,
) => Promise<T>;
type WorkflowVersion = { slug: string; versionId: string; runAddress: string };
type Draft = WorkflowVersion & { content: WorkflowContent };

function isAction(action: string | undefined): action is Action {
  return action !== undefined && Object.hasOwn(commands, action);
}

function usage(action: Action): string {
  return `workflows ${action} ${commands[action].usage}`;
}

export const workflowsUsage = [...(Object.keys(commands) as Action[]).map(usage), workflowGraphUsage];

export function workflowsHelp(action?: string): string {
  const examples = isAction(action) ? [usage(action)] : workflowsUsage;
  return [
    "Usage:",
    ...examples.map((line) => `  littledb ${line}`),
    "Use a management key with manage access and --project <slug>, or set LITTLEDB_API_KEY to a project key with write access.",
    "Graph uses the saved login and reads the topology of one exact branch version.",
    "Released run decisions require a project API key with workflows:run permission.",
    "Use --version for a Try run decision with the same access as try. In scripts, pass the exact --approval-id.",
    "Edit also reads the live version and needs read access.",
    "Create and edit take WorkflowContent JSON. LittleDB supplies the kept plan.",
    "Edit, try and publish use the current draft version when --version is omitted.",
    "Try waits for the final run or a pending approval. Ctrl-C stops waiting and leaves the run active.",
  ].join("\n");
}

function requiredFlag(flags: Flags, name: string): string {
  const value = flags[name];
  if (value === undefined) throw new CliError(`--${name} is required.`);
  return value;
}

async function readJsonFile(file: string, flag: string): Promise<unknown> {
  const text = await readFile(file, "utf8").catch(() => {
    throw new CliError(`Could not read the JSON file for --${flag}.`);
  });
  return parseJson(text, flag);
}

function parseJson(text: string, flag: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(`--${flag} needs valid JSON.`);
  }
}

async function readOwnerContent(flags: Flags): Promise<Record<string, unknown>> {
  const content = await readJsonFile(requiredFlag(flags, "file"), "file");
  if (!isRecord(content)) throw new CliError("--file must contain a WorkflowContent JSON object.");
  if (Object.hasOwn(content, "plan")) {
    throw new CliError("Remove /plan from the content file. LittleDB supplies the kept plan.");
  }
  return content;
}

function isShape(value: unknown): value is OutputShape {
  return typeof value === "boolean" || isRecord(value);
}

function pendingRun(reply: unknown): boolean {
  return isRecord(reply) && (reply.status === "running" || reply.status === "waiting");
}

function tryRunId(reply: unknown) {
  const id = isRecord(reply) ? reply.runId : undefined;
  if (typeof id === "string" && id.trim() && id.length <= 200 && id !== "." && id !== ".." &&
      !/[\u0000-\u001f\u007f]/u.test(id)) {
    try {
      return { id, segment: encodeURIComponent(id) };
    } catch {
      // A malformed Unicode string cannot be used as a URL path segment.
    }
  }
  throw new CliError("LittleDB returned a missing or invalid workflow run ID.");
}

async function tryWorkflow(
  request: Request, path: string, versionId: string, input: unknown, warn: (line: string) => void,
): Promise<unknown> {
  let httpStatus = 0;
  const onStatus = (status: number) => { httpStatus = status; };
  let result = await request<unknown>("POST", path, { versionId, input }, onStatus);
  if (httpStatus !== 202 && !pendingRun(result)) return result;

  const run = tryRunId(result);
  const readPath = draftRunPath(path, run.segment, versionId);
  let lastWait: string | undefined;
  warn(`Run ${run.id} started; waiting for it to finish.`);
  for (let waitMs = 250; ; waitMs = Math.min(waitMs * 2, 5_000)) {
    if (isRecord(result) && result.status === "waiting") {
      if (pendingApproval(result)) {
        if (result.runId !== run.id || result.versionId !== versionId) {
          throw new CliError("LittleDB returned an approval for an unexpected workflow run or draft.");
        }
        return result;
      }
      const timer = result.wait;
      const until = isRecord(timer) && timer.kind === "time" && typeof timer.until === "string" ? Date.parse(timer.until) : NaN;
      if (Number.isFinite(until)) {
        const next = new Date(until).toISOString();
        if (next !== lastWait) warn(`Waiting until ${next}`);
        lastWait = next;
      }
    }
    await delay(waitMs);
    result = await request<unknown>("GET", readPath, undefined, onStatus);
    if (!isRecord(result) || (result.runId !== undefined && result.runId !== run.id) ||
        (result.versionId !== undefined && result.versionId !== versionId)) {
      throw new CliError("LittleDB returned an unexpected workflow run.");
    }
    if (result.status === "completed" || result.status === "failed" || result.status === "cancelled") return result;
    if (httpStatus !== 202 && !pendingRun(result)) {
      throw new CliError("LittleDB returned an invalid workflow run status.");
    }
  }
}

function shapeWords(shape: unknown, order?: WorkflowFieldOrder, path = ""): string {
  if (shape === false) return "no values allowed";
  if (!isRecord(shape)) return "anything";
  if (Object.hasOwn(shape, "const")) return JSON.stringify(shape.const);
  if (Array.isArray(shape.enum)) return `one of ${shape.enum.map((choice) => JSON.stringify(choice)).join(", ")}`;
  const choices = shape.anyOf ?? shape.oneOf;
  if (Array.isArray(choices)) {
    const at = pointerAt(path, shape.anyOf === undefined ? "oneOf" : "anyOf");
    return choices.map((choice, index) => shapeWords(choice, order, pointerAt(at, index))).join(" or ");
  }
  if (shape.type === "array" || shape.items !== undefined) {
    return `list (items: ${shapeWords(shape.items, order, pointerAt(path, "items"))})`;
  }
  if (isRecord(shape.properties) || shape.type === "object" || shape.additionalProperties !== undefined) {
    const required = Array.isArray(shape.required) ? shape.required : [];
    const fields = fieldOrder(isRecord(shape.properties) ? shape.properties : {}, order?.[path]).map(([name, field]) => {
      const at = pointerAt(pointerAt(path, "properties"), name);
      return `${JSON.stringify(name)} (${required.includes(name) ? "required" : "optional"}): ${shapeWords(field, order, at)}`;
    });
    if (isRecord(shape.additionalProperties)) {
      fields.push(`other fields: ${shapeWords(shape.additionalProperties, order, pointerAt(path, "additionalProperties"))}`);
    }
    return fields.length ? `object with ${fields.join(", ")}` : "object";
  }
  if (Array.isArray(shape.type)) return shape.type.join(" or ");
  return shape.type === "string" ? "text" : typeof shape.type === "string" ? shape.type : "anything";
}

async function warnAboutShapeChanges(
  request: Request, path: string, slug: string, content: Record<string, unknown>, warn: (line: string) => void,
) {
  const live = await request<unknown>("GET", `${path}/pull`).catch((error: unknown) => {
    // W3 uses this specific 404 for a subject with no live release.
    if (error instanceof ApiError && error.status === 404 &&
        /^LittleDB 404: Released workflow version not found\.?$/.test(error.message)) return null;
    throw error;
  });
  if (live === null) return;
  if (!isRecord(live) || live.format !== 1 || live.slug !== slug || live.source !== "hosted") {
    throw new CliError("LittleDB returned invalid live hosted workflow shapes.");
  }
  const { input, output } = live;
  if (!isShape(input) || !isShape(output)) throw new CliError("LittleDB returned invalid live hosted workflow shapes.");
  const previous = { input, output };
  for (const side of ["input", "output"] as const) {
    const edited = content[side];
    // Leave invalid or missing fields for the server to diagnose.
    if (!isShape(edited)) continue;
    const { kind, differences } = compareShapes(previous[side], edited);
    warn(`Live ${side} comparison: ${kind}`);
    for (const { path: field, change } of differences) {
      warn(`  /${side}${field}: ${change.replaceAll("_", " ")}`);
    }
  }
}

const approvalIdPattern = /^apr_[a-f0-9]{64}$/;
const runIdPattern = /^run_[A-Za-z0-9_-]{1,80}$/;
const versionIdPattern = /^[A-Za-z0-9_-]{1,200}$/;
type Decision = "approve" | "reject";
type PendingApproval = { id: string; stepPath: string; message?: unknown; show?: unknown };

function pendingApproval(view: unknown): PendingApproval | undefined {
  if (!isRecord(view) || !isRecord(view.approval) || view.approval.status !== "pending") return;
  const { id, stepPath, message, show } = view.approval;
  if (typeof id !== "string" || !approvalIdPattern.test(id) || typeof stepPath !== "string") {
    throw new CliError("LittleDB returned an invalid pending workflow approval.");
  }
  return { id, stepPath, message, show };
}

function draftRunPath(path: string, runSegment: string, versionId: string, decision?: Decision) {
  return `${path}/${runSegment}${decision ? `/${decision}` : ""}?${new URLSearchParams({ versionId })}`;
}

function interactiveDecision() {
  return process.stdin.isTTY && process.stderr.isTTY;
}

async function askDecision(approval: PendingApproval, question: string) {
  process.stderr.write(`Step: ${JSON.stringify(approval.stepPath)}
`);
  if (typeof approval.message === "string") process.stderr.write(`${JSON.stringify(approval.message)}
`);
  if (approval.show !== undefined) process.stderr.write(`${JSON.stringify(approval.show, null, 2)}
`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim().toLowerCase();
  } finally {
    rl.close();
  }
}

async function submitDecision(
  action: Decision, path: string, runId: string, approvalId: string, request: Request, note?: string,
) {
  const reply = await request<unknown>("POST", path, { approvalId, ...(note !== undefined && { note }) });
  const status = action === "approve" ? "approved" : "rejected";
  if (!isRecord(reply) || reply.runId !== runId || typeof reply.replayed !== "boolean" ||
      !isRecord(reply.approval) || reply.approval.id !== approvalId || reply.approval.status !== status) {
    throw new CliError("LittleDB returned an unexpected workflow decision.");
  }
  return reply;
}

async function decideWorkflow(
  action: Decision, path: string, runId: string, flags: Flags, request: Request, out: (line: string) => void,
) {
  if (!runIdPattern.test(runId)) throw new CliError("Invalid workflow run id.");
  const versionId = flags.version;
  if (versionId !== undefined && !versionIdPattern.test(versionId)) throw new CliError("Invalid draft version id.");
  const note = flags.note?.trim();
  if (note !== undefined && (note.length === 0 || note.length > 4000)) throw new CliError("--note needs 1 to 4000 characters.");
  const runSegment = encodeURIComponent(runId);
  const runPath = versionId === undefined ? `${path}/runs/${runSegment}` : draftRunPath(`${path}/try`, runSegment, versionId);
  let approvalId = flags["approval-id"];
  if (approvalId === undefined) {
    if (!interactiveDecision()) {
      throw new CliError("Pass --approval-id to make a workflow decision without an interactive terminal.");
    }
    const run = await request<unknown>("GET", runPath);
    if (!isRecord(run) || run.runId !== runId || (versionId !== undefined && run.versionId !== versionId)) {
      throw new CliError("LittleDB returned an unexpected workflow run.");
    }
    const approval = pendingApproval(run);
    if (!approval) throw new CliError("This run has no pending approval.");
    approvalId = approval.id;
    const label = action === "approve" ? "Approve" : "Reject";
    if (await askDecision(approval, `${label} ${approvalId} for ${runId}? [y/N] `) !== "y") return out("Decision skipped.");
  }
  if (!approvalIdPattern.test(approvalId)) throw new CliError("Invalid workflow approval id.");
  const decisionPath = versionId === undefined ? `${runPath}/${action}` : draftRunPath(`${path}/try`, runSegment, versionId, action);
  const reply = await submitDecision(action, decisionPath, runId, approvalId, request, note);
  out(`Run ${runId}, approval ${approvalId}: ${reply.replayed ? "already " : ""}${action === "approve" ? "approved" : "rejected"}.`);
}

async function resolveTryApproval(
  run: Record<string, unknown>, approval: PendingApproval, slug: string, path: string, versionId: string, request: Request,
  writeJson: (value: unknown) => void, warn: (line: string) => void,
) {
  const runId = run.runId;
  if (typeof runId !== "string" || !runIdPattern.test(runId) || run.versionId !== versionId || !versionIdPattern.test(versionId)) {
    throw new CliError("LittleDB returned an approval for an unexpected workflow run or draft.");
  }
  const choice = interactiveDecision()
    ? await askDecision(approval, `Approval ${approval.id} for ${runId}. Approve / Reject / Skip [a/r/S]? `) : "skip";
  const action = choice === "a" || choice === "approve" ? "approve"
    : choice === "r" || choice === "reject" ? "reject" : undefined;
  if (action) {
    const target = draftRunPath(path, encodeURIComponent(runId), versionId, action);
    return writeJson(await submitDecision(action, target, runId, approval.id, request));
  }
  warn(`Workflow approval ${approval.id} is pending.`);
  warn(`littledb workflows approve ${slug} ${runId} --version ${versionId} --approval-id ${approval.id}`);
  // Keep approval content in the interactive preview and the authenticated detail read.
  const { approval: _approval, ...view } = run;
  writeJson({ ...view, approval: { id: approval.id, stepPath: approval.stepPath, status: "pending" } });
}

export async function runWorkflows(
  args: string[],
  flags: Flags,
  missingValues: ReadonlySet<string>,
  request: Request,
  out: (line: string) => void,
  writeJson: (value: unknown) => void,
  warn: (line: string) => void,
): Promise<void> {
  const [action, slug, extra] = args;
  if (action === undefined) return out(workflowsHelp());
  if (!isAction(action)) throw new CliError("Unknown workflows command. Run littledb workflows --help.");
  const isDecision = action === "approve" || action === "reject";
  if (slug === undefined || (isDecision ? extra === undefined || args.length !== 3 : extra !== undefined)) {
    throw new CliError(`Usage: littledb ${usage(action)}`);
  }
  if (!NAME_PATTERN.test(slug)) throw new CliError("Invalid workflow slug.");
  const allowed = ["url", "littledb-url", "key", "project", ...commands[action].flags];
  for (const [flag, value] of Object.entries(flags)) {
    if (!allowed.includes(flag)) throw new CliError(`Unknown flag --${flag}. See littledb workflows ${action} --help.`);
    if (missingValues.has(flag) || !value.trim()) throw new CliError(`--${flag} needs a value.`);
  }
  if (flags.json !== undefined && flags.json !== "true") throw new CliError("--json takes no value.");

  const path = `/workflows/${encodeURIComponent(slug)}`;
  if (action === "approve" || action === "reject") return decideWorkflow(action, path, extra!, flags, request, out);
  const readDraft = () => request<Draft>("GET", `${path}/draft`);
  const printVersion = (verb: string, version: WorkflowVersion) => {
    if (version?.slug !== slug || typeof version.versionId !== "string" || !version.versionId ||
        typeof version.runAddress !== "string" || !version.runAddress) {
      throw new CliError("LittleDB returned an invalid workflow version.");
    }
    out(`${verb} ${version.slug} (${version.versionId}).`);
    out(`Run address: ${version.runAddress}`);
  };

  if (action === "create") {
    const content = await readOwnerContent(flags);
    const created = await request<WorkflowVersion>("POST", "/workflows", { slug, name: flags.name ?? slug, content });
    return printVersion("Created draft for", created);
  }
  if (action === "draft") {
    const draft = await readDraft();
    if (flags.json === "true") return writeJson(draft);
    printVersion("Draft for", draft);
    const { goal, input, output, layout, plan } = draft.content;
    out(`Goal: ${goal}`);
    out(`Input: ${shapeWords(input, layout?.input)}`);
    out(`Output: ${shapeWords(output, layout?.output)}`);
    const steps = Array.isArray(plan?.lwir?.steps) ? plan.lwir.steps.length : 0;
    return out(`Plan: ${steps} ${steps === 1 ? "step" : "steps"}${plan === undefined ? " (no kept plan)" : ""}`);
  }

  // Read local input first so a malformed file never triggers a request.
  const content = action === "edit" ? await readOwnerContent(flags) : undefined;
  const inputArg = action === "try" ? requiredFlag(flags, "input") : undefined;
  const input = inputArg?.startsWith("@")
    ? await readJsonFile(inputArg.slice(1), "input")
    : inputArg === undefined ? undefined : parseJson(inputArg, "input");
  const versionId = flags.version ?? (await readDraft())?.versionId;
  if (typeof versionId !== "string" || !versionId) throw new CliError("LittleDB returned no draft version id.");

  try {
    if (content !== undefined) {
      await warnAboutShapeChanges(request, path, slug, content, warn);
      const edited = await request<WorkflowVersion>("PUT", `${path}/draft`, { versionId, content });
      return printVersion("Saved draft for", edited);
    }
    if (action === "try") {
      const tryPath = `${path}/try`;
      const result = await tryWorkflow(request, tryPath, versionId, input, warn);
      if (isRecord(result) && result.status === "waiting") {
        const approval = pendingApproval(result);
        if (approval) return resolveTryApproval(result, approval, slug, tryPath, versionId, request, writeJson, warn);
      }
      writeJson(result);
      if (isRecord(result) && (result.status === "failed" || result.status === "cancelled")) {
        throw new CliError(`Workflow run ${result.status}.`);
      }
      return;
    }
    const published = await request<WorkflowVersion>("POST", `${path}/publish`, { versionId });
    return printVersion("Published", published);
  } catch (error) {
    if (error instanceof ApiError) {
      if (action === "try" && error.status === 503) {
        throw new ApiError(503, `${error.message}\nThe workflow runtime isn't on this LittleDB yet.`);
      }
      if (error.status === 409 && /The workflow draft changed\./.test(error.message)) {
        throw new ApiError(409, `${error.message}\nRun littledb workflows draft ${slug} to review the current draft.`);
      }
    }
    throw error;
  }
}
