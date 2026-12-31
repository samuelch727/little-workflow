import { parseArgs } from "node:util";
import { additionProblem } from "../additions.js";
import { apiUrl, requestApi } from "./api.js";
import { CliError, memoryApiConnection, safeMessage } from "./auth.js";
import { groupApprovalUsage } from "./approvals.js";
import { commandHint } from "./messages.js";

const edits = "[--keeps-apart | --only-sorts] [--inside <group> | --not-inside] [--label <text>] [--note <text>]";
export const groupsUsage = [
  "groups",
  `groups add <name> ${edits}`,
  `groups set <name> ${edits}`,
  "groups order <name> <name> ...",
  "groups delete <name>",
].map(line => `${line} [--project <slug>] [--json]`).concat(groupApprovalUsage);

const namePattern = "[a-z][a-z0-9_-]{0,31}";
const groupName = new RegExp(`^${namePattern}$`);
const reserved = new Set(["person", "user", "agent", "scope", "model", "purpose"]);

function checkName(name: string) {
  if (!groupName.test(name) || reserved.has(name)) {
    throw new CliError("Use a group name of up to 32 lowercase letters, digits, _ or -, starting with a letter. " +
      "The names person, user, agent, scope, model and purpose are reserved.");
  }
}

type GroupRequest = { method: string; path: string; body?: object; confirmation?: string };

function parseGroups(argv: string[]) {
  const usage = () => new CliError(`Use ${commandHint("groups --help")} for group commands.`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, tokens: true,
      options: {
        "keeps-apart": { type: "boolean" }, "only-sorts": { type: "boolean" },
        inside: { type: "string" }, "not-inside": { type: "boolean" },
        label: { type: "string" }, note: { type: "string" },
        project: { type: "string" }, json: { type: "boolean" },
        help: { type: "boolean" }, verbose: { type: "boolean" },
      },
    });
  } catch {
    // Argument diagnostics can include the contents of a note.
    throw usage();
  }
  const { values, positionals, tokens } = parsed;
  if (values.help) return;
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw usage();
    seen.add(token.name);
  }
  const [action, ...names] = positionals;
  const { project, json, inside, label, note, "keeps-apart": apart, "only-sorts": sorts, "not-inside": clear } = values;
  const hasEdits = Object.keys(values).some(flag => !["project", "json", "verbose"].includes(flag));
  if (hasEdits && action !== "add" && action !== "set") throw usage();
  const request = (operation: GroupRequest) => ({ project, json, ...operation });
  const path = "/v1/groups";
  if (action === undefined) return request({ method: "GET", path });
  names.forEach(checkName);
  if (action === "order") {
    if (names.length < 2 || new Set(names).size !== names.length) throw usage();
    return request({ method: "PUT", path: path + "/order", body: { names }, confirmation: "Group order saved." });
  }
  const [name] = names;
  if (!name || names.length !== 1) throw usage();
  if (action === "delete") {
    return request({ method: "DELETE", path: `${path}/${name}`, confirmation: `Deleted group ${name}.` });
  }
  if (action !== "add" && action !== "set") throw usage();
  if ((action === "set" && !hasEdits) || (apart && sorts) || (inside !== undefined && (clear || sorts))) throw usage();
  if (inside !== undefined) {
    checkName(inside);
    if (inside === name) throw new CliError(`${name} is already inside ${name}.`);
  }

  // POST has no parent to clear. Only PATCH accepts an explicit null.
  const body = { kind: apart ? "apart" : sorts ? "sorts" : undefined, inside: clear && action === "set" ? null : inside, label, note };
  return action === "add"
    ? request({ method: "POST", path, body: { name, ...body }, confirmation: `Added group ${name}.` })
    : request({ method: "PATCH", path: `${path}/${name}`, body, confirmation: `Updated group ${name}.` });
}

function showGroups(json: string | undefined, credential: string): string {
  const invalid = () => new CliError("LittleDB returned an invalid group list.");
  const groups = json === undefined ? undefined : JSON.parse(json)?.groups;
  if (!Array.isArray(groups)) throw invalid();
  if (!groups.length) return [
    "No groups yet. Include this line in signUserToken:",
    '  groups: { customer: "acme" }',
    "Group names appear with the first chat that sends them.",
  ].join("\n");

  return groups.map(group => {
    const last = group?.last_value ?? group?.lastValue;
    if (typeof group?.name !== "string" || !groupName.test(group.name) ||
        (group.kind !== "apart" && group.kind !== "sorts") || typeof group.new !== "boolean" ||
        (group.inside != null && (typeof group.inside !== "string" || !groupName.test(group.inside))) ||
        (last != null && typeof last !== "string")) throw invalid();
    const kind = group.new ? "new, keeps things apart until you say otherwise"
      : group.kind === "apart" ? "keeps things apart" : "only sorts";
    const parts = [group.name, kind];
    if (group.inside) parts.push(`inside ${group.inside}`);
    if (Array.isArray(group.open) && group.open.length) parts.push(`open to fixes for everyone: ${group.open.map(String).join(", ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")}`);
    parts.push(last == null ? "no value yet" : `last value ${last.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")}`);
    return safeMessage(parts.join(" · "), [credential]);
  }).join("\n");
}

export async function runGroups(argv: string[], write: (line: string) => void) {
  const command = parseGroups(argv);
  if (!command) return write([
    ...groupsUsage.map(commandHint),
    "",
    "A group keeps things apart (--keeps-apart) or only sorts (--only-sorts).",
    "List every group once when setting the order. Use --not-inside to remove a group from its parent.",
    "Reviews of the shared agent count what goes wrong in a group and never read its chats. Use groups open for your own company's, or a made-up one's: what was said there can reach everyone. The owner says yes in the browser.",
    "Memory from before a group has no value for it, so chats that sign one don't find it. Use groups adopt once to say whose it is. An admin says yes in the browser.",
    "Listing needs project read access. Changes need project admin access. A terminal sign-in can't delete a group. Use LittleDB in your browser.",
  ].join("\n"));
  const connection = await memoryApiConnection(command.project);
  const body = command.body as { note?: string } | undefined;
  const response = await requestApi(connection, command.method, apiUrl(connection.url, command.path),
    JSON.stringify(body), {
      publicProblem: (status, answer) => additionProblem(status, answer, connection.key, body?.note === undefined ? {} : { note: body.note }),
    });
  if (command.json) {
    if (response !== undefined) write(response);
    return;
  }
  write(command.confirmation ?? showGroups(response, connection.key));
}
