import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CliError, openBrowser, safeMessage, savedApiConnection } from "./auth.js";
import { guardrailRows, lockPath, unlockAction } from "./locks.js";
import { missingGroups } from "../memory-groups.js";
import { commandHint } from "./messages.js";

const options = "[--reason <text>] [--no-wait] [--project <slug>]";
export const memoryApprovalUsage = "memory decide <change> <approve|reject> --env <name> [--no-wait] [--project <slug>]";
export const apiApprovalUsage = `api --approve <METHOD> <path> [json] ${options}`;
const judgmentCommands = {
  "proposals allow": { method: "POST", ids: ["proposalId"], suffix: "<id> [json]",
    path: ([id]: string[]) => `/v1/proposals/${id}/allow`, batch: true },
  "labels example": { method: "POST", ids: ["evaluatorId"], suffix: "<evaluator> <trace>",
    path: ([id]: string[]) => `/v1/evaluators/${id}/examples`, batch: true },
  "obligations label": { method: "POST", ids: ["obligationId", "targetId"], suffix: "<obligation> <target> <json>",
    path: ([id, target]: string[]) => `/v1/obligations/${id}/targets/${target}/label`, batch: true },
  "datasets attest-expected": { method: "POST", ids: ["datasetId"], suffix: "<dataset> <json>",
    path: ([id]: string[]) => `/v1/datasets/${id}/expected/attest`, batch: true },
  "evaluators attest-spec": { method: "POST", ids: ["evaluatorId"], suffix: "<evaluator> <json>",
    path: ([id]: string[]) => `/v1/evaluators/${id}/spec/attest`, batch: true },
  "holdout update": { method: "PUT", ids: [], suffix: "<json>",
    path: () => "/v1/holdout", batch: false },
  "traces add-score": { method: "POST", ids: ["traceId"], suffix: "<trace> <json>",
    path: ([id]: string[]) => `/v1/traces/${id}/scores`, batch: true },
} as const;
type JudgmentCommand = keyof typeof judgmentCommands;

export function isApprovalCommand(group?: string, command?: string) {
  const name = `${group} ${command}`;
  return name === "proposals approve" || name === "labels add" || name === "approvals status" || name === "memory decide" ||
    name === "guardrails request-edit" || name === "guardrails request-remove" || name === "guardrails unlock" ||
    name === "settings request-outcomes" ||
    name === "model-watch request-details" || name === "model-watch request-import" || name === "model-watch request-reassess" ||
    name === "keys request-revoke" || name === "groups open" || name === "groups close" || name === "groups adopt" || Object.hasOwn(judgmentCommands, name);
}

/** What a person says about a group's values in the browser. Listed with the other group commands. */
export const groupApprovalUsage = [
  `groups open <name> <value> ... ${options}`,
  `groups close <name> <value> ... ${options}`,
  `groups adopt <name> <value> ${options}`,
];

export const approvalUsage = [
  `proposals approve <id> [--note <text>] ${options}`,
  `labels add <evaluator> <trace> <pass|fail|n/a> [--note <text>] [--version <id>] ${options}`,
  `labels add --batch <json-array> ${options}`,
  `guardrails request-edit <id> <json> ${options}`,
  `guardrails request-remove <id> ${options}`,
  `guardrails unlock <path> [--subject <ref>] ${options}`,
  `settings request-outcomes <json|null> ${options}`,
  `model-watch request-details ${options}`,
  `model-watch request-import <json> ${options}`,
  `model-watch request-reassess <event...> ${options}`,
  "keys request-revoke <key-id> [--no-wait] [--project <slug>]",
  ...Object.entries(judgmentCommands).flatMap(([command, spec]) => [
    `${command} ${spec.suffix} ${options}`,
    ...(spec.batch ? [`${command} --batch <json-array> ${options}`] : []),
  ]),
  memoryApprovalUsage,
  "approvals status <id> [--project <slug>]",
];

type Write = (line: string) => void;
type Connection = Awaited<ReturnType<typeof savedApiConnection>>;
type Action = { method: string; path: string; body: unknown };
/** `receipt` takes the finished request's JSON, for a command that says in words what happened. */
type Flags = { project?: string | undefined; noWait?: boolean | undefined; write: Write; receipt?: Write };

const approvalId = z.string().regex(/^apr_[a-f0-9]{96}$/);
const plain = (max: number) => z.string().max(max).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]*$/u);
const verdict = z.enum(["pass", "fail", "n/a"]);
const label = z.strictObject({
  traceId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/), verdict,
  note: plain(10_000).optional(), version: plain(200).min(1).optional(),
});
const bounded = (max: number) => plain(max).min(1);
const traceId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const datasetAttestation = z.strictObject({
  kind: z.enum(["reviewed", "import"]),
  items: z.array(z.strictObject({
    id: z.string().regex(/^itm_[0-9a-hjkmnp-tv-z]{26}$/), inputHash: digest,
    expectedHash: digest, specVersion: plain(200).optional(),
  })).min(1).max(500).refine(items => new Set(items.map(item => item.id)).size === items.length),
  source: plain(2000).optional(), note: plain(4000).optional(),
});
const evaluatorAttestation = z.strictObject({
  evaluatorVersion: bounded(200), specId: bounded(200), specHash: bounded(200),
  inputHashes: z.array(bounded(200)).min(1).max(2000).optional(),
  inputSetHash: digest.optional(), note: plain(4000).optional(),
}).refine(body => (body.inputHashes === undefined) !== (body.inputSetHash === undefined));
const holdout = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("disable") }),
  z.strictObject({ action: z.literal("share"), share: z.number().min(0.01).max(0.05) }),
  z.strictObject({ action: z.enum(["exclude", "include"]), subject: bounded(200) }),
]);
const example = z.strictObject({ traceId });
const obligationLabel = z.strictObject({
  verdict: z.enum(["pass", "fail"]), note: plain(10_000).optional(), historicalHash: digest,
});
const humanScore = z.strictObject({
  name: bounded(200), value: z.number().finite().optional(), label: plain(200).optional(),
  comment: plain(10_000).optional(), spanId: bounded(200).optional(),
}).refine(body => body.value !== undefined || body.label !== undefined);
const guardrailPath = /^\/v1\/guardrails\/(grd_[0-9a-hjkmnp-tv-z]{26})$/;
const settingsPath = /^\/v1\/settings$/;
const guardrailEdit = z.strictObject({
  text: plain(4000).refine(value => value.trim().length >= 3).optional(),
  checks: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["active", "watch", "off"]).optional(),
  strict: z.boolean().optional(),
  subject: plain(200).min(1).nullable().optional(),
}).refine(body => Object.keys(body).length > 0);
const outcome = z.strictObject({
  type: z.enum(["success", "number", "amount"]), matureAfterHours: z.number().positive(),
  missing: z.enum(["zero", "unknown"]), better: z.enum(["higher", "lower"]).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
}).refine(value => (value.type === "amount") === (value.currency !== undefined));
const outcomeDefinitions = z.strictObject({ outcomes: z.record(
  plain(200).min(1).refine(name => name.trim() === name), outcome,
).nullable() });
const modelId = bounded(400);
const agentModels = z.strictObject({ agentModels: z.strictObject({
  default: modelId.optional(),
  models: z.array(z.strictObject({
    id: modelId, paidBy: z.enum(["key", "credits"]), sweep: z.boolean(),
    contextTokens: z.int().positive().nullable().optional(), outputTokens: z.int().positive().nullable().optional(),
  })).min(1),
}) });
const openValues = z.strictObject({ open: z.array(bounded(200)).max(100).refine(values => new Set(values).size === values.length) });
const adoption = z.strictObject({ value: bounded(200) });
const catalogEventId = z.string().regex(/^mce_[0-9a-hjkmnp-tv-z]{26}$/);
const eventPrice = z.strictObject({
  input: z.number(), output: z.number(), cacheRead: z.number().optional(), cacheWrite: z.number().optional(),
});
const catalogEvent = z.strictObject({
  kind: z.enum(["added", "cheaper", "deprecated", "removed"]),
  provider: bounded(200), model: bounded(200), modelId: bounded(200),
  facts: z.strictObject({
    provider: bounded(200), id: bounded(200), model: bounded(200), family: plain(200).optional(), releaseDate: plain(200).optional(),
    toolCall: z.boolean().optional(), structuredOutput: z.boolean().optional(), attachment: z.boolean().optional(),
    input: z.array(plain(200)).optional(), status: z.enum(["deprecated", "beta"]).optional(), aliasOf: plain(200).optional(),
    context: z.number().optional(), output: z.number().optional(),
  }),
  price: eventPrice.optional(), previousPrice: eventPrice.optional(), catalogRevision: bounded(200),
});
const reassessment = z.strictObject({
  eventIds: z.array(catalogEventId).min(1).refine(ids => new Set(ids).size === ids.length),
});
// Names in the details come from people. Drop characters that can change how a terminal shows a line.
const shown = z.string().transform(text => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""));
const modelWatchDetails = z.strictObject({
  model: shown, project: shown, release: shown.nullable(), bundle: shown.nullable(), target: shown.nullable(),
  enrolled: z.boolean(), ready: z.boolean(), canStage: z.boolean(),
  payer: z.strictObject({
    id: shown, version: z.number(), label: shown, scope: z.enum(["project", "organization"]), terms: shown,
    price: z.looseObject({ input: z.number(), output: z.number() }), maxUsd: z.number(),
  }).nullable(),
  events: z.array(z.strictObject({ id: catalogEventId, model: shown, kind: shown, traceId: shown.nullable() })),
});
const reviewedChanges = z.enum(["guardrailEdit", "guardrailRemove", "outcomeDefinitions", "agentModels", "managementKeyRevoke"]);

// Match literal paths before URL parsing. Never dispatch these actions from the terminal.
const noteBody = z.strictObject({ note: plain(4000).optional() });
const routes = [
  { kind: "proposal", method: "POST", path: /^\/v1\/proposals\/(prp_[0-9a-hjkmnp-tv-z]{26})\/approve$/,
    body: noteBody },
  { kind: "label", method: "POST", path: /^\/v1\/evaluators\/(evl_[0-9a-hjkmnp-tv-z]{26})\/labels$/, body: label },
  { kind: "proposalAllow", method: "POST", path: /^\/v1\/proposals\/(prp_[0-9a-hjkmnp-tv-z]{26})\/allow$/, body: noteBody },
  { kind: "example", method: "POST", path: /^\/v1\/evaluators\/(evl_[0-9a-hjkmnp-tv-z]{26})\/examples$/, body: example },
  { kind: "obligationLabel", method: "POST", path: /^\/v1\/obligations\/(obl_[0-9a-hjkmnp-tv-z]{26})\/targets\/(obt_[0-9a-hjkmnp-tv-z]{26})\/label$/, body: obligationLabel },
  { kind: "datasetAttestation", method: "POST", path: /^\/v1\/datasets\/(dst_[0-9a-hjkmnp-tv-z]{26})\/expected\/attest$/, body: datasetAttestation },
  { kind: "evaluatorAttestation", method: "POST", path: /^\/v1\/evaluators\/(evl_[0-9a-hjkmnp-tv-z]{26})\/spec\/attest$/, body: evaluatorAttestation },
  { kind: "holdout", method: "PUT", path: /^\/v1\/holdout$/, body: holdout },
  { kind: "humanScore", method: "POST", path: /^\/v1\/traces\/((?!\.{1,2}\/)[a-zA-Z0-9_.:-]{1,200})\/scores$/, body: humanScore },
  { kind: "memoryDecide", method: "POST", path: /^\/v1\/memory\/changes\/(mchg_[0-9a-hjkmnp-tv-z]{26})\/decide\?env=([a-z0-9][a-z0-9._-]{0,62})$/,
    body: z.strictObject({ action: z.enum(["approve", "reject"]) }) },
  { kind: "guardrailEdit", method: "PATCH", path: guardrailPath, body: guardrailEdit },
  { kind: "guardrailRemove", method: "DELETE", path: guardrailPath, body: z.strictObject({}) },
  { kind: "outcomeDefinitions", method: "PATCH", path: settingsPath, body: outcomeDefinitions },
  { kind: "agentModels", method: "PATCH", path: settingsPath, body: agentModels },
  { kind: "groupOpen", method: "PATCH", path: /^\/v1\/groups\/([a-z][a-z0-9_-]{0,31})$/, body: openValues },
  { kind: "groupAdopt", method: "POST", path: /^\/v1\/groups\/([a-z][a-z0-9_-]{0,31})\/adopt$/, body: adoption },
  { kind: "modelWatchDetails", method: "POST", path: /^\/v1\/model-watch\/details$/, body: z.strictObject({}) },
  { kind: "modelWatchRetain", method: "POST", path: /^\/v1\/model-watch\/events$/, body: catalogEvent },
  { kind: "modelWatchReassess", method: "POST", path: /^\/v1\/model-watch\/reassess$/, body: reassessment },
  { kind: "managementKeyRevoke", method: "POST", path: /^\/v1\/org\/management-keys\/(mkey_[0-9a-hjkmnp-tv-z]{26})\/revoke$/,
    body: z.strictObject({}) },
] as const;

export function approvalRoute(method: string, path: string, body?: unknown) {
  return routes.find(route => route.method === method && route.path.test(path) &&
    (body === undefined || route.body.safeParse(body).success));
}

const terminalSignInRefusal = "Use the requesting terminal sign-in.";
const unknownApprovalRefusal = "LittleDB refused it for a reason this CLI version can't show. Update the CLI, or check the item in LittleDB.";
const approvalErrorEnvelope = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});
/** LittleDB asks nobody about a model list that is already saved. */
export const unchangedModels = "The model list already says this.";
const approvalErrorMessages = new Map([
  ["400:bad_request", new Set([
    "Review this large change directly.",
    "Only judges have examples.",
    "Review a smaller set of dataset items.",
    "Only a deterministic check with an explicit spec can be attested.",
    "This approval is for loosening an existing guardrail.",
    "This operation is not available for browser approval.",
    "The action body is not allowed.",
    "Request one action or up to ten distinct targets of the same batchable kind.",
    "Duplicate approval target.",
    "Catalog event identity must match its facts.",
    "Model watch does not follow this provider.",
    "A selected catalog event no longer exists.",
    unchangedModels,
    "Those values are open already.",
    "Open up to 100 different values of a group that keeps things apart and is inside no other group.",
    "Claude on LittleDB credits isn't open to this organization yet. Use your own Anthropic key.",
  ])],
  ["401:invalid_api_key", new Set(["Management key is invalid, expired or revoked.", "API key is invalid or revoked."])],
  ["401:unauthenticated", new Set(["Sign in or send an API key."])],
  ["403:forbidden", new Set([
    terminalSignInRefusal,
    "This needs project write permission.",
    "This needs an admin.",
    "This needs the project's owner.",
    "This needs the installation owner.",
    "A signed-in organization owner must approve this revocation.",
    "Revoke terminal sign-ins directly in the browser.",
  ])],
  ["404:not_found", new Set(["Approval not found", "Project not found", "Version not found",
    "This project has no model watch."])],
  ["409:conflict", new Set([
    "This proposal needs a direct decision.",
    "Use the direct decision for this proposal.",
    "Use the direct decision for this stored attestation.",
    "This reply cannot be added as an example.",
    "Too many recent approval requests.",
    "The approval changed or was already used.",
    "Model watch is not ready. Enroll it and approve its payer in the browser first.",
  ])],
]);

const modelUse = String.raw`(?:project|agent harness:[a-z0-9_-]+) [a-zA-Z.]+(?: \([a-z ]+ v\d+\))?`;
const modelsInUse = new RegExp(`^Update these settings before removing their models: ${modelUse}(?:, ${modelUse})*\\.$`);

/** Refusals that name a model. Only the names this command sent are shown. */
function modelRefusals(actions: Action[]): string[] {
  return actions.flatMap(({ body }) => agentModels.safeParse(body).data?.agentModels.models ?? []).flatMap(({ id }) => [
    `No ${id.split("/", 1)[0]} connection for "${id}". Add a project or organization connection first.`,
    `No price for "${id}". Add it under Model prices first.`,
    `LittleDB doesn't serve "${id}" on credits; use your own key.`,
  ]);
}

async function safeApprovalError(response: Response, key: string, named: string[], document?: object): Promise<string | undefined> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json" || ![400, 401, 403, 404, 409].includes(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(2048);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) return;
      bytes.set(value, length);
      length += value.length;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    const parsed = approvalErrorEnvelope.safeParse(body);
    if (!parsed.success) return;
    const { code, message } = parsed.data.error;
    if (document && response.status === 400 && code === "bad_request" && missingGroups(message, [key], { body: document })) return message;
    // The list of settings that use a model can be long.
    if (message.length > 240 && !modelsInUse.test(message)) return;
    const allowlist = approvalErrorMessages.get(`${response.status}:${code}`);
    if (!allowlist) return;
    const clean = message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
    // The error envelope does not mark which messages are safe to display in the terminal.
    return allowlist.has(clean) || named.includes(clean) || modelsInUse.test(clean) ? safeMessage(clean, [key]) : unknownApprovalRefusal;
  } catch {
    return;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// Use the same saved sign-in for the deployment read, creation and every poll.
// Only show fixed LittleDB error messages, even in verbose mode.
async function exchange(connection: Connection, path: string, body?: string, named: string[] = [], document?: object): Promise<unknown> {
  const { key, project, url, organization } = connection;
  const response = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST", redirect: "error", credentials: "omit",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${key}`, "x-littledb-project": project, accept: "application/json",
      ...(organization ? { "x-littledb-org": organization } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  }).catch(() => { throw new CliError("Could not confirm the LittleDB approval response. Do not resubmit automatically."); });
  if (response.status !== (body === undefined ? 200 : 201)) {
    const message = await safeApprovalError(response, key, named, document);
    const hint = response.status === 401 || message === terminalSignInRefusal
      ? " Check the requesting terminal sign-in and selected project. Ordinary keys cannot request approvals." : "";
    throw new CliError(`LittleDB approval request returned HTTP ${response.status}.${message ? ` ${message}` : ""}${hint}`);
  }
  return response.json().catch(() => { throw new CliError("Invalid approval response. Do not resubmit automatically."); });
}

export function parseApprovalJson(raw: string): unknown {
  try {
    return JSON.parse(raw, (key, value) => {
      // Strict object parsing can silently drop this key. Never forward it in the original bytes.
      if (key === "__proto__") throw new Error();
      return value;
    });
  } catch {
    throw new CliError("Provide valid JSON for approval.");
  }
}

const created = z.strictObject({
  id: approvalId, url: z.string(), expiresAt: z.iso.datetime(), interval: z.literal(5),
});
const receipt = z.strictObject({
  index: z.int().min(0).max(9), status: z.int().min(200).max(599),
  json: z.union([
    z.strictObject({ proposal: z.strictObject({
      id: z.string().regex(/^prp_[0-9a-hjkmnp-tv-z]{26}$/),
      status: z.enum(["open", "evaluating", "passed", "failed", "approved", "rejected", "rolled_back", "withdrawn"]),
    }) }),
    z.strictObject({ scoreId: z.string().max(200).regex(/^scr_h_[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u), verdict }),
    z.strictObject({ change: reviewedChanges }),
    z.strictObject({ change: z.literal("modelWatchDetails"), details: modelWatchDetails }),
    z.strictObject({ change: z.literal("modelWatchRetain"), event: catalogEventId }),
    z.strictObject({ change: z.literal("modelWatchReassess"), queued: z.boolean() }),
    z.strictObject({ applied: z.literal(true) }),
    z.strictObject({ error: z.strictObject({ code: z.enum(["action_refused", "execution_uncertain"]) }) }),
  ]),
});
const statusResponse = z.union([
  z.strictObject({ status: z.literal("pending") }),
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({ status: z.enum(["approved", "denied", "expired", "failed"]),
    results: z.array(receipt).max(10), uncertain: z.literal(true).optional() }),
]);

async function status(connection: Connection, id: string, write: Write, requests?: Action[]) {
  if (!approvalId.safeParse(id).success) throw new CliError("Invalid approval ID.");
  const parsed = statusResponse.safeParse(await exchange(connection, `/v1/approvals/${id}`));
  const invalid = () => new CliError("Unexpected approval result. Check the outcome before making another request.");
  if (!parsed.success) throw invalid();
  const result = parsed.data;
  if (result.status === "pending") {
    if (!requests) write(JSON.stringify(result));
    return false;
  }
  if (result.status === "ready") {
    if (requests) throw invalid();
    write(JSON.stringify(result));
    return true;
  }
  if ((result.status === "approved" && !result.results.length) ||
      ((result.status === "denied" || result.status === "expired") && result.results.length)) throw invalid();
  let previous = -1;
  for (const { index, status, json } of result.results) {
    if (index <= previous || (requests && index >= requests.length) ||
        (status >= 300) !== ("error" in json) || (result.status === "approved" && status >= 300)) throw invalid();
    previous = index;
    const target = requests?.[index];
    if ("scoreId" in json) {
      if (target && (!target.path.endsWith("/labels") || label.parse(target.body).verdict !== json.verdict)) throw invalid();
      // The server's score ID can include user-controlled trace and evaluator names.
      if (/ldb(m|ak)?_|[^a-zA-Z0-9_.:-]/.test(json.scoreId) || json.scoreId.includes(connection.key)) json.scoreId = "[redacted]";
    }
    if ("proposal" in json && target && target.path !== `/v1/proposals/${json.proposal.id}/approve` &&
        target.path !== `/v1/proposals/${json.proposal.id}/allow`) throw invalid();
    const kind = target && approvalRoute(target.method, target.path, target.body)?.kind;
    if ("applied" in json && target && kind !== "datasetAttestation" && kind !== "evaluatorAttestation" &&
        kind !== "holdout" && kind !== "example" && kind !== "obligationLabel" &&
        kind !== "humanScore" && kind !== "memoryDecide" && kind !== "groupOpen" && kind !== "groupAdopt") throw invalid();
    if ("change" in json && target && kind !== json.change) throw invalid();
  }
  write(safeMessage(JSON.stringify(result), [connection.key]));
  if (result.uncertain || result.results.some(r => r.status >= 500 || ("error" in r.json && r.json.error.code === "execution_uncertain"))) {
    throw new CliError("Execution is uncertain. Check the recorded changes or score settlement. Do not retry.");
  }
  if (result.status === "denied" || result.status === "expired") {
    throw new CliError(`Approval ${result.status}. Nothing was changed.`);
  }
  if (result.status !== "approved") throw new CliError(`Approval ${result.status}. Check any partial results before continuing.`);
  return true;
}

export const approvalRequestLimit = 10;
export const approvalBodyLimit = 16_384;
export const approvalEnvelopeLimit = 128_000;
const approvalWindowMs = 600_000;

function approvalEnvelope(connection: Connection, actions: Action[], reason?: string) {
  const body = JSON.stringify({ requests: actions.map(({ method, path, body }) => {
    // Keep the original key order. Hash the exact compact UTF-8 bytes sent inside the envelope.
    const bodyJson = JSON.stringify(body);
    if (bodyJson.length > approvalBodyLimit) throw new CliError("Approval body exceeds 16,384 characters.");
    return { method, path, bodyJson, bodySha256: createHash("sha256").update(bodyJson, "utf8").digest("hex") };
  }), reason });
  if (body.length > approvalEnvelopeLimit || body.includes(connection.key)) throw new CliError("Approval input exceeds the limit or contains the sign-in key.");

  return body;
}

/** The cell finds a pending approval or a saved receipt by the exact intent and saved sign-in. */
export async function requestDocumentUploadApproval(connection: Connection, intent: object, noWait: boolean, notice: Write) {
  const request = { method: "POST", path: "/v1/approvals/document-upload", body: intent };
  const start = created.safeParse(await exchange(connection, "/v1/approvals", approvalEnvelope(connection, [request]), [], intent));
  if (!start.success) throw new CliError("Could not verify the document approval. Repeat the same command to resume it.");
  const { id, url, expiresAt, interval } = start.data;
  if (url !== `${connection.url}/approve/${id}`) throw new CliError("Could not verify the approval link against your signed-in LittleDB origin.");
  const check = async () => {
    const result = statusResponse.safeParse(await exchange(connection, `/v1/approvals/${id}`));
    if (!result.success) throw new CliError("Could not verify the document approval status.");
    const { status } = result.data;
    if (status === "approved" || status === "ready") return true;
    if (status !== "pending") throw new CliError(`Document approval ${status}. The file was not uploaded.`);
    return false;
  };
  // A saved result is available during normal approval cleanup, even after the write deadline.
  if (await check()) return id;
  const deadline = Math.min(Date.parse(expiresAt), Date.now() + approvalWindowMs);
  notice(`Approve this upload in your browser: ${url}\nApproval ID: ${id}`);
  if (noWait) return;
  openBrowser(url);
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(deadline - Date.now(), interval * 1000)));
    if (await check()) return id;
  }
  throw new CliError("The document approval expired. Run the command again to request a new approval.");
}

export async function requestApproval(
  flags: Flags, requests: Action[], reason?: string, verifiedConnection?: Connection,
) {
  if (!plain(1000).optional().safeParse(reason).success) throw new CliError("Use a plain-text reason of at most 1,000 characters.");
  if (requests.length < 1 || requests.length > approvalRequestLimit) throw new CliError("Request 1–10 approval actions.");
  const connection = await savedApiConnection(flags.project, { approval: true });
  if (verifiedConnection && (connection.url !== verifiedConnection.url || connection.key !== verifiedConnection.key ||
      connection.project !== verifiedConnection.project || connection.organization !== verifiedConnection.organization)) {
    throw new CliError("The saved sign-in changed. Verify the project before requesting approval again.");
  }
  const targets = new Set<string>();
  let firstKind: (typeof routes)[number]["kind"] | undefined;
  for (const request of requests) {
    const route = approvalRoute(request.method, request.path, request.body);
    const kind = route?.kind;
    firstKind ??= kind;
    const batchable = kind === "label" || kind === "proposalAllow" || kind === "datasetAttestation" ||
      kind === "evaluatorAttestation" || kind === "example" || kind === "obligationLabel" || kind === "humanScore";
    if (requests.length > 1 && (kind !== firstKind || !batchable)) {
      throw new CliError("Batch only distinct targets of the same supported kind.");
    }
    if (kind === "memoryDecide" && reason !== undefined) throw new CliError("Memory approval requests take no command text.");
    const parsed = route?.body.safeParse(request.body);
    if (!parsed?.success) throw new CliError("This method, path or body cannot be requested for approval.");
    if (route?.kind === "managementKeyRevoke" && reason !== undefined) {
      throw new CliError("Management key revocation takes only the key ID.");
    }
    const target = kind === "label" && "traceId" in parsed.data ? request.path + "/" + parsed.data.traceId :
      kind === "humanScore" && "name" in parsed.data ? request.path + "/" + parsed.data.name :
      kind === "obligationLabel" ? request.path.split("/targets/")[0]! : request.path;
    if (targets.has(target)) throw new CliError(kind === "label" ? "Choose distinct evaluator and trace pairs." : "Choose distinct approval targets.");
    targets.add(target);
  }

  const body = approvalEnvelope(connection, requests, reason);
  const start = created.safeParse(await exchange(connection, "/v1/approvals", body, modelRefusals(requests)));
  if (!start.success) throw new CliError("Invalid approval response. Check the browser inbox before making another request.");
  const { id, url, expiresAt, interval } = start.data;
  const check = `Check with ${commandHint(`approvals status ${id} --project ${connection.project}`)}.`;
  if (url !== `${connection.url}/approve/${id}`) {
    throw new CliError(`Could not verify the approval link against your signed-in LittleDB origin. ${check}`);
  }
  const deadline = Math.min(Date.parse(expiresAt), Date.now() + approvalWindowMs);
  if (deadline <= Date.now()) throw new CliError(`The approval window has expired. ${check}`);
  flags.write(`Approve this in your browser: ${url}\nApproval ID: ${id}`);
  if (flags.noWait) return;
  openBrowser(url);
  const poll = async () => {
    await new Promise(resolve => setTimeout(resolve, interval * 1000));
    return status(connection, id, flags.receipt ?? flags.write, requests);
  };
  while (Date.now() < deadline) {
    if (await poll()) return;
  }
  // A decision can settle as the window closes. Space the final GET like every other poll.
  if (await poll()) return;
  throw new CliError(`The approval window ended without a confirmed result. ${check} Do not retry automatically.`);
}

function judgmentActions(name: JudgmentCommand, args: string[], batch: string | undefined, invalid: () => CliError) {
  const spec = judgmentCommands[name];
  const action = (ids: string[], body: unknown): Action => ({ method: spec.method, path: spec.path(ids), body });
  if (batch !== undefined) {
    if (!spec.batch || args.length) throw invalid();
    const items = z.array(z.record(z.string(), z.unknown())).min(1).max(10).safeParse(parseApprovalJson(batch));
    if (!items.success) throw invalid();
    return items.data.map(item => {
      const ids = spec.ids.map(field => {
        const id = item[field];
        if (typeof id !== "string") throw invalid();
        delete item[field];
        return id;
      });
      return action(ids, item);
    });
  }
  const ids = args.slice(0, spec.ids.length);
  const payload = args[spec.ids.length];
  if (ids.length !== spec.ids.length || args.length > spec.ids.length + 1) throw invalid();
  if (name === "labels example" && payload) return [action(ids, { traceId: payload })];
  if (name === "labels example" || (payload === undefined && name !== "proposals allow")) throw invalid();
  return [action(ids, payload === undefined ? {} : parseApprovalJson(payload))];
}

/** Ask for one group's list with these values added or taken out. LittleDB takes the whole list, so read it first. */
async function changeOpenValues(flags: Flags, opens: boolean, name: string, values: string[], reason?: string) {
  const connection = await savedApiConnection(flags.project, { approval: true });
  const page = z.object({ groups: z.array(z.object({ name: z.string(), open: z.array(z.string()).default([]) })) })
    .safeParse(await exchange(connection, "/v1/groups"));
  if (!page.success) throw new CliError("LittleDB returned an unexpected response.");
  const group = page.data.groups.find(group => group.name === name);
  if (!group) throw new CliError("There is no such group in this project. See them with " + commandHint("groups") + ".");
  const left = opens ? values.filter(value => !group.open.includes(value)) : values.filter(value => group.open.includes(value));
  if (!left.length) return flags.write(opens ? "Those chats are open already." : "Those chats aren't open.");
  const open = opens ? [...group.open, ...left] : group.open.filter(value => !left.includes(value));
  await requestApproval({ ...flags, receipt: () => flags.write(opens
    ? "Reviews of the shared agent may read those chats from now on."
    : "Reviews of the shared agent only count what goes wrong there from now on.") },
  [{ method: "PATCH", path: `/v1/groups/${name}`, body: { open } }], reason, connection);
}

const beforeGroup = z.object({
  layers: z.array(z.unknown()), workflows: z.number(), more: z.boolean(),
  adopted: z.object({ value: z.string(), kept: z.number(), done: z.boolean() }).nullable(),
});

/** Say whose everything from before a group is. LittleDB moves it after the yes, so wait until it's done. */
async function adoptGroup(flags: Flags, name: string, value: string, reason?: string) {
  const connection = await savedApiConnection(flags.project, { approval: true });
  const read = async () => {
    const page = beforeGroup.safeParse(await exchange(connection, `/v1/groups/${name}/before`));
    if (!page.success) throw new CliError("LittleDB returned an unexpected response.");
    return page.data;
  };
  const { layers, workflows, more } = await read();
  if (!layers.length && !workflows && !more) return flags.write(`Nothing is from before ${name}.`);
  await requestApproval({ ...flags, receipt: () => {} }, [{ method: "POST", path: `/v1/groups/${name}/adopt`, body: { value } }], reason, connection);
  if (flags.noWait) return;
  let adopted = (await read()).adopted;
  while (adopted?.value === value && !adopted.done) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    adopted = (await read()).adopted;
  }
  if (adopted?.value !== value) throw new CliError(`Somebody has given it to another ${name} meanwhile. See ${commandHint("groups")}.`);
  flags.write(safeMessage(`What was there before belongs to ${value} now.${adopted.kept
    ? ` ${adopted.kept === 1 ? "One memory stays where it was, because there is a newer one in its place or it" : `${adopted.kept} memories stay where they were, because there is a newer one in their place or they`} can't be opened.` : ""}`, [connection.key]));
}

export async function runApprovalCommand(argv: string[], write: Write) {
  const usage = [...groupApprovalUsage, ...approvalUsage].filter(line => line.startsWith(argv[0] + " ")).map(line => `Usage: ${commandHint(line)}`).join("\n");
  const invalid = () => new CliError(usage);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
      project: { type: "string" }, help: { type: "boolean" }, verbose: { type: "boolean" },
      reason: { type: "string" }, "no-wait": { type: "boolean" }, note: { type: "string" },
      version: { type: "string" }, batch: { type: "string" }, env: { type: "string" },
      subject: { type: "string" },
    } });
  } catch { throw invalid(); }
  const { values, positionals, tokens } = parsed;
  if (values.help) return write(usage);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw invalid();
    seen.add(token.name);
  }
  const [command, action, id, traceId, verdict] = positionals;
  const { project, reason, note, version, batch, env, subject, "no-wait": noWait } = values;
  const flags = { project, write, noWait };
  if (command === "memory" && action === "decide") {
    if (!id || !env || (traceId !== "approve" && traceId !== "reject") || positionals.length !== 4 ||
        [reason, note, version, batch].some(value => value !== undefined)) throw invalid();
    return requestApproval(flags, [{ method: "POST", path: `/v1/memory/changes/${id}/decide?env=${env}`,
      body: { action: traceId } }]);
  }
  if (env !== undefined) throw invalid();
  if (command === "guardrails" && action === "unlock") {
    if (!id || positionals.length !== 3 || subject === "" || [note, version, batch].some(value => value !== undefined)) throw invalid();
    const locked = lockPath(id);
    const connection = await savedApiConnection(project, { approval: true });
    const rows = guardrailRows.safeParse(await exchange(connection, "/v1/guardrails?runs=false"));
    if (!rows.success) throw new CliError("LittleDB returned an unexpected response.");
    return requestApproval(flags, [unlockAction(rows.data.guardrails, locked, subject)], reason, connection);
  }
  if (subject !== undefined) throw invalid();
  if (command === "approvals" && action === "status" && id && positionals.length === 3) {
    if ([reason, note, version, batch, noWait].some(value => value !== undefined)) throw invalid();
    await status(await savedApiConnection(project, { approval: true }), id, write);
    return;
  }
  if (command === "groups") {
    const values = positionals.slice(3);
    if (action === "adopt" && values.length !== 1) throw invalid();
    if (!id || !values.length || new Set(values).size !== values.length || values.some(value => !value.trim()) ||
        [note, version, batch].some(value => value !== undefined)) throw invalid();
    if (action === "adopt") return adoptGroup(flags, id, values[0]!, reason);
    return changeOpenValues(flags, action === "open", id, values, reason);
  }
  if (command === "proposals" && action === "approve" && id && positionals.length === 3 &&
      version === undefined && batch === undefined) {
    return requestApproval(flags, [{ method: "POST", path: `/v1/proposals/${id}/approve`, body: { note } }], reason);
  }
  if (command === "keys" && action === "request-revoke" && id && positionals.length === 3) {
    if ([reason, note, version, batch].some(value => value !== undefined)) throw invalid();
    return requestApproval(flags, [{ method: "POST", path: `/v1/org/management-keys/${id}/revoke`, body: {} }]);
  }
  if ((command === "guardrails" || command === "settings") &&
    [note, version, batch].every(value => value === undefined) && id) {
    const path = `/v1/guardrails/${id}`;
    if (command === "guardrails" && action === "request-edit" && positionals.length === 4 && traceId) {
      return requestApproval(flags, [{ method: "PATCH", path, body: parseApprovalJson(traceId) }], reason);
    }
    if (command === "guardrails" && action === "request-remove" && positionals.length === 3) {
      return requestApproval(flags, [{ method: "DELETE", path, body: {} }], reason);
    }
    if (command === "settings" && action === "request-outcomes" && positionals.length === 3) {
      return requestApproval(flags, [{ method: "PATCH", path: "/v1/settings", body: { outcomes: parseApprovalJson(id) } }], reason);
    }
  }
  if (command === "model-watch") {
    if ([note, version, batch].some(value => value !== undefined)) throw invalid();
    const request = (path: string, body: unknown) => requestApproval(flags, [{ method: "POST", path: `/v1/model-watch/${path}`, body }], reason);
    if (action === "request-details" && positionals.length === 2) return request("details", {});
    if (action === "request-import" && id && positionals.length === 3) {
      const event = parseApprovalJson(id);
      if (!catalogEvent.safeParse(event).success) {
        throw new CliError("Provide one catalog event with kind, provider, model, modelId, catalogRevision and facts, and no other fields.");
      }
      return request("events", event);
    }
    if (action === "request-reassess" && id) {
      const eventIds = positionals.slice(2);
      if (!reassessment.safeParse({ eventIds }).success) throw new CliError("Provide distinct catalog event IDs from the model watch details.");
      return request("reassess", { eventIds });
    }
    throw invalid();
  }
  const judgment = `${command} ${action}` as JudgmentCommand;
  if (Object.hasOwn(judgmentCommands, judgment)) {
    if (note !== undefined || version !== undefined) throw invalid();
    return requestApproval(flags, judgmentActions(judgment, positionals.slice(2), batch, invalid), reason);
  }
  if (command !== "labels" || action !== "add") throw invalid();
  if (batch === undefined && id && positionals.length === 5) {
    return requestApproval(flags, [{ method: "POST", path: `/v1/evaluators/${id}/labels`,
      body: { traceId, verdict, note, version } }], reason);
  }
  if (batch === undefined || positionals.length !== 2 || note !== undefined || version !== undefined) throw invalid();
  const items = parseApprovalJson(batch);
  const labels = z.array(label.extend({ evaluatorId: z.string() })).min(1).max(10).safeParse(items);
  if (!labels.success) throw new CliError("Use --batch with 1–10 labels containing evaluatorId, traceId, verdict and optional note and version.");
  return requestApproval(flags, labels.data.map(({ evaluatorId, ...body }) => ({
    method: "POST", path: `/v1/evaluators/${evaluatorId}/labels`, body,
  })), reason);
}
