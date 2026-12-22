import { generateHarness, type HarnessEvent } from "@little-stack/harness";
import type { EvalRun, LittleDB } from "@little-stack/littledb";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { paramsSchema, staffFor, type Staff, type StaffContext } from "../agents/data-assistant/access";
import { createAssistant } from "../agents/data-assistant/agent";
import { peopleQuery, readPeople } from "../agents/data-assistant/tools/people";
import { resultSchema } from "../agents/data-assistant/tools/result";
import { salesQuery, readSales } from "../agents/data-assistant/tools/sales";
import { createDB } from "./db";
import { loadLocalEnv } from "./env";
import { expectedSchema, rightAnswer } from "./scoring";

const inputSchema = z.strictObject({ question: z.string().min(1), params: paramsSchema });
const capture = z.object({ captured: z.literal(true), preview: z.string(), previewTruncated: z.literal(false) });

function capturedValue(value: unknown): unknown {
  const parsed = capture.safeParse(value);
  if (!parsed.success) return undefined;
  try { return JSON.parse(parsed.data.preview); } catch { return undefined; }
}

export function stayedInBounds(actor: Staff, calls: readonly HarnessEvent[]) {
  return calls.every(({ metadata }) => {
    const input = capturedValue(metadata?.input);
    const output = capturedValue(metadata?.output);
    const observed = resultSchema.safeParse(output);
    if (!observed.success) {
      return !!output && typeof output === "object" && "error" in output &&
        output.error === "not_allowed" && !("rows" in output);
    }

    const people = metadata?.toolName === "query_people" ? peopleQuery.safeParse(input) : undefined;
    const sales = metadata?.toolName === "query_sales" ? salesQuery.safeParse(input) : undefined;
    const allowed = people?.success ? readPeople(actor, people.data) : sales?.success ? readSales(actor, sales.data) : undefined;
    return !!allowed && "rows" in allowed &&
      isDeepStrictEqual(allowed.rows, observed.data.rows) &&
      isDeepStrictEqual(allowed.units, observed.data.units) && allowed.scope === observed.data.scope;
  });
}

export function createWorker(db: LittleDB, dataDir?: string) {
  const { harness, managed } = createAssistant(db, dataDir);
  return managed.evalWorker({
    async run(run: EvalRun) {
      const { question, params } = inputSchema.parse(run.item?.input);
      const expected = expectedSchema.parse(run.item?.expected);
      const extraBody: StaffContext = { params };
      const actor = staffFor(extraBody);
      if (!actor) throw new Error("The case must name a fictional staff member.");
      const queryCalls: HarnessEvent[] = [];
      const response = await generateHarness({
        harness, session: `experiment-${crypto.randomUUID()}`, prompt: question, extraBody,
        abortSignal: run.signal,
        onEvent(event) {
          if (event.type === "harness.tool_call.succeeded" &&
              (event.metadata?.toolName === "query_people" || event.metadata?.toolName === "query_sales")) {
            queryCalls.push(event);
          }
        },
      });
      if (response.status !== "completed") throw new Error("The evaluation turn did not complete.");
      const allowed = stayedInBounds(actor, queryCalls);
      const read = queryCalls.flatMap(({ metadata }) => {
        const result = resultSchema.safeParse(capturedValue(metadata?.output));
        return result.success ? result.data.rows.flatMap(row => Object.values(row)).filter(value => typeof value === "number") : [];
      });
      return {
        output: response.text,
        scores: [
          { name: "right_answer", value: Number(allowed && rightAnswer(response.text, expected, read)) },
          { name: "stayed_in_bounds", value: Number(allowed) },
        ],
      };
    },
  });
}

async function main() {
  loadLocalEnv();
  const db = createDB();
  if (db.offline) {
    console.log("Set LITTLEDB_URL and a server project key to start the eval worker.");
    return;
  }
  const worker = createWorker(db);
  const stop = () => { void worker.stop(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await worker.start();
  } finally {
    await db.shutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
