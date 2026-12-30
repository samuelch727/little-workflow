import type { HarnessNetworkPolicy } from "@little-stack/harness";
import { Bash } from "just-bash";

// A program of its own, for the functions in `functions.ts`. It has no database, no keys and no files of the app, and
// inside it each function has a small computer of its own. It runs one at a time, and the app can end it when one hangs.

export type Order = { code: string; input: unknown; last: unknown; network: HarnessNetworkPolicy; seconds: number };
export type Report = { answer: unknown } | { error: string } | { read: number; source: string; query: unknown };
export type Found = { read: number; value?: unknown; error?: string };

/** Around the function: what it gets, and where its answer goes. */
const main = `import answer from "./function.ts";
const { input, last } = await tools.begin({});
const data = new Proxy({}, { get: (_, source) => (query = {}) => tools.read({ source, query }) });
await tools.end({ answer: await answer({ input, last, data }) });`;

const report = (message: Report) => void process.send!(message);
const reads = new Map<number, (found: Found) => void>();
let count = 0;

async function run({ code, input, last, network, seconds }: Order) {
  let done: { answer?: unknown } | undefined;
  const shell = new Bash({
    files: { "/function.ts": code, "/main.ts": main }, network, executionLimits: { maxJsTimeoutMs: seconds * 1000 },
    javascript: { invokeTool: async (tool, json) => {
      const given = json ? JSON.parse(json) : {};
      if (tool === "begin") return JSON.stringify({ input, last });
      if (tool === "end") {
        done = given;
        return "null";
      }
      const read = ++count;
      const found = await new Promise<Found>(resolve => { reads.set(read, resolve); report({ read, ...given }); });
      reads.delete(read);
      if (found.error) throw new Error(found.error);
      return JSON.stringify(found.value);
    } },
  });
  const { stderr } = await shell.exec("js-exec -m /main.ts");
  report(done ? { answer: done.answer } : { error: stderr.trim() || "It gave no answer." });
}

process.on("message", (message: Order | Found) => {
  if ("read" in message) reads.get(message.read)?.(message);
  else run(message).catch(error => report({ error: String(error) }));
});
process.on("disconnect", () => process.exit());
