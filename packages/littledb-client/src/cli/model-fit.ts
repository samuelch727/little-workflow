import { parseArgs } from "node:util";
import { z } from "zod";
import { additionProblem, audience, includesAudience, safeAdditionResponse, type AdditionWho } from "../additions.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { ResolvedModelSchema } from "../contract.js";
import { isModelId } from "../models.js";
import { additionConnection, describeAudience, describeModelChoice, selectors } from "./additions.js";
import { ApiResponseError, SubjectNotFoundError, apiUrl, requestApi, saysMissingSubject } from "./api.js";
import { CliError } from "./auth.js";
import { dollars } from "./format.js";
import { commandHint } from "./messages.js";
import { terminalJson } from "./skills.js";

const actions = ["show", "yes", "no", "stop"] as const;
type Action = typeof actions[number];
const isAction = (value: string): value is Action => actions.some(action => action === value);

export const modelFitUsage = [
  "models fit <agent> [--mode off|ask|auto] [--yes developer|app] [--each <group|person>] [--may <model> ...] [--max-cost <number|any>]",
  "models fit <agent> [--for <group>=<value> ...] [--person <id>]",
  ...actions.map(action => `models fit ${action} <id>`),
].map(line => line + " [--project <slug>] [--json]");

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/);
const text = z.string();
const cost = z.number().nullable();
const counts = z.int().nonnegative();
const amounts = z.object({ now: cost, next: cost });
const timestamp = z.union([z.number(), z.iso.datetime()]);
const choice = z.object({ model: text, reasoning: ResolvedModelSchema.shape.reasoning });
const modes = z.enum(["off", "ask", "auto"]);
const decisionOwner = z.enum(["developer", "app"]);
// Keep newly introduced mode, state and note strings readable by older clients.
const settings = z.object({ mode: text, yes: decisionOwner, each: text.nullable(), may: z.array(text), maxCostRatio: cost });
const watchCounts = z.object({ answers: counts, complaints: counts, errors: counts, usd: cost });
const fit = z.object({
  id, who: audience, state: text, better: counts, same: counts, worse: counts,
  from: choice, to: choice.nullable(), chats: counts.nullable(), finishedAt: timestamp.nullable(), note: text.nullable(),
  progress: z.object({ done: counts, of: counts }).nullable(),
  answerUsd: amounts, monthUsd: amounts.extend({ now: z.number() }).nullable(), additionId: text.nullable(),
  answeredBy: z.enum(["developer", "app", "littledb"]).nullable(),
  watch: z.object({ before: watchCounts, after: watchCounts }).nullable(),
  back: z.object({ at: timestamp, why: z.enum(["worse", "price"]) }).nullable(),
});
const settingsReply = z.object({ settings });
const overview = settingsReply.extend({
  each: z.array(text), now: choice.extend({ levels: z.array(text) }).nullable(),
  models: z.array(z.object({ id: text, costRatio: cost })), fits: z.array(fit),
});
const receipt = z.object({ fit });
const answer = z.object({ traceId: text.nullable(), answer: z.json(), usd: cost });
const detail = receipt.extend({
  agent: text.nullable(), before: z.array(fit),
  pairs: z.array(z.object({
    of: text, verdict: z.enum(["better", "same", "worse", "none"]), asked: z.json(), now: answer, next: answer,
  })),
});
type Fit = z.infer<typeof fit>;
type SettingsPatch = Partial<z.infer<typeof settings>>;

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const repeated = { ...string, multiple: true } as const;
const settingFlags = ["mode", "yes", "each", "may", "max-cost"];
const selectorFlags = ["for", "person"];
const commonFlags = ["project", "json", "verbose"];
const usage = () => new CliError(`Use ${commandHint("models fit --help")} for model fit commands.`);
const invalid = () => new CliError("LittleDB returned an invalid model fit response.");

function help() {
  return [
    ...modelFitUsage.map(commandHint),
    "Pass a group or person to start one comparison. Repeat --for to require every group value.",
    "Use harness:<slug> for an agent named show, yes, no or stop.",
    "In auto mode, LittleDB switches to the candidate and goes back if outcomes get worse.",
    "In ask mode, --yes selects the developer or an admin for that audience in your app.",
    "Repeat --may to replace the candidate list. Use --max-cost 1 or higher, or any to clear the ceiling.",
    "Use no on a live fit to remove its model override. Use yes after no to restore it.",
    "The show command prints paired chat answers.",
  ].join("\n");
}

function parse(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, tokens: true,
      options: {
        mode: string, yes: string, each: string, may: repeated, "max-cost": string,
        for: repeated, person: string, project: string, json: boolean, verbose: boolean, help: { ...boolean, short: "h" },
      },
    });
  } catch {
    // Node's diagnostic may contain the supplied audience.
    throw usage();
  }
  const { positionals: [target, fitId, ...extra], values, tokens } = parsed;
  if (values.help) return;
  if (!target || extra.length) throw usage();

  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name) && token.name !== "for" && token.name !== "may") throw usage();
    seen.add(token.name);
  }
  const flags = [...seen].filter(flag => !commonFlags.includes(flag));
  const common = { project: values.project, json: values.json };
  if (isAction(target)) {
    const parsedId = id.safeParse(fitId);
    if (!parsedId.success || flags.length) {
      throw new CliError(`Use ${commandHint(`models fit ${target} <id>`)} for a fit, or ${commandHint(`models fit harness:${target}`)} for the agent.`);
    }
    return { ...common, action: target, id: parsedId.data };
  }
  const agent = target.startsWith("harness:") ? target.slice("harness:".length) : target;
  if (!NAME_PATTERN.test(agent)) throw new CliError("Choose an agent slug for models fit.");
  if (fitId !== undefined) throw usage();

  if (flags.some(flag => selectorFlags.includes(flag))) {
    if (flags.some(flag => settingFlags.includes(flag))) throw new CliError("Start a fit and change its settings in separate commands.");
    return { ...common, action: "start" as const, agent, who: selectors(values.for ?? [], values.person) };
  }
  const { mode, yes, each, may, "max-cost": maxCost } = values;
  const patch: SettingsPatch = {};
  if (mode !== undefined) {
    const parsedMode = modes.safeParse(mode);
    if (!parsedMode.success) throw new CliError("Choose --mode off, ask or auto.");
    patch.mode = parsedMode.data;
  }
  if (yes !== undefined) {
    const parsedOwner = decisionOwner.safeParse(yes);
    if (!parsedOwner.success) throw new CliError("Choose --yes developer or app.");
    patch.yes = parsedOwner.data;
  }
  if (each !== undefined) {
    if (!audience.safeParse({ [each]: "sample" }).success) throw new CliError("Use --each with a group name or person.");
    patch.each = each;
  }
  if (may !== undefined) {
    if (may.some(model => !isModelId(model))) throw new CliError("Name each --may model as provider/model.");
    patch.may = may.map(model => model.trim());
  }
  if (maxCost !== undefined) {
    if (maxCost === "any") patch.maxCostRatio = null;
    else {
      const ratio = Number(maxCost);
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(maxCost) || !Number.isFinite(ratio) || ratio < 1) {
        throw new CliError("Choose a number of at least 1 or any for --max-cost.");
      }
      patch.maxCostRatio = ratio;
    }
  }
  return Object.keys(patch).length
    ? { ...common, action: "update" as const, agent, patch }
    : { ...common, action: "list" as const, agent };
}

function settingsLines(value: z.infer<typeof settings>) {
  return [
    `Mode: ${value.mode}`,
    `Who answers in ask mode: ${value.yes}`,
    `Compare for each: ${value.each ?? "—"}`,
    `Candidate list: ${value.may.join(", ") || "—"}`,
    `Maximum cost ratio: ${ratio(value.maxCostRatio)}`,
  ];
}

const ratio = (value: number | null) => value === null ? "any" : `${value}×`;
const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

function formatChoice(value: z.infer<typeof choice> | null) {
  if (value === null) return "—";
  const { model, reasoning } = value;
  return describeModelChoice({ model, reasoning: typeof reasoning === "object" ? `custom:${reasoning.custom}` : reasoning });
}

function fitTable(fits: Fit[]) {
  if (!fits.length) return ["No model fits yet."];
  const includeAnsweredBy = fits.some(item => item.answeredBy !== null);
  const rows = [
    ["Fit", "Audience", "State", "Current → Candidate", "Better / Same / Worse", "Progress",
      ...(includeAnsweredBy ? ["Answered by"] : []), "Note"],
    ...fits.map(item => [
      item.id, describeAudience(item.who), item.state, `${formatChoice(item.from)} → ${formatChoice(item.to)}`,
      `${item.better} / ${item.same} / ${item.worse}`,
      item.progress ? `${item.progress.done}/${item.progress.of}` : "—",
      ...(includeAnsweredBy ? [item.answeredBy ?? "—"] : []), item.note ?? "",
    ]),
  ].map(row => row.map(oneLine));
  const widths = rows[0]!.map((_, column) => rows.reduce((width, row) => Math.max(width, row[column]!.length), 0));
  return rows.map(row => row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ").trimEnd());
}

const usd = (value: number | null) => value === null ? "—" : dollars(value);
const costPair = (value: z.infer<typeof amounts>) => `${usd(value.now)} → ${usd(value.next)}`;

function showLines(value: z.infer<typeof detail>) {
  const item = value.fit;
  const lines = [value.agent === null ? "Model fit" : `Model fit for ${oneLine(value.agent)}`, ...fitTable([item])];
  lines.push(`Cost per answer: ${costPair(item.answerUsd)}`);
  if (item.monthUsd) lines.push(`Monthly cost: ${costPair(item.monthUsd)}`);
  if (item.additionId) lines.push(`Model override: ${oneLine(item.additionId)}`);
  if (item.watch) {
    const { before, after } = item.watch;
    const changes = [
      `answers ${before.answers} → ${after.answers}`,
      `complaints ${before.complaints} → ${after.complaints}`,
      `errors ${before.errors} → ${after.errors}`,
      `cost ${usd(before.usd)} → ${usd(after.usd)}`,
    ];
    lines.push(`Since the switch: ${changes.join(", ")}`);
  }
  if (item.back) lines.push(`Went back: ${item.back.why === "worse" ? "worse outcomes" : "price"}`);
  if (value.before.length) lines.push("", "Previous fits", ...fitTable(value.before));
  if (!value.pairs.length) lines.push("", "No paired answers yet.");
  for (const pair of value.pairs) {
    lines.push("", oneLine(`Pair ${pair.of} · ${pair.verdict}`));
    if (pair.asked !== null) lines.push("  Asked", ...chatText(pair.asked));
    for (const [label, reply] of [["Current", pair.now], ["Candidate", pair.next]] as const) {
      lines.push(oneLine(`  ${label} · ${reply.traceId ?? "no trace"} · ${usd(reply.usd)}`), ...chatText(reply.answer));
    }
  }
  return lines;
}

function chatText(value: z.infer<ReturnType<typeof z.json>>) {
  const message = typeof value === "string" ? value : value === null ? "—" : JSON.stringify(value, null, 2);
  return message.split(/\r?\n/).map(line => "    " + oneLine(line));
}

export async function runModelFit(argv: string[], write: (line: string) => void) {
  const command = parse(argv);
  if (!command) return write(help());
  const agent = "agent" in command ? command.agent : null;
  const connection = await additionConnection(command.project);
  const print = <T>(data: T, render: (value: T) => string[]) =>
    write(command.json ? terminalJson(JSON.stringify(data)) : render(data).join("\n"));

  async function request<T>(schema: z.ZodType<T>, method: string, route: string, body?: object, who?: AdditionWho) {
    const target = apiUrl(connection.url, route);
    let noAgent = false;
    const raw = await requestApi(connection, method, target, JSON.stringify(body), who && {
      publicProblem: (status, problem) => {
        noAgent = saysMissingSubject(status, problem);
        if (status !== 409) return;
        const encoded = Object.values(who).flatMap(value => [
          encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2),
          JSON.stringify(value).slice(1, -1),
        ]);
        const safe = additionProblem(status, problem, connection.key, { who }, encoded);
        if (safe?.message && !/[\w.+-]+(?:@|%40)[\w.-]+\.[\w-]+|\bwho\s*[:=]/iu.test(safe.message)) return safe;
        return { code: "conflict", message: "LittleDB could not start this model fit." };
      },
    }).catch((error: unknown) => {
      if (agent !== null && (noAgent || error instanceof SubjectNotFoundError)) {
        throw new CliError(`No agent "${agent}" in this project.`);
      }
      if (error instanceof ApiResponseError && error.status === 404) {
        throw new CliError(agent !== null ? "This LittleDB does not support model fits yet." : "No such model fit in this project.");
      }
      throw error;
    });
    if (raw === undefined) throw invalid();
    const result: unknown = JSON.parse(raw);
    const parsed = schema.safeParse(result);
    if (!parsed.success || !safeAdditionResponse(result, connection.key)) throw invalid();
    return parsed.data;
  }

  if ("agent" in command) {
    const route = `/v1/subjects/harness:${command.agent}/model-fit`;
    if (command.action === "list") {
      const data = await request(overview, "GET", route);
      return print(data, value => [
        `Model fit for ${command.agent}`, ...settingsLines(value.settings).map(oneLine),
        oneLine(`Available groups: ${value.each.join(", ") || "—"}`),
        oneLine(`Current model: ${formatChoice(value.now)}`),
        ...(value.now ? [oneLine(`Reasoning levels: ${value.now.levels.join(", ") || "—"}`)] : []),
        ...value.models.map(model => oneLine(`  ${model.id} · ${model.costRatio === null ? "unpriced" : ratio(model.costRatio)}`)),
        "", ...fitTable(value.fits),
      ]);
    }
    if (command.action === "update") {
      const data = await request(settingsReply, "PUT", route, command.patch);
      return print(data, value => settingsLines(value.settings).map(oneLine));
    }
    const data = await request(receipt, "POST", route + "s", { who: command.who }, command.who);
    if (!includesAudience(data.fit.who, command.who) || !includesAudience(command.who, data.fit.who)) throw invalid();
    return print(data, value => fitTable([value.fit]));
  }
  const route = `/v1/model-fits/${command.id}`;
  if (command.action === "show") {
    const data = await request(detail, "GET", route);
    if (data.fit.id !== command.id) throw invalid();
    return print(data, showLines);
  }
  const stop = command.action === "stop";
  const data = await request(receipt, "POST", `${route}/${stop ? "stop" : "answer"}`,
    stop ? undefined : { yes: command.action === "yes" });
  if (data.fit.id !== command.id) throw invalid();
  return print(data, value => fitTable([value.fit]));
}
