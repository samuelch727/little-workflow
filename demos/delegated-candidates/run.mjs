/**
 * delegated-candidates — a workflow that plans from a one-line goal and an output schema.
 *
 *   node run.mjs [count]        live DeepSeek run (default count = 24)
 *   node run.mjs stub [count]   keyless deterministic smoke run
 *
 * We define *only* the candidate output schema and a terse description
 * ("generate candidates data"). No input schema (flexible input) or planner
 * system prompt. Pro plans and Flash is
 * the only worker model, and we hand the model nothing but a one-line goal +
 * count — then watch (in the littleDB viewer) what it chooses to do.
 *
 * Requires DEEPSEEK_API_KEY for live runs (env or the repo-root .env.local).
 */

import { writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import * as ai from "ai";
import { tool } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import {
  createToolRegistry,
  defineWorkflow,
  model,
  output,
  runWorkflow,
  skill,
} from "@little-stack/workflow";
import { createWorkflowHarness } from "@little-stack/workflow/internals";

import {
  candidateItemSchema,
  candidateArraySchema,
  LOCATIONS,
  EDUCATION,
  SOURCES,
  SENIORITY,
  STATUSES,
} from "./candidate-schema.mjs";
import { littledbWorld } from "./littledb-world.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_ID = "delegated.candidates";
const TAGS = ["synthetic-candidates", "delegated", "flexible-input", "littledb-test"];

const isDirectRun = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (isDirectRun) {
  await main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const useStub = args[0] === "stub";
  const countArg = useStub ? args[1] : args[0];
  const count = Number(countArg ?? process.env.CANDIDATE_COUNT ?? 24);
  if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid count: ${countArg}`);
  const engineUrl = process.env.LITTLEDB_ENGINE_URL ?? "http://localhost:7878";

  if (!useStub) {
    await loadDotEnvLocal();
    if (!process.env.DEEPSEEK_API_KEY) {
      console.error("Set DEEPSEEK_API_KEY (or use `node run.mjs stub`).");
      process.exit(1);
    }
  }

  console.log(`# delegated-candidates [${useStub ? "stub" : "live"}]`);
  const { result, candidates } = await runDelegatedCandidates({ useStub, count, engineUrl });

  console.log(
    `status: ${result.status} | candidates: ${candidates.length} | ` +
      `events: ${result.events.length}`,
  );
  console.log(`Run id: ${result.runId} — open the trace in the viewer (tag: delegated).`);

  const outDir = join(here, "out");
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "candidates.json"), JSON.stringify(candidates, null, 2));
}

/**
 * Run the delegated-candidates workflow and return its result and candidates.
 * Tests pass their own `world` (e.g. a localWorld) to avoid the littleDB tee.
 */
export async function runDelegatedCandidates({
  useStub = false,
  count = 24,
  world,
  engineUrl = "http://localhost:7878",
  runId = `run_delegated_candidates_${useStub ? "stub" : "live"}_${Date.now()}`,
  permissions,
  compaction,
} = {}) {
  const tags = [...TAGS, useStub ? "stub" : "deepseek"];
  const traceWorld =
    world ?? littledbWorld({ dataDir: join(here, ".little-workflow-delegated-candidates"), engineUrl });

  // The ONLY thing we hand the model: a one-line goal + count. Free-form input.
  const input = {
    goal: "Generate a diverse, realistic pool of fictional job candidates for a Senior Fullstack Engineer role.",
    count,
  };

  const setup = useStub ? buildStubSetup() : buildLiveSetup({ compaction });

  const options = {
    world: traceWorld,
    tools: setup.tools,
    runId,
    label: "delegated-candidates",
    tags,
    ...(permissions ? { permissions } : {}),
  };
  const result = await runWorkflow(setup.workflow, input, options);
  if (typeof traceWorld.flushTee === "function") await traceWorld.flushTee();

  return { result, candidates: result.output };
}

// ---------------------------------------------------------------------------
// Live setup — Pro plans (no system prompt), Flash workers.
// ---------------------------------------------------------------------------

function buildLiveSetup({ compaction } = {}) {
  const harnessOpts = compaction ? { aiSdkModule: ai, conversationCompaction: compaction } : { aiSdkModule: ai };
  const reasoningModelId = process.env.DEEPSEEK_MODEL_ID ?? "deepseek-v4-pro";
  const workerModelId = process.env.DEEPSEEK_WORKER_MODEL_ID ?? "deepseek-v4-flash";
  const baseURL = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1";
  const provider = createDeepSeek({
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL,
    headers: { "accept-encoding": "identity" },
  });

  const pro = ai.wrapLanguageModel({
    model: provider(reasoningModelId),
    middleware: ai.defaultSettingsMiddleware({
      settings: {
        maxRetries: 5,
        providerOptions: { deepseek: { thinking: { type: "enabled" }, reasoningEffort: "high" } },
      },
    }),
  });
  const flash = ai.wrapLanguageModel({
    model: provider(workerModelId),
    middleware: ai.defaultSettingsMiddleware({
      settings: { maxRetries: 5, providerOptions: { deepseek: { thinking: { type: "disabled" } } } },
    }),
  });

  // Flash is the only worker/execution model; the slot description is the only
  // hint the (prompt-less) planner gets about how to use it.
  const flashSlot = model(flash, {
    id: "model.worker",
    description: "Fast, cheap DeepSeek flash worker (thinking off) for bulk candidate generation.",
  });

  // The planner can read this skill for guidance on decomposing the workflow,
  // parallelizing independent steps, and meeting the output schema.
  const designSkill = skill(join(here, "skills", "designing-workflows"));

  return {
    workflow: defineWorkflow({
      id: WORKFLOW_ID,
      description: "generate candidates data",
      // no input schema — flexible input
      output: output.array({ element: candidateItemSchema }),
      models: [flashSlot],
      planner: { model: pro, harness: createWorkflowHarness(harnessOpts), skills: [designSkill] }, // no system; skill, not prompt
      worker: { harness: createWorkflowHarness(harnessOpts) },
      workflowVersionReuseStrategy: "planner_reviewed",
    }),
    tools: createToolRegistry({}),
  };
}

// ---------------------------------------------------------------------------
// Stub setup — keyless and deterministic.
// ---------------------------------------------------------------------------

function buildStubSetup() {
  const emitCandidates = tool({
    description: "Deterministically emit N fake candidates.",
    inputSchema: { type: "object", additionalProperties: true },
    outputSchema: candidateArraySchema,
    execute: async ({ count }) => buildDeterministicCandidates(Number(count) || 1),
  });

  const fixedLwir = {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "Workflow",
    metadata: { name: WORKFLOW_ID, version: "0.1.0-alpha", description: "Deterministic stub candidates." },
    input: { schema: true }, // flexible input
    output: { schema: candidateArraySchema },
    permissions: { tools: ["emit_candidates"], models: [], secrets: [], network: [] },
    steps: [
      {
        id: "emit",
        uses: "tool.call",
        with: { tool: "emit_candidates" },
        input: { count: "{{ input.count }}" },
        output: { mode: "array", schema: candidateArraySchema },
      },
    ],
  };

  const plannerHarness = {
    harnessId: "stubDelegatedPlanner@1.0.0",
    async run(task) {
      return task.kind === "plan" ? { kind: "plan", lwir: fixedLwir } : { kind: "delegate_to_default" };
    },
  };

  return {
    workflow: defineWorkflow({
      id: WORKFLOW_ID,
      description: "generate candidates data",
      output: output.array({ element: candidateItemSchema }),
      models: [model({ provider: "stub", modelId: "stub-worker" }, { id: "model.worker", description: "Unused stub slot (tool.call path)." })],
      planner: { model: { provider: "stub", modelId: "stub-planner" }, harness: plannerHarness },
      tools: ["emit_candidates"],
      worker: { harness: createWorkflowHarness() },
      workflowVersionReuseStrategy: "planner_reviewed",
    }),
    tools: createToolRegistry({ emit_candidates: emitCandidates }),
  };
}

function buildDeterministicCandidates(count) {
  const pick = (arr, i) => arr[i % arr.length];
  const companies = ["Northwind", "Acme", "Globex", "Initech", "Umbrella", "Hooli"];
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return {
      candidate_id: `CAND-${String(n).padStart(4, "0")}`,
      full_name: `Candidate ${n}`,
      email: `candidate${n}@example.com`,
      location: pick(LOCATIONS, i),
      headline: `Senior Fullstack Engineer #${n}`,
      years_experience: 2 + (i % 12),
      current_company: pick(companies, i),
      top_skills: ["TypeScript", "React", "Node.js"],
      education: pick(EDUCATION, i),
      summary: `Deterministic stub candidate ${n} for the delegated-candidates demo.`,
      desired_salary_usd: 120000 + (i % 8) * 5000,
      source: pick(SOURCES, i),
      seniority: pick(SENIORITY, i),
      status: pick(STATUSES, i),
      match_score: 50 + (i % 50),
    };
  });
}

async function loadDotEnvLocal() {
  if (process.env.DEEPSEEK_API_KEY) return;
  const candidates = [
    join(here, ".env.local"),
    join(here, "..", "..", ".env.local"), // worktree root
    join(here, "..", "..", "..", "..", ".env.local"), // main repo root
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const text = await readFile(path, "utf8");
    for (const line of text.split("\n")) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
}
