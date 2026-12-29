import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = resolve(app, '../../packages/littledb-client/src/cli');
const unknown = Symbol('unknown');
const functions = new Map();
const sourceFiles = await Promise.all(['main', 'auth'].map(async (name) => {
  const text = await readFile(join(sourceDir, `${name}.ts`), 'utf8');
  return ts.createSourceFile(`${name}.ts`, text, ts.ScriptTarget.Latest, true);
}));
for (const file of sourceFiles) {
  for (const node of file.statements) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const name = file.fileName === 'auth.ts' && node.name.text === 'config' ? 'resolveConfig' : node.name.text;
      functions.set(name, node);
    }
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isArrowFunction(decl.initializer)) {
          functions.set(decl.name.text, decl.initializer);
        }
      }
    }
  }
}
const run = functions.get('runMain');
const dispatch = run.body.statements.find(ts.isSwitchStatement);
if (!dispatch || !ts.isIdentifier(dispatch.expression) || dispatch.expression.text !== 'command') {
  throw new Error('CLI command switch changed; update the source reader.');
}
const commands = new Map(dispatch.caseBlock.clauses
  .filter((node) => ts.isCaseClause(node) && ts.isStringLiteral(node.expression))
  .map((node) => [node.expression.text, node]));

// Commands of two words, such as `guardrails lock`, with the flags they take: the table in improvement.ts.
const improvement = ts.createSourceFile('improvement.ts',
  await readFile(join(sourceDir, 'improvement.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const table = improvement.statements.filter(ts.isVariableStatement).flatMap((node) => [...node.declarationList.declarations])
  .find((decl) => decl.name.getText() === 'commands')?.initializer;
if (!table || !ts.isAsExpression(table) || !ts.isObjectLiteralExpression(table.expression)) {
  throw new Error('The command table in improvement.ts changed; update the source reader.');
}
const pairs = new Map(table.expression.properties.filter((node) => ts.isPropertyAssignment(node) && (ts.isStringLiteral(node.name) || ts.isIdentifier(node.name)))
  .map((node) => [node.name.text, node.initializer.elements[1]])
  .filter(([, flags]) => ts.isArrayLiteralExpression(flags))
  .map(([name, flags]) => [name, new Set([...flags.elements.map((flag) => flag.text), 'project', 'json'])]));

// Some commands read their flags in their own file, before the switch in main.ts. For those, a flag
// counts when a line about the command names it: a usage line anywhere, or a line of its own file.
const sources = await Promise.all((await readdir(sourceDir))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map(async (name) => ({ name, lines: (await readFile(join(sourceDir, name), 'utf8')).split(/\n|\\n/) })));
// `doctor` is another name for `migrate check`.
const linesAbout = (command) => command === 'doctor' ? linesAbout('migrate') : sources.flatMap(({ name, lines }) =>
  name === `${command}.ts` || name.startsWith(`${command}-`) ? lines
    : lines.filter((line) => new RegExp(`(?:^|["'\`\\s|])${command} `).test(line)));
const hasUsage = (command) => command === 'doctor' || sources.some(({ lines }) =>
  lines.some((line) => new RegExp(`^\\s*(?:.*["'\`])?${command} [\\[<a-z-]`).test(line)));
const inUsage = (command, flag) => linesAbout(command).some((line) => new RegExp(`--${flag}(?![\\w-])`).test(line));
// `--list` and `--no-wait` stand alone in a usage line. `--note <text>` and `--mode off|on` don't.
const standsAlone = (command, flag) => linesAbout(command).some((line) =>
  new RegExp(`--${flag}(?:[\\])|"'\`]|$| (?:[\\[(|]|--))`).test(line));

function value(node, env) {
  if (!node) return undefined;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) {
    return value(node.expression, env);
  }
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(node)) return node.text === 'undefined' ? undefined : env.has(node.text) ? env.get(node.text) : unknown;
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map((item) => ts.isSpreadElement(item) ? value(item.expression, env) : [value(item, env)]);
    return items.some((item) => !Array.isArray(item)) ? unknown : items.flat();
  }
  if (ts.isObjectLiteralExpression(node)) {
    const object = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) return unknown;
      object[prop.name.text] = value(prop.initializer, env);
    }
    return object;
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const object = value(node.expression, env);
    const key = ts.isPropertyAccessExpression(node) ? node.name.text : value(node.argumentExpression, env);
    return object !== unknown && object != null && key !== unknown ? object[key] : unknown;
  }
  if (ts.isConditionalExpression(node)) {
    const test = value(node.condition, env);
    return test === unknown ? unknown : value(test ? node.whenTrue : node.whenFalse, env);
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = value(node.operand, env);
    return operand === unknown ? unknown : !operand;
  }
  if (ts.isBinaryExpression(node)) {
    const left = value(node.left, env), right = value(node.right, env);
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (left !== unknown && !left) return left;
      return left !== unknown ? right : unknown;
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      if (left !== unknown && left) return left;
      return left !== unknown ? right : unknown;
    }
    if (left === unknown || right === unknown) return unknown;
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return left === right;
    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return left !== right;
    if (op === ts.SyntaxKind.QuestionQuestionToken) return left ?? right;
    if (op === ts.SyntaxKind.GreaterThanToken) return left > right;
  }
  return unknown;
}

function bind(name, result, env) {
  if (ts.isIdentifier(name)) env.set(name.text, result);
  else if (ts.isArrayBindingPattern(name)) name.elements.forEach((item, index) => {
    if (ts.isBindingElement(item)) bind(item.name, Array.isArray(result) ? result[index] : unknown, env);
  });
}

function terminates(node, env) {
  if (!node) return false;
  if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) return true;
  if (ts.isBlock(node)) return node.statements.some((stmt) => terminates(stmt, env));
  if (ts.isIfStatement(node)) {
    const decision = value(node.expression, env);
    if (decision === unknown) return terminates(node.thenStatement, env) && terminates(node.elseStatement, env);
    return terminates(decision ? node.thenStatement : node.elseStatement, env);
  }
  return false;
}

// Follow only source functions. Evaluate argument/action branches to keep each
// command's flags separate, including users export/delete and project secrets.
function flagsIn(node, env, seen = new Set(), found = new Set()) {
  if (!node) return found;
  const visit = (child) => { flagsIn(child, env, seen, found); };
  if (ts.isBlock(node) || ts.isCaseClause(node)) {
    for (const stmt of node.statements) {
      visit(stmt);
      if (terminates(stmt, env)) break;
    }
    return found;
  }
  if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
    const condition = ts.isIfStatement(node) ? node.expression : node.condition;
    visit(condition);
    const decision = value(condition, env);
    if (decision !== false) visit(ts.isIfStatement(node) ? node.thenStatement : node.whenTrue);
    if (decision === unknown || !decision) visit(ts.isIfStatement(node) ? node.elseStatement : node.whenFalse);
    return found;
  }
  if (ts.isVariableDeclaration(node)) {
    bind(node.name, value(node.initializer, env), env);
    // CLI limit names are the keys of its fields lookup, not flags.foo reads.
    if (node.name.getText() === 'fields' && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) found.add(prop.name.text);
    }
  }
  if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && node.expression.getText() === 'flags') {
    const key = ts.isPropertyAccessExpression(node) ? node.name.text : value(node.argumentExpression, env);
    if (typeof key === 'string') found.add(key);
  }
  if (ts.isCallExpression(node)) {
    // Source allowlists also declare meaningful flags, including common auth.
    if (ts.isPropertyAccessExpression(node.expression) && ['includes', 'has'].includes(node.expression.name.text)
      && node.arguments[0]?.getText() === 'flag') {
      let names = value(node.expression.expression, env);
      const owner = node.expression.expression;
      if (ts.isIdentifier(owner)) {
        const declaration = [...sourceFiles[0].statements].flatMap((stmt) => ts.isVariableStatement(stmt) ? [...stmt.declarationList.declarations] : [])
          .find((decl) => decl.name.getText() === owner.text);
        if (declaration?.initializer && ts.isNewExpression(declaration.initializer)) names = value(declaration.initializer.arguments?.[0], env);
      }
      if (Array.isArray(names)) names.filter((name) => typeof name === 'string').forEach((name) => found.add(name));
    }
    if (ts.isIdentifier(node.expression)) {
      const name = node.expression.text, fn = functions.get(name);
      if (fn && !seen.has(name) && !['main', 'runMain', 'parseArgs'].includes(name)) {
        const inner = new Map(env), next = new Set(seen).add(name);
        fn.parameters.forEach((param, index) => bind(param.name, value(node.arguments[index], env), inner));
        flagsIn(fn.body, inner, next, found);
      }
    }
  }
  ts.forEachChild(node, visit);
  return found;
}

function booleanFlags(name) {
  const declaration = sourceFiles[0].statements.filter(ts.isVariableStatement)
    .flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText() === name);
  return new Set(value(declaration.initializer.arguments[0], new Map()));
}
const booleans = booleanFlags('BOOLEAN_FLAGS');
const triggerBooleans = booleanFlags('TRIGGER_BOOLEAN_FLAGS');
const aliases = new Map();
function readAliases(node) {
  if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression) && ts.isStringLiteral(node.expression.right)
    && /^-[^-]/.test(node.expression.right.text)) {
    for (const name of flagsIn(node.thenStatement, new Map())) aliases.set(node.expression.right.text, name);
  }
  ts.forEachChild(node, readAliases);
}
readAliases(functions.get('parseArgs'));
if (aliases.get('-m') !== 'message') throw new Error('CLI short-flag reader needs updating.');
const globals = new Set();
for (const stmt of run.body.statements) {
  if (stmt === dispatch) break;
  if (!ts.isVariableStatement(stmt) || !stmt.getText().includes('parseArgs(')) flagsIn(stmt, new Map(), new Set(), globals);
}

function choicesIn(node, variable) {
  const choices = new Set();
  function visit(child) {
    if (ts.isBinaryExpression(child) && child.left.getText() === variable && ts.isStringLiteral(child.right)
      && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(child.operatorToken.kind)) {
      choices.add(child.right.text);
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return choices;
}

function shellWords(script) {
  const words = [];
  let word = '', quote = '', started = false, quoted = false;
  const push = () => { if (started) words.push({ text: word, quoted }); word = ''; started = quoted = false; };
  for (let i = 0; i < script.length; i++) {
    const char = script[i];
    if (char === '\\' && quote !== "'") {
      if (script[i + 1] === '\n') { i++; continue; }
      word += script[++i] ?? ''; started = true; continue;
    }
    if (quote) { if (char === quote) quote = ''; else word += char; continue; }
    if (char === '"' || char === "'") { quote = char; started = quoted = true; continue; }
    if (char === '#' && !started) { while (i < script.length && script[i] !== '\n') i++; push(); words.push(null); continue; }
    if ('\n|;&'.includes(char)) { push(); words.push(null); continue; }
    if (/\s/.test(char)) { push(); continue; }
    word += char; started = true;
  }
  if (quote) throw new Error('Unclosed shell quote');
  push();
  return words;
}

export function checkBash(script) {
  let checked = 0;
  const segments = [[]];
  for (const word of shellWords(script)) word === null ? segments.push([]) : segments.at(-1).push(word);
  for (const segment of segments) {
    let start = 0;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[start]?.text ?? '')) start++;
    if (['env', 'command', 'exec'].includes(segment[start]?.text)) start++;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[start]?.text ?? '')) start++;
    const executable = segment[start]?.text;
    if (executable === 'littledb') throw new Error('Bare littledb command; use npx @little-stack/littledb@alpha.');
    if (executable !== 'npx') continue;
    const packageIndex = segment.findIndex((word, index) => index > start && /^(?:@little-stack\/)?littledb(?:@|$)/.test(word.text));
    if (packageIndex < 0) continue;
    const pkg = segment[packageIndex].text;
    if (/^littledb(?:@|$)/.test(pkg)) throw new Error('Unscoped npx littledb package.');
    if (packageIndex !== start + 1) throw new Error('Use npx @little-stack/littledb@alpha directly.');
    if (pkg !== '@little-stack/littledb@alpha') throw new Error('Use the scoped @little-stack/littledb@alpha command.');
    const argv = segment.slice(start + 2).map((word) => word.text);
    const positional = [], flags = {}, used = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg.startsWith('-')) {
        const [name, inline] = arg.startsWith('--') ? arg.slice(2).split(/=(.*)/s) : [aliases.get(arg)];
        if (!name) throw new Error(`Unknown short flag ${arg}.`);
        used.push(name);
        flags[name] = inline ?? (booleans.has(name) || name === 'help' || standsAlone(positional[0], name) || (positional[0] === 'triggers' && triggerBooleans.has(name)) ? 'true' : argv[++i]);
        if (flags[name] === undefined || flags[name].startsWith('--')) throw new Error(`--${name} needs a value.`);
      } else positional.push(arg);
    }
    const [command = 'help', ...args] = positional;
    const pair = pairs.get(`${command} ${args[0]}`) ?? pairs.get(command);
    if (pair) {
      for (const name of used) if (!pair.has(name) && !globals.has(name) && !inUsage(command, name)) {
        throw new Error(`${command} ${args[0]} does not use --${name}. Source flags: ${[...pair].sort().join(', ')}.`);
      }
      checked++;
      continue;
    }
    const clause = commands.get(command);
    if (!clause) {
      if (!hasUsage(command)) throw new Error(`Unknown command ${command}.`);
      for (const name of used) if (!globals.has(name) && !inUsage(command, name)) {
        throw new Error(`No usage line of ${command} names --${name}.`);
      }
      checked++;
      continue;
    }
    const env = new Map([['flags', flags], ['args', args], ['legacy', false]]);
    const allowed = flagsIn(clause, env);
    for (const name of used) if (!allowed.has(name) && !globals.has(name) && !inUsage(command, name)) {
      throw new Error(`${command} does not use --${name}. Source flags: ${[...allowed].sort().join(', ')}.`);
    }
    if (command === 'secrets' && !choicesIn(clause, 'action').has(args[0])) throw new Error('Unknown secrets action.');
    if (command === 'secrets' && flags.branch && (args[0] === 'list' || flags['all-agents'])) throw new Error('Secrets --branch only applies to agent set/rm.');
    if (command === 'branch' && !choicesIn(clause, 'args[0]').has(args[0])) throw new Error('Unknown branch action.');
    if (['models', 'credits'].includes(command) && args[0] !== undefined && !choicesIn(functions.get(command), 'action').has(args[0])) {
      throw new Error(`Unknown ${command} action ${args[0]}.`);
    }
    if (command === 'users' && !choicesIn(clause, 'action').has(args[0]) && !choicesIn(clause, 'mode').has(args[1])) {
      throw new Error('Unknown users action or mode.');
    }
    if (command === 'schedules' && args.length > 1 && !choicesIn(clause, 'first').has(args[0])) {
      throw new Error('Unknown schedules action.');
    }
    if (command === 'deploy' && flags.all && (!flags.branch || flags.name)) throw new Error('Workspace deploy requires --branch and forbids --name.');
    checked++;
  }
  return checked;
}

export function checkMarkdown(text) {
  let fence, bash = [], commands = 0;
  for (const line of text.split('\n')) {
    const stripped = line.replace(/^\s*(?:>\s*)*/, '');
    const marker = stripped.replace(/^(?:[-+*]|\d+[.)])\s+/, '').match(/^(`{3,}|~{3,})(.*)$/);
    if (!fence && marker) { fence = { char: marker[1][0], size: marker[1].length, bash: /^bash(?:\s|$)/.test(marker[2].trim()) }; continue; }
    if (fence && marker && marker[1][0] === fence.char && marker[1].length >= fence.size && !marker[2].trim()) {
      if (fence.bash) commands += checkBash(bash.join('\n'));
      fence = undefined; bash = []; continue;
    }
    if (fence?.bash) bash.push(stripped);
  }
  if (fence) throw new Error('Unclosed Markdown fence.');
  return commands;
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : /\.mdx?$/.test(entry.name) ? [join(dir, entry.name)] : []))).flat();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let commands = 0;
  const failures = [];
  const files = await walk(join(app, 'content/docs/littledb'));
  for (const file of files) {
    try { commands += checkMarkdown(await readFile(file, 'utf8')); }
    catch (error) { failures.push(`${file}: ${error.message}`); }
  }
  console.log(JSON.stringify({ files: files.length, commands, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}
