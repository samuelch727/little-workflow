import { parseArgs } from "node:util";
import {
  additionCursor, additionProblem, additionQuery, includesAudience, listResponse, mutationResponse,
  safeAdditionResponse, type AdditionWho, type ManagedAddition,
} from "../additions.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { ReasoningLevelSchema } from "../contract.js";
import { isModelId } from "../models.js";
import { additionConnection, describeAudience, describeModelChoice, selectors } from "./additions.js";
import { ApiResponseError, apiUrl, requestApi } from "./api.js";
import { CliError } from "./auth.js";
import { commandHint } from "./messages.js";
import { terminalJson } from "./skills.js";

const target = "[--for <group>=<value> ...] [--person <id>]";
export const scopedModelsUsage = [
  `models use <provider/model> --agent <a> ${target} [--reasoning <level>]`,
  `models use --agent <a> ${target} --reasoning <level>`,
  `models use default --agent <a> ${target}`,
  "models who --agent <a> [--cursor <token>]",
].map(line => line + " [--project <slug>] [--json]");

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const usage = () => new CliError(`Use ${commandHint("models --help")} for model commands.`);
const invalid = () => new CliError("LittleDB returned an invalid addition response.");
const path = "/v1/additions";
type ModelAddition = Extract<ManagedAddition, { kind: "model" }>;

function parse(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, tokens: true,
      options: {
        agent: string, project: string, json: boolean, verbose: boolean, cursor: string,
        for: { ...string, multiple: true }, person: string, reasoning: string,
        now: boolean, branch: string, message: { ...string, short: "m" },
      },
    });
  } catch {
    // Node can include arguments, including audience values, in its diagnostic.
    throw usage();
  }
  const { values, positionals, tokens } = parsed;
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name) && token.name !== "for") throw usage();
    seen.add(token.name);
  }
  const [action, choice] = positionals;
  const { agent, cursor, project, json, person } = values;
  if (!agent || !NAME_PATTERN.test(agent)) throw new CliError("Choose an agent with --agent <slug>.");
  const common = { agent, project, json };
  if (action === "who") {
    if (positionals.length !== 1 || [...seen].some(flag => !["agent", "cursor", "project", "json", "verbose"].includes(flag))
        || (cursor !== undefined && !additionCursor.safeParse(cursor).success)) throw usage();
    return { ...common, action, cursor } as const;
  }
  if (action !== "use" || positionals.length > 2 || cursor !== undefined) throw usage();
  if (values.now !== undefined || values.branch !== undefined || values.message !== undefined) {
    throw new CliError("Omit --now, --branch and --message when choosing a model for a group or person.");
  }
  const who = selectors(values.for ?? [], person);
  if (!Object.keys(who).length) throw new CliError("Use --for group=value or --person <id> to choose who gets this override.");
  const level = ReasoningLevelSchema.optional().safeParse(values.reasoning);
  if (!level.success) throw new CliError(`Choose a reasoning level with --reasoning: ${ReasoningLevelSchema.options.join(", ")}.`);
  const model = choice?.trim();
  if (model === "default") {
    if (level.data !== undefined) throw usage();
    return { ...common, action: "remove", who } as const;
  }
  if (model !== undefined && !isModelId(model)) throw new CliError("Name the model as provider/model.");
  if (model === undefined && level.data === undefined) throw new CliError("Choose a model, a reasoning level, or both.");
  return { ...common, action, who, choice: { model, reasoning: level.data } } as const;
}

export async function runScopedModels(argv: string[], write: (line: string) => void) {
  const command = parse(argv);
  const connection = await additionConnection(command.project);
  const agent = command.agent;
  const who: AdditionWho = command.action === "who" ? {} : command.who;
  const encoded = Object.values(who).flatMap(value => [
    encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2),
  ]);
  const print = (data: unknown, lines: string[]) => {
    write(command.json ? terminalJson(JSON.stringify(data))
      : lines.join("\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => char === "\n" ? char : " "));
  };
  async function request(method: string, route: string, body?: object): Promise<unknown> {
    const raw = await requestApi(connection, method, apiUrl(connection.url, route), JSON.stringify(body), {
      publicProblem: (status, response) => additionProblem(status, response, connection.key, { who }, encoded),
    });
    if (raw === undefined) throw invalid();
    const result: unknown = JSON.parse(raw);
    if (!safeAdditionResponse(result, connection.key)) throw invalid();
    return result;
  }
  function matches(item: ManagedAddition, state: "live" | "removed"): item is ModelAddition {
    return item.kind === "model" && item.agent === agent && item.state === state &&
      (command.action === "who" || (includesAudience(item.who, who) && includesAudience(who, item.who)));
  }
  async function readPage(cursor?: string) {
    const query = additionQuery(who, agent, "model");
    if (command.action !== "who") query.set("exact", "true");
    if (cursor !== undefined) query.set("cursor", cursor);
    const parsed = listResponse.safeParse(await request("GET", `${path}?${query}`));
    if (!parsed.success || (parsed.data.nextCursor && parsed.data.nextCursor === cursor)) throw invalid();
    const additions: ModelAddition[] = [];
    const ids = new Set<string>();
    for (const item of parsed.data.additions) {
      if (!matches(item, "live") || ids.has(item.id)) throw invalid();
      additions.push(item);
      ids.add(item.id);
    }
    return { ...parsed.data, additions };
  }
  async function findExact() {
    let found: ModelAddition | undefined;
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const { additions, nextCursor } = await readPage(cursor);
      if (additions.length > 1 || (found && additions.length)) throw invalid();
      found ??= additions[0];
      cursor = nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) throw invalid();
      if (cursor) seen.add(cursor);
    } while (cursor);
    return found;
  }

  if (command.action === "who") {
    const page = await readPage(command.cursor);
    const lines = page.additions.flatMap(item => [
      `${describeAudience(item.who)} · ${describeModelChoice(item)}`,
      ...(item.problem ? [`  ${item.problem}`] : []),
    ]);
    if (page.nextCursor) lines.push("Next page: repeat your command with --cursor " + page.nextCursor);
    lines.push("Everyone else uses the agent's own model.");
    return print(page, lines);
  }

  const audience = describeAudience(who);
  const fallback = "These chats use the agent's own model when no other override applies.";
  let previous = await findExact();
  if (command.action === "remove") {
    if (!previous) return print({ action: "unchanged", who }, [`No exact model override for ${audience}.`, fallback]);
    const parsed = mutationResponse.safeParse(await request("DELETE", `${path}/${previous.id}`, {}));
    if (!parsed.success || ("ok" in parsed.data ? parsed.data.id !== previous.id
      : !matches(parsed.data.addition, "removed") || parsed.data.addition.id !== previous.id)) throw invalid();
    return print({ action: "removed", who, ...parsed.data }, [`Removed the model override for ${audience}.`, fallback]);
  }

  const choice = command.choice;
  let raw: unknown;
  if (!previous) {
    try {
      raw = await request("POST", path, { kind: "model", agent, who, ...choice });
    } catch (error) {
      if (!(error instanceof ApiResponseError) || error.status !== 409) throw error;
      // A concurrent create may have won after our read.
      previous = await findExact();
      if (!previous) throw error;
    }
  }
  if (previous) raw = await request("PATCH", `${path}/${previous.id}`, choice);
  const parsed = mutationResponse.safeParse(raw);
  if (!parsed.success) throw invalid();
  if ("ok" in parsed.data) {
    if (parsed.data.id !== previous?.id) throw invalid();
  } else if (!matches(parsed.data.addition, "live") || (previous && parsed.data.addition.id !== previous.id) ||
      parsed.data.addition.model !== choice.model || parsed.data.addition.reasoning !== choice.reasoning) {
    throw invalid();
  }
  const lines = [`Model choice for ${audience} · ${describeModelChoice(choice)}`];
  if (!previous) return print({ action: "created", ...parsed.data }, lines);
  const { model, reasoning } = previous;
  return print({ action: "replaced", ...parsed.data, previous: { model, reasoning } },
    [...lines, `Replaced ${describeModelChoice(previous)}.`]);
}
