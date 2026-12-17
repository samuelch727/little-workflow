import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { triggerGuestTypes } from "./guest-abi.js";

it("keeps the guest trigger declarations equal to the SDK contract", () => {
  const source = fileURLToPath(new URL("./", import.meta.url));
  const declaration = source + "virtual-trigger-guest.d.ts";
  const test = source + "virtual-trigger-equality.ts";
  const files = new Map([
    [declaration, triggerGuestTypes],
    [test, `
import type * as Guest from "./virtual-trigger-guest.js";
import type * as Contract from "./contract.js";
import type * as Public from "./definition.js";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
  ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2) ? true : false : false;
type Assert<T extends true> = T;
type Context = Assert<Equal<Guest.TriggerCheckContext<{ key: string }>, Contract.TriggerCheckContext<{ key: string }>>>;
type Result = Assert<Equal<Guest.TriggerCheckResult, Contract.TriggerCheckResult>>;
type Check = Assert<Equal<Guest.TriggerCheck<{ key: string }>, Contract.TriggerCheck<{ key: string }>>>;
type When = Assert<Equal<Guest.TriggerWhen, Contract.TriggerWhen>>;
type Script = Assert<Equal<Guest.TriggerScript, Contract.TriggerScript>>;
type Options = Assert<Equal<Guest.HarnessTriggerOptions, { [K in keyof Public.HarnessTriggerOptions]: Public.HarnessTriggerOptions[K] }>>;
type Every = Assert<Equal<typeof Guest.every, typeof Public.every>>;
type Cron = Assert<Equal<typeof Guest.cron, typeof Public.cron>>;
type At = Assert<Equal<typeof Guest.at, typeof Public.at>>;
type On = Assert<Equal<typeof Guest.on, typeof Public.on>>;
type ScriptFactory = Assert<Equal<typeof Guest.script, typeof Public.script>>;
type Definition = Assert<Equal<
  Omit<ReturnType<typeof Guest.defineTrigger>, "__triggerDefinition">,
  Pick<ReturnType<typeof Public.defineTrigger>, keyof Public.HarnessTriggerOptions>
>>;
    `],
  ]);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, types: ["node"],
    strict: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = path => files.has(path) || fileExists(path);
  host.readFile = path => files.get(path) ?? readFile(path);
  host.getSourceFile = (path, languageVersion, ...args) => files.has(path)
    ? ts.createSourceFile(path, files.get(path)!, languageVersion, true)
    : getSourceFile(path, languageVersion, ...args);
  const program = ts.createProgram([test], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(ts.formatDiagnosticsWithColorAndContext(diagnostics, host)).toBe("");
}, 15_000);
