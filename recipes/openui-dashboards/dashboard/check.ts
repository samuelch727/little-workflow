import { autoClose, createParser, mergeStatements, parseExpression, split, tokenize, walkAST, type ASTNode } from "@openuidev/lang-core";
import type { z } from "zod";
import { hrInputs } from "../hr/contracts.ts";
import type { DashboardToolOutput } from "./api.ts";
import { createDashboardLibrary } from "./parts.ts";

const parser = createParser(createDashboardLibrary().toJSONSchema(), "Dashboard");
const dynamic = Symbol("dynamic");

function syntaxProblem(code: string) {
  const stack: string[] = [];
  const fragments = /"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[A-Za-z_$][\w]*|\d+|[@().,()[\]{}:+*/%<>=!?&|\s-]/gu;
  let offset = 0;
  for (const match of code.matchAll(fragments)) {
    const token = match[0];
    if (match.index !== offset) return "Use valid OpenUI tokens and close all quoted strings.";
    offset += token.length;
    if (token === "(" || token === "[" || token === "{") stack.push(token);
    if (token === ")" && stack.pop() !== "(" || token === "]" && stack.pop() !== "[" ||
      token === "}" && stack.pop() !== "{") return "Use matching brackets in the OpenUI program.";
  }
  if (offset !== code.length) return "Use valid OpenUI tokens and close all quoted strings.";
  if (stack.length) return "Finish all strings and brackets.";
  return undefined;
}

function readStatements(ui: string) {
  const statements = new Map<string, ASTNode>();
  const problems: string[] = [];
  // The streaming parser accepts plain prose and silently skips some invalid lines.
  // Tool input is a complete, unfenced program. Account for every source line.
  const code = ui.replace(/("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')|(?:\/\/|#)[^\r\n]*/gu, "$1");
  const tokens = tokenize(code);
  const blocks = split(tokens);
  const syntax = syntaxProblem(code);
  if (syntax) problems.push(syntax);
  else if (autoClose(code).wasIncomplete) problems.push("Finish all strings and brackets.");
  let offset = 0;
  for (const block of blocks) {
    if (code.slice(offset, block.start).trim()) problems.push("Write only OpenUI assignments, one statement per line.");
    offset = block.end ?? code.length;
    if (statements.has(block.id)) problems.push(`Define "${block.id}" only once.`);
    const expression = parseExpression(block.tokens);
    walkAST(expression, node => {
      if (node.k === "Comp" && node.name === "Mutation") problems.push(`${block.id}: dashboards cannot contain a Mutation.`);
    });
    statements.set(block.id, expression);
  }
  if (code.slice(offset).trim() || statements.size === 0) {
    problems.push("Write a complete OpenUI assignment, with no prose or Markdown fences.");
  }
  return { statements, problems };
}

function refs(ast: ASTNode) {
  const names = new Set<string>();
  walkAST(ast, node => {
    if (node.k === "Ref" || node.k === "RuntimeRef" || node.k === "StateRef") names.add(node.n);
  });
  return names;
}

function reachableFrom(start: Iterable<string>, statements: Map<string, ASTNode>) {
  const pending = [...start];
  const seen = new Set<string>();
  for (const name of pending) {
    if (seen.has(name)) continue;
    seen.add(name);
    const ast = statements.get(name);
    if (ast) for (const ref of refs(ast)) pending.push(ref);
  }
  return seen;
}

function literal(ast: ASTNode, statements: Map<string, ASTNode>, seen = new Set<string>()): unknown {
  switch (ast.k) {
    case "Null": return null;
    case "Str": case "Num": case "Bool": return ast.v;
    case "Ref": case "StateRef": {
      const target = statements.get(ast.n);
      if (!target || seen.has(ast.n)) return dynamic;
      const next = new Set(seen).add(ast.n);
      return literal(target, statements, next);
    }
    case "UnaryOp": {
      const value = literal(ast.operand, statements, seen);
      if (ast.op === "-" && typeof value === "number") return -value;
      if (ast.op === "!" && typeof value === "boolean") return !value;
      return dynamic;
    }
    case "Arr": return ast.els.map(node => literal(node, statements, seen));
    case "Obj": return Object.fromEntries(ast.entries.map(([key, node]) => [key, literal(node, statements, seen)]));
    default: return dynamic;
  }
}

type Call = Extract<ASTNode, { k: "Comp" }>;

function checkQuery(id: string, call: Call, statements: Map<string, ASTNode>) {
  const [tool, args, defaults] = call.args;
  if (tool?.k !== "Str" || !Object.hasOwn(hrInputs, tool.v)) {
    return [`${id}: name one of the HR tools in Query's first argument.`];
  }
  const problems: string[] = [];
  if (call.args.length > 4) problems.push(`${id}: Query takes at most four arguments.`);
  if (defaults && defaults.k !== "Null") problems.push(`${id}: omit Query defaults so values come from the HR tool.`);
  if (args?.k !== "Obj") return [...problems, `${id}: pass Query arguments as an object.`];

  const input = Object.fromEntries(args.entries.map(([key, node]) => [key, literal(node, statements)]));
  if (Object.keys(input).length !== args.entries.length) problems.push(`${id}: use each Query argument once.`);
  const parsed = hrInputs[tool.v as keyof typeof hrInputs].safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (typeof key === "string" && input[key] === dynamic) continue;
      problems.push(`${id} (${tool.v})${key === undefined ? "" : ` argument "${String(key)}"`}: ${issue.message}`);
    }
  }
  return problems;
}

/** Every choice a filter offers must be one its Queries accept, not only the first. */
function checkChoices(id: string, select: Call, statements: Map<string, ASTNode>) {
  const variable = select.args[1];
  const options = select.args[2] && literal(select.args[2], statements);
  if (variable?.k !== "StateRef" || !Array.isArray(options)) return [];
  const problems: string[] = [];
  for (const query of statements.values()) {
    if (query.k !== "Comp" || query.name !== "Query") continue;
    const [tool, args] = query.args;
    if (tool?.k !== "Str" || !Object.hasOwn(hrInputs, tool.v) || args?.k !== "Obj") continue;
    const inputs: Record<string, z.ZodType> = hrInputs[tool.v as keyof typeof hrInputs].shape;
    for (const [key, value] of args.entries) {
      if (value.k !== "StateRef" || value.n !== variable.n) continue;
      for (const option of options) {
        if (option !== dynamic && inputs[key]?.safeParse(option).success === false) {
          problems.push(`${id}: ${tool.v} does not accept ${JSON.stringify(option)} as "${key}".`);
        }
      }
    }
  }
  return problems;
}

export function checkDashboard(ui: string): DashboardToolOutput {
  try {
    const { statements, problems } = readStatements(ui);
    const result = parser.parse(ui);
    problems.push(...result.meta.errors.map(error => error.message));
    if (result.meta.incomplete) problems.push("Finish the OpenUI program before rendering.");
    if (result.root?.typeName !== "Dashboard") problems.push("Set root = Dashboard(...).");
    const reachable = reachableFrom(["root"], statements);
    const unknown = new Set(result.meta.unresolved);
    const orphaned = new Set(result.meta.orphaned);
    const filters = new Set<string>();
    const queryInputs = new Set<string>();
    const queries = new Set(result.queryStatements.map(query => query.statementId));

    for (const [id, ast] of statements) {
      if (!reachable.has(id)) orphaned.add(id);
      for (const ref of refs(ast)) if (!statements.has(ref)) unknown.add(ref);
      walkAST(ast, node => {
        if (node.k !== "Comp") return;
        if (node.name === "Query") {
          if (node !== ast || !queries.has(id)) problems.push(`${id}: declare each Query in its own statement.`);
          problems.push(...checkQuery(id, node, statements));
          if (node.args[1]) {
            for (const dep of reachableFrom(refs(node.args[1]), statements)) queryInputs.add(dep);
          }
        }
        if (node.name === "Select") {
          const value = node.args[1];
          if (value?.k === "StateRef") filters.add(value.n);
          else problems.push(`${id}: bind Select to a declared \$variable.`);
          problems.push(...checkChoices(id, node, statements));
        }
        if (node.name === "Ask") {
          const action = node.args[1];
          if (action?.k !== "Comp" || action.name !== "ToAssistant" || action.args[0]?.k !== "Str") {
            problems.push(`${id}: use @ToAssistant("full follow-up question") for Ask.`);
          }
        }
        if (["Stat", "BarChart", "LineChart", "Table"].includes(node.name) && node.args[1]) {
          const sources = reachableFrom(refs(node.args[1]), statements);
          if (![...sources].some(name => queries.has(name))) {
            problems.push(`${id}: bind ${node.name}'s data to an HR Query result.`);
          }
        }
      });
    }

    for (const name of unknown) problems.push(`Define the referenced name "${name}".`);
    for (const name of orphaned) problems.push(`Use "${name}" in the dashboard or remove it.`);
    for (const name of filters) {
      if (!queryInputs.has(name)) problems.push(`Use the filter "${name}" in a Query's arguments or remove the Select.`);
    }
    return problems.length ? { ok: false, problems: [...new Set(problems)] } : { ok: true, ui };
  } catch {
    return { ok: false, problems: ["OpenUI could not parse this program. Check the syntax of every statement."] };
  }
}

export function editDashboard(ui: string, changes: string): DashboardToolOutput {
  try {
    const patch = readStatements(changes);
    if (patch.problems.length) return { ok: false, problems: patch.problems };
    const merged = mergeStatements(ui, changes);
    const result = checkDashboard(merged);
    if (!result.ok) return result;
    const remaining = readStatements(merged).statements;
    const problems = [...patch.statements].flatMap(([name, ast]) =>
      ast.k === "Null" || remaining.has(name) ? [] : [`Use the changed statement "${name}" or remove it from the patch.`]);
    return problems.length ? { ok: false, problems } : result;
  } catch {
    return { ok: false, problems: ["OpenUI could not merge this patch. Check the syntax of the changed statements."] };
  }
}

export function dashboardTitle(ui: string) {
  const title = parser.parse(ui).root?.props.title;
  return typeof title === "string" && title.trim() ? title.trim() : "Untitled dashboard";
}
