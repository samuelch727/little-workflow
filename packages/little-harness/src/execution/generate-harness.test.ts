import { assertCompletedTurn } from "../test/completed-turn.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { MockLanguageModelV3 } from "ai/test";
import { InvalidToolInputError, NoSuchToolError, TypeValidationError, tool } from "ai";
import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../create-harness.js";
import { HarnessInputError } from "../errors.js";
import { findModelReplay } from "../events/durability.js";
import type {
  DurableHarnessEventInput,
  HarnessPriorEventQuery,
  PersistedDurableHarnessEvent,
} from "../events/occurrence.js";
import { canonicalHarnessEventRequestDigest } from "../events/occurrence.js";
import { inputType } from "../input-types/input-type.js";
import { localHost } from "../local-host/index.js";
import { skill } from "../skills/skill.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessEvent } from "../types.js";
import { generateHarness } from "./generate-harness.js";
import { resumeParked } from "./resume-parked.js";

const mcpResolverMock = vi.hoisted(() => ({
  resolveHarnessMcpGateway: vi.fn(),
}));

vi.mock("../mcp.js", () => ({
  resolveHarnessMcpGateway: mcpResolverMock.resolveHarnessMcpGateway,
}));

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

beforeEach(() => {
  mcpResolverMock.resolveHarnessMcpGateway.mockReset();
  mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValue({
    tools: {},
    skills: [],
    manifest: { servers: [] },
    close: async () => {},
  });
});

function textModel(text: string, warnings: Array<{ type: "other"; message: string }> = []) {
  return new MockLanguageModelV3({
    provider: "test",
    modelId: "test-model",
    doGenerate: {
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage,
      warnings,
    },
  });
}

it.each(["completed", "failed", "cancelled"] as const)("disposes a prepared host when the turn is %s", async (outcome) => {
  await withTempDir(async (dir) => {
    const local = localHost({ dataDir: dir });
    const abort = new AbortController();
    const lifecycle: string[] = [];
    const harness = createHarness({
      model: textModel("done"),
      host: {
        ...local,
        async prepareTurn(options) {
          const prepared = await local.prepareTurn(options);
          if (outcome === "cancelled") abort.abort(new Error("Synthetic cancellation"));
          return {
            ...prepared,
            async loadPersistentDirs(loadOptions) {
              if (outcome === "failed") throw new Error("Synthetic load failure");
              await prepared.loadPersistentDirs(loadOptions);
            },
            async commitPersistentDirs(commitOptions) {
              lifecycle.push("commit");
              return prepared.commitPersistentDirs(commitOptions);
            },
            dispose() { lifecycle.push("dispose"); },
          };
        },
      },
    });
    const result = generateHarness({ harness, prompt: "Start", abortSignal: abort.signal });
    if (outcome === "completed") {
      expect((await result).status).toBe("completed");
      expect(lifecycle).toEqual(["commit", "dispose"]);
    } else {
      await expect(result).rejects.toThrow("Synthetic");
      expect(lifecycle).toEqual(["dispose"]);
    }
  });
});

function replayDurability(seed: readonly PersistedDurableHarnessEvent[] = []) {
  const events = [...seed];
  return {
    events,
    sink: {
      append: async (event: DurableHarnessEventInput) => {
        const persisted: PersistedDurableHarnessEvent = {
          ...event,
          eventId: `evt_${events.length + 1}`,
          sequence: events.length + 1,
          recordedAt: "2026-06-07T00:00:00.000Z",
          canonicalRequestDigest: canonicalHarnessEventRequestDigest(event),
        };
        events.push(persisted);
        return persisted;
      },
      priorEvents: async (query: HarnessPriorEventQuery = {}) =>
        events.filter((event) =>
          (query.runId === undefined || event.runId === query.runId) &&
          (query.type === undefined || event.type === query.type) &&
          (query.occurrenceId === undefined || event.occurrenceId === query.occurrenceId)
        ),
    },
  };
}

function providerToolNames(tools: unknown): string[] {
  if (Array.isArray(tools)) {
    return tools.flatMap((entry) =>
      entry && typeof entry === "object" && "name" in entry
        ? [String((entry as { name: unknown }).name)]
        : [],
    );
  }
  return Object.keys((tools ?? {}) as Record<string, unknown>);
}

describe("generateHarness", () => {
  it("supplies deterministic model position to a checkpoint tool called by the model", async () => {
    await withTempDir(async (dir) => {
      const checkpointRequests: Array<Record<string, unknown>> = [];
      let step = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "checkpoint-model-position",
        doGenerate: async () => {
          step += 1;
          if (step === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "noop_call_1",
                  toolName: "noop",
                  input: JSON.stringify({}),
                },
                {
                  type: "tool-call",
                  toolCallId: "checkpoint_call_1",
                  toolName: "checkpoint",
                  input: JSON.stringify({
                    label: "tests green",
                    kind: "goal_reached",
                    evidenceArtifactIds: [],
                  }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }
          return {
            content: [{ type: "text", text: "checkpoint recorded" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        tools: {
          noop: tool({
            description: "No-op before the checkpoint.",
            inputSchema: z.object({}),
            execute: async () => ({}),
          }),
        },
        checkpoints: {
          writer: {
            checkpoint: async (request) => {
              checkpointRequests.push(request as unknown as Record<string, unknown>);
              return {
                protocolVersion: "little-harness.checkpoints.v1",
                sessionId: request.sessionId,
                callIdentity: request.callIdentity,
                milestoneId: "milestone-1",
                kind: request.kind,
                tier: "filesystem",
                disposition: "created",
              };
            },
          },
        },
      });

      const result = await generateHarness({
        harness,
        type: "job",
        input: {},
        session: "checkpoint-session",
      });

      expect(result).toMatchObject({ status: "completed", text: "checkpoint recorded" });
      expect(checkpointRequests).toHaveLength(1);
      expect(checkpointRequests[0]).toMatchObject({
        protocolVersion: "little-harness.checkpoints.v1",
        sessionId: "checkpoint-session",
        modelStepId: "step_1",
        sequenceIndex: 1,
        label: "tests green",
        kind: "goal_reached",
        evidenceArtifactIds: [],
      });
      expect(checkpointRequests[0]).not.toHaveProperty("verdict");
    });
  });

  it("rejects with HarnessInputError when no harness or call model is configured", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        system: "Missing model.",
      });

      const run = generateHarness({ harness, type: "job", input: {} });

      await expect(run).rejects.toThrow(HarnessInputError);
      await expect(run).rejects.toThrow(/model/i);
    });
  });

  it("runs a harness without a model of its own on the model the call passes", async () => {
    await withTempDir(async (dir) => {
      // A LittleDB managed agent names no model; its runtime passes the version's on each call.
      const harness = createHarness({ host: localHost({ dataDir: dir }), system: "Be brief." });
      expect(harness.config.model).toBeUndefined();

      const result = await generateHarness({ harness, type: "job", input: {}, model: textModel("from the call") });

      expect(result).toMatchObject({ status: "completed", text: "from the call" });
    });
  });

  it("honors workflowBudgets.maxModelSteps for the per-turn step cap", async () => {
    await withTempDir(async (dir) => {
      let step = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "max-model-steps",
        // Always emit a fresh tool call so the turn only stops via the configured step cap.
        doGenerate: async () => {
          step += 1;
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: `call_${step}`,
                toolName: "noop",
                input: JSON.stringify({}),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        workflowBudgets: { maxModelSteps: 5 },
        tools: {
          noop: tool({
            description: "No-op tool.",
            inputSchema: z.object({}),
            execute: async () => ({}),
          }),
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "loop" }] }] as any,
        session: "max-model-steps",
      });

      // Configured cap is 5; the hardcoded literal would let it run to 20.
      expect(model.doGenerateCalls).toHaveLength(5);
    });
  });

  it("supports per-call model, system, and temperature overrides", async () => {
    await withTempDir(async (dir) => {
      const defaultModel = textModel("default response");
      let seenPrompt = "";
      let seenTemperature: number | undefined;
      const requestModel = new MockLanguageModelV3({
        provider: "test",
        modelId: "request-model",
        doGenerate: async (options) => {
          seenPrompt = JSON.stringify(options.prompt);
          seenTemperature = options.temperature;
          return {
            content: [{ type: "text", text: "request response" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: defaultModel,
        system: "Default system.",
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
        model: requestModel,
        system: "Request system.",
        temperature: 0.2,
      });

      expect(result.status).toBe("completed");
      assertCompletedTurn(result);
      expect(result.text).toBe("request response");
      expect(defaultModel.doGenerateCalls).toHaveLength(0);
      expect(requestModel.doGenerateCalls).toHaveLength(1);
      expect(seenPrompt).toContain("Request system.");
      expect(seenPrompt).not.toContain("Default system.");
      expect(seenTemperature).toBe(0.2);
    });
  });

  it("continues and warns when a remote skill source is unavailable", async () => {
    await withTempDir(async (dir) => {
      let seenPrompt = "";
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "remote-skill-soft-fail",
        doGenerate: async (options) => {
          seenPrompt = JSON.stringify(options.prompt);
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const remote = `${pathToFileURL(path.join(dir, "missing-repo")).href}#${"a".repeat(40)}`;
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        skills: [skill(remote, { skills: ["missing"] })],
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("done");
      expect(seenPrompt).not.toContain("missing");
      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: "policy_warning",
          metadata: expect.objectContaining({
            reason: "remote_skill_unavailable",
            source: remote,
          }),
        }),
      ]);
    });
  });

  it("can disable the built-in bash tool through runtime options", async () => {
    await withTempDir(async (dir) => {
      let seenToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bash-disabled",
        doGenerate: async (options) => {
          seenToolNames = providerToolNames(options.tools);
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        runtime: { bash: false },
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ ok: true }),
          }),
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
      });

      expect(seenToolNames).toContain("lookup");
      expect(seenToolNames).not.toContain("bash");
    });
  });

  it("hides abstract tools from a generate run and warns once per hidden tool", async () => {
    await withTempDir(async (dir) => {
      let seenToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "generate-hides-abstract",
        doGenerate: async (options) => {
          seenToolNames = providerToolNames(options.tools);
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        runtime: { bash: false },
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ ok: true }),
          }),
          // Abstract tool: declared without execute, so it only becomes live on a connector that
          // implements it. It must never be offered to the model on a plain generateHarness run.
          sendChannelUpdate: {
            description: "Post a channel update (implemented only on a connector).",
            inputSchema: z.object({ text: z.string() }),
          },
        } as any,
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
      });

      expect(seenToolNames).toContain("lookup");
      expect(seenToolNames).not.toContain("sendChannelUpdate");
      const abstractWarnings = result.warnings.filter(
        (warning) => warning.metadata?.reason === "abstract-tool-hidden",
      );
      expect(abstractWarnings).toHaveLength(1);
      expect(abstractWarnings[0]).toMatchObject({
        code: "policy_warning",
        metadata: { reason: "abstract-tool-hidden", tool: "sendChannelUpdate" },
      });
    });
  });

  it("exposes durable task control tools to model turns", async () => {
    await withTempDir(async (dir) => {
      let seenToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "task-control-tools",
        doGenerate: async (options) => {
          seenToolNames = providerToolNames(options.tools);
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        system: "Use tasks.",
        taskTools: true,
      });

      const result = await generateHarness({ harness, type: "job", input: {} });

      expect(result.status).toBe("completed");
      expect(seenToolNames).toEqual(expect.arrayContaining([
        "list_tasks",
        "get_task",
        "task_result",
        "await_tasks",
        "set_task_wakeup",
      ]));
      expect(seenToolNames).toEqual(expect.arrayContaining(["check_task", "cancel_task"]));
    });
  });

  it("parks the turn when await_tasks waits on a non-terminal durable task", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      await host.durable!.tasks.reserveTask({
        sessionId: "await-loop",
        kind: "workflow",
        purpose: "background review",
      });
      let calls = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "await-task-parks",
        doGenerate: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "tool_await",
                  toolName: "await_tasks",
                  input: JSON.stringify({ taskIds: ["task_1"], mode: "all" }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }
          return {
            content: [{ type: "text", text: "should not run" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({ host, model, taskTools: true, system: "Wait for tasks." });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "wait" }] }] as any,
        session: "await-loop",
      }) as any;

      expect(result).toMatchObject({
        status: "parked",
        continuationId: expect.stringMatching(/^cont_[0-9a-v]+$/u),
        pending: { taskIds: ["task_1"], mode: "all" },
      });
      expect(calls).toBe(1);
      await expect(host.durable!.continuations.get(result.continuationId)).resolves.toMatchObject({
        parkedToolCallIds: ["tool_await"],
      });
    });
  });

  it("lets the model await a running bash command and resume with its ordinary output", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir, sandbox: "in-process" });
      let calls = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async (request) => {
          calls += 1;
          const response = { usage, warnings: [] };
          if (calls === 1) {
            return {
              ...response,
              content: [{ type: "tool-call", toolCallId: "run", toolName: "bash", input: '{"command":"sleep 0.5; printf complete"}' }],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
            };
          }
          if (calls === 2) {
            expect(JSON.stringify(request.prompt)).toContain('"status":"running"');
            return {
              ...response,
              content: [{ type: "tool-call", toolCallId: "wait", toolName: "await_tasks", input: '{"taskIds":["task_1"],"mode":"all"}' }],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
            };
          }
          expect(JSON.stringify(request.prompt)).toContain('"stdout":"complete"');
          return {
            ...response, content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" },
          };
        },
      });
      const harness = createHarness({ host, model, runtime: { codeRuns: { capMs: 5_000, checkInMs: 20 } } });
      await expect(generateHarness({ harness, session: "bash-task", prompt: "Run the sample." }))
        .resolves.toMatchObject({ status: "parked", pending: { taskIds: ["task_1"] } });
      await expect(resumeParked({ harness, sessionId: "bash-task" }))
        .resolves.toMatchObject({ failed: [], resumed: [{ result: { status: "completed", text: "done" } }] });
    });
  });

  it("can disable the built-in bash tool for one call", async () => {
    await withTempDir(async (dir) => {
      const seenToolNames: string[][] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bash-call-override",
        doGenerate: async (options) => {
          seenToolNames.push(providerToolNames(options.tools));
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({ host: localHost({ dataDir: dir }), model });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any;

      await generateHarness({ harness, messages, session: "with-bash" });
      await generateHarness({
        harness,
        messages,
        session: "without-bash",
        runtime: { bash: false },
      });

      expect(seenToolNames[0]).toContain("bash");
      expect(seenToolNames[1]).not.toContain("bash");
    });
  });

  it("runs a custom input type to completion", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        inputTypes: {
          "support.ticket_triage": inputType({
            description: "Triage one support ticket.",
            inputSchema: z.object({ id: z.string() }),
            toMessages: ({ input }) => [{ role: "user", content: `Ticket ${input.id}` }],
          }),
        },
      });

      const result = await generateHarness({
        harness,
        type: "support.ticket_triage",
        input: { id: "t1" },
        session: "ticket:t1",
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("done");
      expect(result.output).toBe("done");
      expect(result.session.id).toBe("ticket:t1");
      expect(result.persistence.status).toBe("not-configured");
      expect(await result.session.status()).toMatchObject({ state: "idle" });
    });
  });

  it("returns undefined input type warnings", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness({ host: localHost({ dataDir: dir }), model: textModel("done") });

      const result = await generateHarness({
        harness,
        type: "unknown.kind",
        input: { ok: true },
      });

      expect(result.warnings[0]?.code).toBe("undefined_input_type");
      assertCompletedTurn(result);
      expect(result.text).toBe("done");
    });
  });

  it("commits after-turn Persistent Dir changes after the model call", async () => {
    await withTempDir(async (dir) => {
      const stored: unknown[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        persistentDirs: [
          {
            harnessDir: "/persistent/memory",
            load: () => ({ "before.txt": "before" }),
            store: ({ changes, snapshot }) => {
              stored.push({ changes, snapshot });
            },
          },
        ],
        inputTypes: {
          job: inputType({
            description: "Write memory.",
            toMessages: async ({ files }) => {
              await files.writeText("/persistent/memory/after.txt", "after");
              return [{ role: "user", content: "Write memory" }];
            },
          }),
        },
      });

      const result = await generateHarness({ harness, type: "job", input: {}, session: "job" });

      assertCompletedTurn(result);
      expect(result.persistence.status).toBe("succeeded");
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        changes: { created: { "after.txt": expect.any(Uint8Array) }, updated: {}, deleted: [] },
        snapshot: {
          "before.txt": expect.any(Uint8Array),
          "after.txt": expect.any(Uint8Array),
        },
      });
    });
  });

  it("maps provider warnings into harness warnings", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done", [{ type: "other", message: "provider warning" }]),
      });

      const result = await generateHarness({ harness, type: "job", input: {} });

      expect(result.warnings).toEqual([
        expect.objectContaining({ code: "undefined_input_type" }),
        expect.objectContaining({
          code: "provider_warning",
          message: "provider warning",
        }),
      ]);
    });
  });

  it("mounts configured skills under /.agents before Input Types run", async () => {
    await withTempDir(async (dir) => {
      const skillRoot = path.join(dir, "skills", "renewal");
      await mkdir(skillRoot, { recursive: true });
      await writeFile(
        path.join(skillRoot, "SKILL.md"),
        "---\nname: renewal\ndescription: Renewal analysis.\n---\n\nUse account evidence.",
        "utf8",
      );

      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "harness") }),
        model: textModel("done"),
        skills: [skillRoot],
        inputTypes: {
          job: inputType({
            description: "Read mounted skill.",
            toMessages: async ({ files }) => {
              const mounted = await files.read("/.agents/skills/renewal/SKILL.md");
              return [{ role: "user", content: mounted.text() }];
            },
          }),
        },
      });

      await expect(
        generateHarness({ harness, type: "job", input: {}, session: "skill" }),
      ).resolves.toMatchObject({
        text: "done",
      });
    });
  });

  it("stages remote-style .agents skills where advertised paths are readable", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "harness") }),
        model: textModel("done"),
        skills: [
          skill({
            name: "remote-review",
            description: "Remote review.",
            harnessDir: ".agents/skills/remote-review",
            files: { "SKILL.md": "Remote review body." },
          }),
        ],
        inputTypes: {
          job: inputType({
            description: "Read remote-style skill.",
            toMessages: async ({ files }) => {
              const mounted = await files.read("/.agents/skills/remote-review/SKILL.md");
              return [{ role: "user", content: mounted.text() }];
            },
          }),
        },
      });

      await expect(
        generateHarness({ harness, type: "job", input: {}, session: "agent-skill" }),
      ).resolves.toMatchObject({
        text: "done",
      });
    });
  });

  it("resolves MCP skills and tools for generate turns and closes the gateway after a normal return", async () => {
    await withTempDir(async (dir) => {
      const configuredSkillRoot = path.join(dir, "skills", "configured-review");
      await mkdir(configuredSkillRoot, { recursive: true });
      await writeFile(
        path.join(configuredSkillRoot, "SKILL.md"),
        "---\nname: configured-review\ndescription: Configured review.\n---\n\nConfigured body.",
        "utf8",
      );
      const close = vi.fn(async () => {});
      const mcpConfig = {
        servers: [
          {
            id: "figma",
            description: "Figma MCP server.",
            transport: { type: "http" as const, url: "https://mcp.example.test/figma" },
          },
        ],
      };
      let seenToolNames: string[] = [];
      let seenPrompt = "";
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {
          mcp_call_tool: tool({
            description: "Call an MCP server tool.",
            inputSchema: z.object({}),
            execute: async () => ({ ok: true }),
          }),
          mcp_list_tools: tool({
            description: "List MCP server tools.",
            inputSchema: z.object({}),
            execute: async () => ({ servers: [] }),
          }),
        },
        skills: [
          skill({
            name: "figma-mcp",
            description: "Figma MCP guide.",
            harnessDir: ".agents/skills/figma-mcp",
            files: { "SKILL.md": "MCP guide body." },
          }),
        ],
        manifest: { servers: [] },
        close,
      });
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "mcp-generate",
        doGenerate: async (options) => {
          seenToolNames = providerToolNames(options.tools);
          seenPrompt = JSON.stringify(options.prompt);
          return {
            content: [{ type: "text", text: "mcp done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "harness") }),
        model,
        mcp: mcpConfig,
        skills: [configuredSkillRoot],
        inputTypes: {
          job: inputType({
            description: "Read configured and MCP skills.",
            toMessages: async ({ files }) => {
              const configured = await files.read("/.agents/skills/configured-review/SKILL.md");
              const mcpGuide = await files.read("/.agents/skills/figma-mcp/SKILL.md");
              return [{ role: "user", content: `${configured.text()}\n${mcpGuide.text()}` }];
            },
          }),
        },
      });

      const result = await generateHarness({ harness, type: "job", input: {}, session: "mcp-generate" });

      assertCompletedTurn(result);
      expect(result.text).toBe("mcp done");
      expect(mcpResolverMock.resolveHarnessMcpGateway).toHaveBeenCalledTimes(1);
      // A harness without `auth` passes no turn, only the hooks for a server left out and for short hand-wired credentials (D17).
      expect(mcpResolverMock.resolveHarnessMcpGateway).toHaveBeenCalledWith(mcpConfig, {
        onUnavailable: expect.any(Function),
        onCredentialNotSearched: expect.any(Function),
      });
      expect(seenToolNames).toEqual(expect.arrayContaining(["mcp_call_tool", "mcp_list_tools"]));
      expect(seenPrompt).toContain("Configured body.");
      expect(seenPrompt).toContain("MCP guide body.");
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("surfaces a successful-path MCP close failure as a bounded terminal stage", async () => {
    await withTempDir(async (dir) => {
      const close = vi.fn(async () => {
        throw new Error("mcp close failed");
      });
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {},
        skills: [],
        manifest: { servers: [] },
        close,
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("mcp close stage"),
        mcp: { servers: [] },
      });

      await expect(generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Close." }] }] as any,
        session: "mcp-close-stage",
      })).rejects.toMatchObject({
        code: "harness_terminal_mcp_close_failed",
        stage: "mcp_close",
      });
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("gives a script the whole of a large MCP gateway result through the generate runtime bridge", async () => {
    await withTempDir(async (dir) => {
      const close = vi.fn(async () => {});
      const longResult = `MCP_SENTINEL_2481\n${"alpha\n".repeat(80)}`;
      let call = 0;
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {
          mcp_call_tool: tool({
            description: "Call an MCP server tool.",
            inputSchema: z.object({ server: z.string(), tool: z.string(), args: z.unknown().optional() }),
            execute: async () => longResult,
          }),
        },
        skills: [],
        manifest: { servers: [] },
        close,
      });
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "mcp-runtime-spooling",
        doGenerate: async () => {
          call += 1;
          return call === 1
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_bash",
                    toolName: "bash",
                    input: JSON.stringify({
                      command:
                        "js-exec -c 'const result = await tools.mcp_call_tool({server:\"figma\",tool:\"search\",args:{query:\"alpha\"}}); console.log(result)' > /artifacts/mcp-runtime-result.txt",
                    }),
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: "text", text: "final after mcp runtime spooling" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        mcp: { servers: [] },
        toolResultSpooling: { maxInlineBytes: 64, previewBytes: 24 },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use MCP through bash." }] }] as any,
        session: "mcp-runtime-spooling",
        activeTools: ["bash"],
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("final after mcp runtime spooling");
      expect((await result.session.files.read("/artifacts/mcp-runtime-result.txt")).text()).toBe(`${longResult}\n`);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("closes the resolved MCP gateway when generate model execution fails", async () => {
    await withTempDir(async (dir) => {
      const close = vi.fn(async () => {});
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {},
        skills: [],
        manifest: { servers: [] },
        close,
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "mcp-generate-fails",
          doGenerate: async () => {
            throw new Error("provider down");
          },
        }),
        mcp: { servers: [] },
      });

      await expect(
        generateHarness({
          harness,
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Fail." }] }] as any,
          session: "mcp-generate-fails",
        }),
      ).rejects.toThrow("provider down");
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects MCP gateway tool names that collide with configured generate tools before model calls", async () => {
    await withTempDir(async (dir) => {
      const close = vi.fn(async () => {});
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {
          mcp_call_tool: tool({
            description: "Call an MCP server tool.",
            inputSchema: z.object({}),
            execute: async () => ({ ok: true }),
          }),
        },
        skills: [],
        manifest: { servers: [] },
        close,
      });
      const model = textModel("should not run");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        mcp: { servers: [] },
        tools: {
          mcp_call_tool: tool({
            description: "User-defined colliding tool.",
            inputSchema: z.object({}),
            execute: async () => ({ ok: true }),
          }),
        },
      });

      await expect(
        generateHarness({
          harness,
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
          session: "mcp-generate-collision",
        }),
      ).rejects.toThrow(HarnessInputError);
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("continues the default agent loop after tool calls and passes artifact helpers to tools", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "tool-loop",
        doGenerate: async () => {
          call += 1;
          if (call === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_1",
                  toolName: "writeArtifact",
                  input: JSON.stringify({ text: "hello" }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }

          return {
            content: [{ type: "text", text: "final after tool" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        tools: {
          writeArtifact: tool({
            description: "Write an artifact and read it back.",
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }, ctx: any) => {
              const ref = await ctx.files.writeText("/artifacts/tool/out.txt", text);
              const readBack = await ctx.artifacts.read(ref.path);
              return { path: ref.path, text: readBack.text() };
            },
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Run tool." }] }] as any,
        session: "tool-loop",
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("final after tool");
      expect(model.doGenerateCalls).toHaveLength(2);
      expect((await result.session.files.read("/artifacts/tool/out.txt")).text()).toBe("hello");
    });
  });

  it.each(["lookup_patient", "lookup_order"])("records an invalid %s call and completes a generated turn", async (toolName) => {
    await withTempDir(async (dir) => {
      const input = { query: 123 };
      const schema = z.object({ query: z.string() });
      const validation = schema.safeParse(input);
      if (validation.success) throw new Error("Fixture input must fail validation");
      const expectedError = toolName === "lookup_patient"
        ? new NoSuchToolError({ toolName, availableTools: ["lookup_order", "read_tool_result"] })
        : new InvalidToolInputError({
            toolName,
            toolInput: JSON.stringify(input),
            cause: new TypeValidationError({ value: input, cause: validation.error }),
          });
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "invalid-tool",
        doGenerate: [{
          content: [{ type: "tool-call", toolCallId: "invalid_1", toolName, input: JSON.stringify(input) }],
          finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage,
          warnings: [],
        }, {
          content: [{ type: "text", text: "Finished after the tool error." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        }],
      });
      const execute = vi.fn(async () => "unexpected execution");
      const events: HarnessEvent[] = [];
      const durability = replayDurability();
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        runtime: { bash: false },
        tools: { lookup_order: tool({ inputSchema: schema, execute }) },
        sessionLog: durability.sink,
        onEvent: (event) => { events.push(event); },
      });

      const result = await generateHarness({ harness, session: "invalid-call", prompt: "Look up a record." });

      assertCompletedTurn(result);
      expect(result.text).toBe("Finished after the tool error.");
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(execute).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type.startsWith("harness.tool_call."))).toEqual([]);
      expect(events.find((event) => event.type === "harness.model.responded")).toMatchObject({
        metadata: { stepNumber: 1, toolCalls: [{
          toolCallId: "invalid_1", toolName, invalid: true,
          input: { captured: true, preview: JSON.stringify(input, null, 2) },
          error: { name: expectedError.name, message: expectedError.message },
        }] },
      });
    });
  });

  it("records the model step, duration, and failure of model-driven tool calls", async () => {
    // AI SDK 7 tool-execution events carry no step number or success flag; the harness
    // restores both, and durable tool replay keys calls by `turn`.
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      let call = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "tool-events",
        doGenerate: async () => {
          call += 1;
          if (call <= 2) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: `call_${call}`,
                  toolName: call === 1 ? "ok" : "boom",
                  input: JSON.stringify({ query: "q" }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }
          return {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          ok: tool({
            description: "Succeeds.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 1 }),
          }),
          boom: tool({
            description: "Fails.",
            inputSchema: z.object({ query: z.string() }),
            execute: async (): Promise<{ value: number }> => {
              throw new Error("tool exploded");
            },
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Run tools." }] }] as any,
        session: "tool-events",
        runId: "run_tool_events",
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("done");
      const succeeded = durability.events.find((event) => event.type === "harness.tool_call.succeeded");
      const failed = durability.events.find((event) => event.type === "harness.tool_call.failed");
      expect(succeeded?.payload).toEqual(expect.objectContaining({
        callId: "call_1",
        toolName: "ok",
        turn: 1,
        durationMs: expect.any(Number),
        result: { value: 1 },
      }));
      expect(failed?.payload).toEqual(expect.objectContaining({
        callId: "call_2",
        toolName: "boom",
        turn: 2,
        durationMs: expect.any(Number),
        error: expect.objectContaining({ message: "tool exploded" }),
      }));
    });
  });

  it("exposes configured tools to the runtime bridge when only bash is active for the provider", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const conversations: unknown[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-active-bash",
        doGenerate: async () => {
          call += 1;
          return call === 1
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_bash",
                    toolName: "bash",
                    input: JSON.stringify({
                      command: "js-exec -c 'console.log((await tools.add({a:19,b:23})).sum)'",
                    }),
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: "text", text: "final after runtime bridge" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }, { messages }) => {
              conversations.push(messages.map(({ role }) => role), JSON.stringify(messages));
              return { sum: a + b };
            },
          }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any,
        session: "runtime-bridge-active-bash",
        activeTools: ["bash"],
      });

      assertCompletedTurn(result);
      // A tool that a script calls sees the conversation, as it does when the model calls it.
      expect(conversations).toEqual([["user"], expect.stringContaining("Use bash.")]);
      expect(result.text).toBe("final after runtime bridge");
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "harness.tool_call.started",
            metadata: expect.objectContaining({ caller: "runtime", toolName: "add" }),
          }),
          expect.objectContaining({
            type: "harness.tool_call.succeeded",
            metadata: expect.objectContaining({
              caller: "runtime",
              toolName: "add",
              output: expect.objectContaining({ preview: expect.stringContaining("\"sum\": 42") }),
            }),
          }),
        ]),
      );
    });
  });

  it("does not advertise runtime bridge calls when activeTools excludes bash", async () => {
    await withTempDir(async (dir) => {
      let seenPrompt = "";
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-inactive-bash-hints",
        doGenerate: async (options) => {
          seenPrompt = JSON.stringify(options.prompt);
          return {
            content: [{ type: "text", text: "no bridge hint" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }) => ({ sum: a + b }),
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "No bash." }] }] as any,
        session: "runtime-bridge-inactive-bash-hints",
        activeTools: ["add"],
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("no bridge hint");
      expect(seenPrompt).not.toContain("js-exec");
      expect(seenPrompt).not.toContain("tools.add");
    });
  });

  it("does not advertise runtime bridge calls when prepareStep activeTools excludes bash", async () => {
    await withTempDir(async (dir) => {
      let seenPrompt = "";
      let seenToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-prepare-step-inactive-bash-hints",
        doGenerate: async (options) => {
          seenPrompt = JSON.stringify(options.prompt);
          seenToolNames = providerToolNames(options.tools);
          return {
            content: [{ type: "text", text: "prepare step no bridge hint" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }) => ({ sum: a + b }),
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "No bash." }] }] as any,
        session: "runtime-bridge-prepare-step-inactive-bash-hints",
        prepareStep: () => ({ activeTools: ["add"] }) as any,
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("prepare step no bridge hint");
      expect(seenToolNames).toEqual(["add", "read_tool_result"]);
      expect(seenPrompt).not.toContain("js-exec");
      expect(seenPrompt).not.toContain("tools.add");
    });
  });

  it("keeps activeTools hint gating when prepareStep returns undefined overrides", async () => {
    await withTempDir(async (dir) => {
      let seenPrompt = "";
      let seenToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-prepare-step-undefined-hints",
        doGenerate: async (options) => {
          seenPrompt = JSON.stringify(options.prompt);
          seenToolNames = providerToolNames(options.tools);
          return {
            content: [{ type: "text", text: "undefined prepare step no bridge hint" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        system: "Keep this base system.",
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }) => ({ sum: a + b }),
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "No bash." }] }] as any,
        session: "runtime-bridge-prepare-step-undefined-hints",
        activeTools: ["add"],
        prepareStep: () => ({ activeTools: undefined, system: undefined }) as any,
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("undefined prepare step no bridge hint");
      expect(seenToolNames).toEqual(["add", "read_tool_result"]);
      expect(seenPrompt).toContain("Keep this base system.");
      expect(seenPrompt).not.toContain("js-exec");
      expect(seenPrompt).not.toContain("tools.add");
    });
  });

  it("shares tool result spooling with runtime bridge tool calls", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const longResult = `LONG_RUNTIME_SENTINEL_1937\n${"x".repeat(256)}`;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-spooling",
        doGenerate: async () => {
          call += 1;
          return call === 1
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_bash",
                    toolName: "bash",
                    input: JSON.stringify({
                      command:
                        "js-exec -c 'console.log((await tools.longLookup({query:\"alpha\"})).length)' > /artifacts/runtime-bridge-length.txt",
                    }),
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: "text", text: "final after runtime spooling" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        toolResultSpooling: { maxInlineBytes: 64, previewBytes: 24 },
        onEvent: (event) => {
          events.push(event);
        },
        tools: {
          longLookup: tool({
            description: "Return a large lookup result.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => longResult,
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any,
        session: "runtime-bridge-spooling",
        activeTools: ["bash"],
      });

      // The script reads the whole result; the trace keeps the stand-in and its file.
      expect((await result.session.files.read("/artifacts/runtime-bridge-length.txt")).text().trim()).toBe(String(longResult.length));
      const spooledPath = events.find((event) =>
        event.type === "harness.file.created" && String(event.metadata?.path).startsWith("/session/.tool-results/")
      )?.metadata.path as string;
      assertCompletedTurn(result);
      expect(result.text).toBe("final after runtime spooling");
      expect(spooledPath).toMatch(/^\/session\/\.tool-results\/longLookup\/.+\.txt$/u);
      expect((await result.session.files.read(spooledPath)).text()).toBe(longResult);
      expect(
        events.filter((event) =>
          event.type === "harness.file.created" &&
          event.metadata?.path === spooledPath
        ),
      ).toHaveLength(1);
      expect(
        events.filter((event) =>
          event.type === "harness.artifact.created" &&
          event.metadata?.artifact?.path === spooledPath
        ),
      ).toHaveLength(0);
    });
  });

  it("lets an allowed person change a company memory with bash, and keeps it read-only for others", async () => {
    await withTempDir(async (dir) => {
      type Body = { userId: string; role: "officer" | "underwriter" };
      const prompts: Record<string, string> = {};
      const toolResults: Record<string, string> = {};
      const writeRule = (months: number) =>
        `mkdir -p /persistent/company/rules && printf '%s\\n' '---' 'description: Refer when self-employed under ${months} months.' '---' > /persistent/company/rules/self-employed.md`;
      const commands: Record<string, string> = {
        TEACH: writeRule(24),
        CHANGE: writeRule(12),
        DROP: "rm /persistent/company/rules/self-employed.md",
        PREFER: "printf 'Bob wants bullet points.\\n' > /persistent/me/style.md",
      };
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "file-company-memory",
        doGenerate: async (options) => {
          const prompt = JSON.stringify(options.prompt);
          const ask = /"text":"(TEACH|CHANGE|DROP|PREFER)"/.exec(prompt)?.[1] ?? "?";
          if (prompt.includes("tool-result")) {
            toolResults[ask] = prompt;
            return { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
          }
          prompts[ask] = prompt;
          return {
            content: [
              { type: "tool-call", toolCallId: `call_${ask}`, toolName: "bash", input: JSON.stringify({ command: commands[ask] }) },
            ],
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness<any, Body>({
        host: localHost({ dataDir: dir }),
        model,
        memory: [
          {
            sourceDir: "memory/company",
            harnessDir: "/persistent/company",
            description: "The bank's lending rules. Underwriters set them.",
            canWrite: ({ extraBody }) => extraBody?.role === "underwriter",
          },
          {
            sourceDir: ({ extraBody }) => `memory/users/${extraBody?.userId}`,
            harnessDir: "/persistent/me",
          },
        ],
      });
      const turn = (text: string, session: string, extraBody: Body) =>
        generateHarness({
          harness,
          messages: [{ id: session, role: "user", parts: [{ type: "text", text }] }] as any,
          session,
          extraBody,
        });
      const dana = { userId: "dana", role: "underwriter" } as const;
      const bob = { userId: "bob", role: "officer" } as const;
      const ruleFile = path.join(dir, "memory/company/rules/self-employed.md");

      const taught = await turn("TEACH", "dana-1", dana);
      assertCompletedTurn(taught);
      expect(prompts.TEACH).toContain("- memory: How to save, change and forget long-term memories");
      expect(prompts.TEACH).toContain(
        "The bank's lending rules. Underwriters set them.\\nYou may change this memory in this conversation. Read the memory skill",
      );
      expect(await readFile(ruleFile, "utf8")).toContain("under 24 months");

      const changed = await turn("CHANGE", "dana-2", dana);
      assertCompletedTurn(changed);
      expect(changed.persistence.status).toBe("succeeded");
      expect(prompts.CHANGE).toContain("- rules/self-employed.md: Refer when self-employed under 24 months.");
      expect(await readFile(ruleFile, "utf8")).toContain("under 12 months");

      // An officer sees the new rule, is told the memory is read-only, and the sandbox refuses the delete.
      const dropped = await turn("DROP", "bob-1", bob);
      assertCompletedTurn(dropped);
      expect(prompts.DROP).toContain("- rules/self-employed.md: Refer when self-employed under 12 months.");
      expect(prompts.DROP).toContain("This memory is read-only in this conversation");
      expect(toolResults.DROP).toContain("read-only");
      expect(await readFile(ruleFile, "utf8")).toContain("under 12 months");

      // The officer's own memory is still theirs to change.
      assertCompletedTurn(await turn("PREFER", "bob-2", bob));
      expect(await readFile(path.join(dir, "memory/users/bob/style.md"), "utf8")).toBe("Bob wants bullet points.\n");
    });
  });

  it("gives an agent without bash load_skill and file tools for its memory folders", async () => {
    await withTempDir(async (dir) => {
      const prompts: string[] = [];
      const toolNames: string[][] = [];
      let call = 0;
      const steps = [
        { toolName: "load_skill", input: { name: "memory" } },
        {
          toolName: "write_file",
          input: { path: "/persistent/memory/billing.md", content: "---\ndescription: Query billing_invoices first.\n---\n" },
        },
      ];
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "no-bash-memory",
        doGenerate: async (options) => {
          prompts.push(JSON.stringify(options.prompt));
          toolNames.push((options.tools ?? []).map((candidate: any) => candidate.name).sort());
          const step = steps[call];
          call += 1;
          return step === undefined
            ? { content: [{ type: "text", text: "saved" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }
            : {
                content: [
                  { type: "tool-call", toolCallId: `call_${call}`, toolName: step.toolName, input: JSON.stringify(step.input) },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        runtime: { bash: false },
        memory: { sourceDir: "memory/agent" },
      });
      const send = (id: string, text: string) =>
        generateHarness({
          harness,
          messages: [{ id, role: "user", parts: [{ type: "text", text }] }] as any,
          session: "no-bash",
        });

      assertCompletedTurn(await send("m1", "Remember to query billing_invoices first."));
      expect(toolNames[0]).toEqual(
        expect.arrayContaining(["delete_file", "list_files", "load_skill", "read_file", "write_file"]),
      );
      expect(toolNames[0]).not.toContain("bash");
      expect(prompts[0]).toContain("- memory: How to save, change and forget long-term memories");
      expect(prompts[0]).toContain("Open it with load_skill.");
      expect(prompts[1]).toContain("One file per memory");
      expect(await readFile(path.join(dir, "memory/agent/billing.md"), "utf8")).toContain("billing_invoices");

      assertCompletedTurn(await send("m2", "How do I answer billing questions?"));
      expect(prompts.at(-1)).toContain("- billing.md: Query billing_invoices first.");
    });
  });

  it("uses a developer's own skill named memory in place of the built-in one", async () => {
    await withTempDir(async (dir) => {
      let prompt = "";
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "own-memory-skill",
        doGenerate: async (options) => {
          prompt = JSON.stringify(options.prompt);
          return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        memory: { sourceDir: "memory/agent" },
        skills: [{ name: "memory", description: "Our own way to keep notes", files: { "SKILL.md": "# Ours\n" } }],
      });
      assertCompletedTurn(
        await generateHarness({
          harness,
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as any,
          session: "own-skill",
        }),
      );
      expect(prompt).toContain("- memory: Our own way to keep notes.");
      expect(prompt).not.toContain("How to save, change and forget long-term memories");
      expect(prompt).toContain("Read the memory skill before you save");
    });
  });

  it("spools oversized tool results into files that later model steps can read", async () => {
    await withTempDir(async (dir) => {
      const longResult = `header\n${"alpha\n".repeat(40)}LONG_TOOL_SENTINEL_8472\n`;
      let call = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "spooled-tool-result",
        doGenerate: async (options) => {
          call += 1;
          if (call === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_1",
                  toolName: "longLookup",
                  input: JSON.stringify({ query: "alpha" }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }

          if (call === 2) {
            expect(JSON.stringify(options.prompt)).toContain(
              "/session/.tool-results/longLookup/call_1.txt",
            );
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_2",
                  toolName: "bash",
                  input: JSON.stringify({
                    command:
                      "grep -o LONG_TOOL_SENTINEL_8472 /session/.tool-results/longLookup/call_1.txt > /artifacts/readback.txt",
                  }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }

          return {
            content: [{ type: "text", text: "final after readback" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        toolResultSpooling: { maxInlineBytes: 64, previewBytes: 24 },
        tools: {
          longLookup: tool({
            description: "Return a large lookup result.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => longResult,
          }),
        },
      });

      const result = await generateHarness({
        harness,
        messages: [
          {
            id: "m1",
            role: "user",
            parts: [{ type: "text", text: "Lookup alpha, then read the result file." }],
          },
        ] as any,
        session: "spooled-tool-result",
      });

      assertCompletedTurn(result);
      expect(result.text).toBe("final after readback");
      expect((await result.session.files.read("/session/.tool-results/longLookup/call_1.txt")).text()).toBe(
        longResult,
      );
      expect((await result.session.files.read("/artifacts/readback.txt")).text()).toBe(
        "LONG_TOOL_SENTINEL_8472\n",
      );
    });
  });

  it("emits host-facing trace events for tools, files, artifacts, and Persistent Dir commits", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: string[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "events",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "save",
                      input: JSON.stringify({ text: "artifact" }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "done" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        tools: {
          save: tool({
            description: "Save artifact.",
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }, ctx: any) => {
              await ctx.files.writeText("/artifacts/events/out.txt", text);
              return { ok: true };
            },
          }),
        },
        persistentDirs: [
          {
            harnessDir: "/persistent/memory",
            load: () => ({}),
            store: () => {},
          },
        ],
        inputTypes: {
          job: inputType({
            description: "Write memory.",
            toMessages: async ({ files }) => {
              await files.writeText("/persistent/memory/note.md", "remember");
              return [{ role: "user", content: "Run event task." }];
            },
          }),
        },
        onEvent: (event) => {
          events.push(event.type);
        },
      });

      await generateHarness({ harness, type: "job", input: {}, session: "events" });

      expect(events).toEqual(
        expect.arrayContaining([
          "harness.persistent_dir.loaded",
          "harness.tool_call.started",
          "harness.tool_call.succeeded",
          "harness.file.created",
          "harness.file.written_by_tool",
          "harness.artifact.created",
          "harness.persistent_dir.commit.started",
          "harness.persistent_dir.commit.succeeded",
        ]),
      );
    });
  });

  it("records bounded tool input and output metadata", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "tool-telemetry",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "lookup",
                      input: JSON.stringify({ query: "alpha" }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "done" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async ({ query }) => ({ rows: [{ query, value: 42 }] }),
          }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Lookup." }] }] as any,
        session: "tool-telemetry",
      });

      expect(events.find((event) => event.type === "harness.tool_call.started")).toMatchObject({
        metadata: {
          toolName: "lookup",
          toolCallId: "call_1",
          input: expect.objectContaining({ captured: true }),
        },
      });
      expect(events.find((event) => event.type === "harness.tool_call.succeeded")).toMatchObject({
        metadata: {
          toolName: "lookup",
          toolCallId: "call_1",
          output: expect.objectContaining({ captured: true }),
        },
      });
    });
  });

  it("passes versioned trace envelopes to callbacks and persists the same envelope", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        onEvent: (event) => {
          events.push(event);
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Run." }] }] as any,
        session: "trace-envelope",
      });

      const persisted = (await readFile(result.trace.path!, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      expect(events[0]).toEqual(
        expect.objectContaining({
          schemaVersion: "lh.trace.v2",
          eventId: persisted[0].eventId,
          sequence: 1,
          sessionId: "trace-envelope",
          type: "harness.session.started",
        }),
      );
      expect(persisted[0]).toEqual(
        expect.objectContaining({
          schemaVersion: "lh.trace.v2",
          eventId: events[0].eventId,
          sequence: 1,
          sessionId: "trace-envelope",
          type: "harness.session.started",
        }),
      );
    });
  });

  it("records model request and response metadata for debugging", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("debug text"),
        tools: {
          noop: tool({
            description: "No-op tool.",
            inputSchema: z.object({ ok: z.boolean() }),
            execute: async () => ({ ok: true }),
          }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Debug this." }] }] as any,
        session: "model-debug",
      });

      expect(events.find((event) => event.type === "harness.model.called")).toMatchObject({
        metadata: {
          stepNumber: 1,
          model: { provider: "test", modelId: "test-model" },
          request: {
            promptHash: expect.any(String),
            system: { captured: true },
            messages: [
              expect.objectContaining({
                role: "user",
                content: expect.objectContaining({ captured: true }),
              }),
            ],
            tools: expect.arrayContaining([
              expect.objectContaining({ toolName: "noop" }),
              expect.objectContaining({ toolName: "bash" }),
            ]),
          },
        },
      });
      expect(events.find((event) => event.type === "harness.model.responded")).toMatchObject({
        metadata: {
          stepNumber: 1,
          model: { provider: "test", modelId: "test-model" },
          finishReason: "stop",
          text: {
            captured: true,
            preview: "debug text",
            truncated: false,
            bytes: 10,
            sha256: expect.any(String),
          },
          usage: expect.any(Object),
        },
      });
    });
  });

  it("puts the turn's trigger on harness.session.started as string metadata, not in the session log", async () => {
    await withTempDir(async (dir) => {
      const durable: Array<{ type: string; payload?: unknown }> = [];
      const trace: Array<{ type: string; metadata?: unknown }> = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        sessionLog: {
          append: async (event) => {
            durable.push(event);
          },
        },
        onEvent: async (event) => {
          trace.push(event);
        },
      });
      const trigger = { kind: "message", source: "whatsapp", from: "+15550100", label: "New order" };

      await generateHarness({ harness, prompt: "Hi", session: "triggered", trigger });
      await generateHarness({ harness, prompt: "Hi", session: "triggered", trigger });
      await generateHarness({ harness, prompt: "Hi", session: "untriggered" });

      const started = trace.filter((event) => event.type === "harness.session.started");
      const expected = { triggerKind: "message", triggerSource: "whatsapp", triggerFrom: "+15550100", triggerLabel: "New order" };
      expect(started.map((event) => event.metadata)).toEqual([expected, expected, {}]);
      const startedPayloads = durable.filter((event) => event.type === "harness.session.started").map((event) => event.payload);
      expect(startedPayloads).toHaveLength(3);
      expect(JSON.stringify(startedPayloads)).not.toMatch(/whatsapp|New order/u);
    });
  });

  it("emits durable payloads and trace metadata from one model occurrence", async () => {
    await withTempDir(async (dir) => {
      const durable: unknown[] = [];
      const trace: unknown[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        sessionLog: {
          append: async (event) => {
            durable.push(event);
          },
        },
        onEvent: async (event) => {
          trace.push(event);
        },
      });

      await generateHarness({
        harness,
        type: "job",
        input: {},
        session: "durable-model",
        runId: "run_durable_model",
      });

      expect(durable).toEqual([
        expect.objectContaining({
          type: "harness.session.started",
          runId: "run_durable_model",
          payload: expect.any(Object),
        }),
        expect.objectContaining({
          type: "harness.model.called",
          runId: "run_durable_model",
          occurrenceId: expect.any(String),
          payload: expect.objectContaining({
            callId: expect.any(String),
            turn: 1,
            promptHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
            request: expect.objectContaining({
              model: "test-model",
              messages: expect.any(Array),
              tools: expect.any(Array),
            }),
          }),
        }),
        expect.objectContaining({
          type: "harness.model.responded",
          runId: "run_durable_model",
          occurrenceId: expect.any(String),
          payload: expect.objectContaining({
            callId: expect.any(String),
            turn: 1,
            response: expect.objectContaining({ text: "done" }),
          }),
        }),
        expect.objectContaining({
          type: "harness.session.completed",
          runId: "run_durable_model",
          payload: expect.any(Object),
        }),
      ]);
      expect(trace).toContainEqual(
        expect.objectContaining({
          type: "harness.model.called",
          occurrenceId: expect.any(String),
          metadata: expect.objectContaining({
            request: expect.any(Object),
          }),
        }),
      );

      const durableModel = durable.find(
        (event) => (event as { type?: string }).type === "harness.model.called",
      ) as { occurrenceId?: string; payload?: { callId?: string } };
      const durableResponse = durable.find(
        (event) => (event as { type?: string }).type === "harness.model.responded",
      ) as { occurrenceId?: string; payload?: { callId?: string } };
      const traceModel = trace.find(
        (event) => (event as { type?: string }).type === "harness.model.called",
      ) as { occurrenceId?: string };
      expect(traceModel.occurrenceId).toBe(durableModel.occurrenceId);
      expect(durableResponse.occurrenceId).toBe(durableModel.occurrenceId);
      expect(durableResponse.payload?.callId).toBe(durableModel.payload?.callId);
    });
  });

  it("replays a completed single model response for the same runId without calling the provider again", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("cached response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Cache me." }] }] as any;

      const first = await generateHarness({ harness, messages, session: "model-replay", runId: "run_model_replay" });
      const second = await generateHarness({ harness, messages, session: "model-replay", runId: "run_model_replay" });

      assertCompletedTurn(first);
      expect(first.text).toBe("cached response");
      assertCompletedTurn(second);
      expect(second.text).toBe("cached response");
      expect(model.doGenerateCalls).toHaveLength(1);
    });
  });

  it("replays a completed MCP-configured model response without resolving MCP again", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const close = vi.fn(async () => {});
      mcpResolverMock.resolveHarnessMcpGateway.mockResolvedValueOnce({
        tools: {},
        skills: [],
        manifest: { servers: [] },
        close,
      });
      const model = textModel("cached mcp response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        mcp: { servers: [] },
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Cache me with MCP." }] }] as any;

      const first = await generateHarness({ harness, messages, session: "mcp-model-replay", runId: "run_mcp_model_replay" });

      mcpResolverMock.resolveHarnessMcpGateway.mockRejectedValueOnce(new Error("mcp server down"));
      const second = await generateHarness({ harness, messages, session: "mcp-model-replay", runId: "run_mcp_model_replay" });

      assertCompletedTurn(first);
      expect(first.text).toBe("cached mcp response");
      assertCompletedTurn(second);
      expect(second.text).toBe("cached mcp response");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(mcpResolverMock.resolveHarnessMcpGateway).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("does not replay a completed model response when per-call temperature changes", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("temperature-sensitive response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Temperature-sensitive request." }] },
      ] as any;

      await generateHarness({
        harness,
        messages,
        session: "temperature-replay",
        runId: "run_temperature_replay",
        temperature: 0.1,
      });
      await generateHarness({
        harness,
        messages,
        session: "temperature-replay",
        runId: "run_temperature_replay",
        temperature: 0.7,
      });

      expect(model.doGenerateCalls).toHaveLength(2);
    });
  });

  it("does not replay a completed model response when activeTools changes", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("active-tools-sensitive response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Active tools sensitive request." }] },
      ] as any;

      await generateHarness({
        harness,
        messages,
        session: "active-tools-replay",
        runId: "run_active_tools_replay",
        activeTools: ["lookup"],
      });
      await generateHarness({
        harness,
        messages,
        session: "active-tools-replay",
        runId: "run_active_tools_replay",
        activeTools: ["bash"],
      });

      expect(model.doGenerateCalls).toHaveLength(2);
      expect(
        durability.events
          .filter((event) => event.type === "harness.model.called")
          .map((event) => (event.payload as { request?: { settings?: { activeTools?: string[] } } }).request?.settings?.activeTools),
      ).toEqual([["lookup", "read_tool_result"], ["bash", "read_tool_result"]]);
    });
  });

  it("does not replay a completed model response when activeTools changes from empty to omitted", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("empty-active-tools-sensitive response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Empty active tools request." }] },
      ] as any;

      await generateHarness({
        harness,
        messages,
        session: "empty-active-tools-replay",
        runId: "run_empty_active_tools_replay",
        activeTools: [],
      });
      await generateHarness({
        harness,
        messages,
        session: "empty-active-tools-replay",
        runId: "run_empty_active_tools_replay",
      });

      expect(model.doGenerateCalls).toHaveLength(2);
      const firstModelCall = durability.events.find((event) => event.type === "harness.model.called");
      expect(
        (firstModelCall?.payload as { request?: { settings?: { activeTools?: string[] } } } | undefined)
          ?.request?.settings?.activeTools,
      ).toEqual(["read_tool_result"]);
    });
  });

  it("replays a completed model response when activeTools order and duplicates change", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("active-tools-set response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Active tools set request." }] },
      ] as any;

      const first = await generateHarness({
        harness,
        messages,
        session: "active-tools-set-replay",
        runId: "run_active_tools_set_replay",
        activeTools: ["lookup", "bash", "lookup"],
      });
      const second = await generateHarness({
        harness,
        messages,
        session: "active-tools-set-replay",
        runId: "run_active_tools_set_replay",
        activeTools: ["bash", "lookup"],
      });

      assertCompletedTurn(first);
      expect(first.text).toBe("active-tools-set response");
      assertCompletedTurn(second);
      expect(second.text).toBe("active-tools-set response");
      expect(model.doGenerateCalls).toHaveLength(1);
    });
  });

  it("does not replay a completed model response when prepareStep changes activeTools", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("prepare-step-active-tools response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Prepare step active tools request." }] },
      ] as any;

      await generateHarness({
        harness,
        messages,
        session: "prepare-step-active-tools-replay",
        runId: "run_prepare_step_active_tools_replay",
        prepareStep: () => ({ activeTools: ["lookup"] }) as any,
      });
      await generateHarness({
        harness,
        messages,
        session: "prepare-step-active-tools-replay",
        runId: "run_prepare_step_active_tools_replay",
        prepareStep: () => ({ activeTools: ["bash"] }) as any,
      });

      expect(model.doGenerateCalls).toHaveLength(2);
      const preparedActiveTools = durability.events
        .filter((event) => event.type === "harness.model.called")
        .map((event) => (event.payload as { request?: { settings?: { activeTools?: string[] } } }).request?.settings?.activeTools);
      expect(preparedActiveTools).toEqual([["lookup", "read_tool_result"], ["bash", "read_tool_result"]]);
    });
  });

  it("does not replay a completed model response when toolChoice changes", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const model = textModel("tool-choice-sensitive response");
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });
      const messages = [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Tool choice sensitive request." }] },
      ] as any;

      await generateHarness({
        harness,
        messages,
        session: "tool-choice-replay",
        runId: "run_tool_choice_replay",
        toolChoice: "auto",
      });
      await generateHarness({
        harness,
        messages,
        session: "tool-choice-replay",
        runId: "run_tool_choice_replay",
        // AI SDK 7 rejects a text-only response to a forced tool choice; "none" still changes the choice.
        toolChoice: "none",
      });

      expect(model.doGenerateCalls).toHaveLength(2);
    });
  });

  it("reuses an inflight model callId and appends only the terminal event after a crash window", async () => {
    await withTempDir(async (dir) => {
      const initial = replayDurability();
      const firstHarness = createHarness({
        host: localHost({ dataDir: path.join(dir, "first") }),
        model: textModel("before crash"),
        sessionLog: initial.sink,
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Resume me." }] }] as any;
      await generateHarness({ harness: firstHarness, messages, session: "model-crash", runId: "run_model_crash" });

      const called = initial.events.find((event) => event.type === "harness.model.called");
      expect(called).toBeDefined();
      const crashWindow = replayDurability([called!]);
      const model = textModel("after crash");
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "second") }),
        model,
        sessionLog: crashWindow.sink,
      });

      const result = await generateHarness({ harness, messages, session: "model-crash", runId: "run_model_crash" });
      const modelEvents = crashWindow.events.filter((event) => event.type.startsWith("harness.model."));
      const responded = crashWindow.events.find((event) => event.type === "harness.model.responded");

      assertCompletedTurn(result);
      expect(result.text).toBe("after crash");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(modelEvents.filter((event) => event.type === "harness.model.called")).toHaveLength(1);
      expect(responded).toMatchObject({
        occurrenceId: called!.occurrenceId,
        payload: expect.objectContaining({
          callId: (called!.payload as { callId?: string }).callId,
          turn: (called!.payload as { turn?: number }).turn,
          response: expect.objectContaining({ text: "after crash" }),
        }),
      });
    });
  });

  it("starts a fresh model call after a prior terminal model failure", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      const failingHarness = createHarness({
        host: localHost({ dataDir: path.join(dir, "failed") }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "test-model",
          doGenerate: async () => {
            throw new Error("provider down");
          },
        }),
        sessionLog: durability.sink,
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Retry me." }] }] as any;

      await expect(
        generateHarness({ harness: failingHarness, messages, session: "model-terminal-failed", runId: "run_model_terminal_failed" }),
      ).rejects.toThrow("provider down");

      const failedCall = durability.events.find((event) => event.type === "harness.model.called");
      const model = textModel("recovered");
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "recovered") }),
        model,
        sessionLog: durability.sink,
      });

      const result = await generateHarness({ harness, messages, session: "model-terminal-failed", runId: "run_model_terminal_failed" });
      const modelCalled = durability.events.filter((event) => event.type === "harness.model.called");
      const recoveredResponse = durability.events.find(
        (event) =>
          event.type === "harness.model.responded" &&
          (event.payload as { response?: { text?: string } }).response?.text === "recovered",
      );

      assertCompletedTurn(result);
      expect(result.text).toBe("recovered");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(modelCalled).toHaveLength(2);
      expect((recoveredResponse!.payload as { callId?: string }).callId).not.toBe(
        (failedCall!.payload as { callId?: string }).callId,
      );
      expect(recoveredResponse).toMatchObject({
        payload: expect.objectContaining({
          response: expect.objectContaining({ text: "recovered" }),
        }),
      });
    });
  });

  it("reuses an inflight second model call in a tool loop without appending a duplicate called event", async () => {
    await withTempDir(async (dir) => {
      const initial = replayDurability();
      let firstToolCalls = 0;
      let firstProviderCalls = 0;
      const firstHarness = createHarness({
        host: localHost({ dataDir: path.join(dir, "first") }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "tool-loop-replay",
          doGenerate: async () => {
            firstProviderCalls += 1;
            return firstProviderCalls === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "lookup",
                      input: JSON.stringify({ query: "alpha" }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "first final" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        sessionLog: initial.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => {
              firstToolCalls += 1;
              return { value: 42 };
            },
          }),
        },
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Lookup." }] }] as any;

      await generateHarness({ harness: firstHarness, messages, session: "second-step-crash", runId: "run_second_step_crash" });
      expect(firstToolCalls).toBe(1);
      const secondCalled = initial.events.filter((event) => event.type === "harness.model.called")[1];
      expect(secondCalled).toBeDefined();

      const crashWindow = replayDurability([secondCalled!]);
      let providerCalls = 0;
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "second") }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "tool-loop-replay",
          doGenerate: async () => {
            providerCalls += 1;
            return providerCalls === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "lookup",
                      input: JSON.stringify({ query: "alpha" }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "resumed final" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        sessionLog: crashWindow.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
      });

      const result = await generateHarness({ harness, messages, session: "second-step-crash", runId: "run_second_step_crash" });
      const modelCalled = crashWindow.events.filter((event) => event.type === "harness.model.called");
      const resumedResponse = crashWindow.events.find(
        (event) =>
          event.type === "harness.model.responded" &&
          (event.payload as { callId?: string }).callId === (secondCalled!.payload as { callId?: string }).callId,
      );

      assertCompletedTurn(result);
      expect(result.text).toBe("resumed final");
      expect(providerCalls).toBe(2);
      expect(modelCalled).toHaveLength(2);
      expect(resumedResponse).toMatchObject({
        occurrenceId: secondCalled!.occurrenceId,
        payload: expect.objectContaining({
          callId: (secondCalled!.payload as { callId?: string }).callId,
          response: expect.objectContaining({ text: "resumed final" }),
        }),
      });
    });
  });

  it("replays a completed tool result for generate without invoking the tool again", async () => {
    await withTempDir(async (dir) => {
      const durability = replayDurability();
      let providerCalls = 0;
      let toolCalls = 0;
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "tool-replay",
        doGenerate: async () => {
          providerCalls += 1;
          return providerCalls === 1 || providerCalls === 3
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_1",
                    toolName: "lookup",
                    input: JSON.stringify({ query: "alpha" }),
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: "text", text: "final with tool" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model,
        sessionLog: durability.sink,
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => {
              toolCalls += 1;
              return { value: 42 };
            },
          }),
        },
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Lookup." }] }] as any;

      const first = await generateHarness({ harness, messages, session: "tool-replay", runId: "run_tool_replay" });
      const second = await generateHarness({ harness, messages, session: "tool-replay", runId: "run_tool_replay" });

      assertCompletedTurn(first);
      expect(first.text).toBe("final with tool");
      assertCompletedTurn(second);
      expect(second.text).toBe("final with tool");
      expect(toolCalls).toBe(1);
    });
  });

  it("records a replayable model step and reuses the completed search result in the same run", async () => {
    await withTempDir(async (dataDir) => {
      const durability = replayDurability();
      const query = "syntheticlookup";
      const original = `${query} original result`;
      let body = original;
      const results: string[] = [];
      const model = new MockLanguageModelV3({
        doGenerate: async ({ prompt }) => {
          const promptText = JSON.stringify(prompt);
          if (promptText.includes("tool-result")) {
            results.push(promptText);
            return { content: [{ type: "text", text: "found it" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
          }
          return {
            content: [{ type: "tool-call", toolCallId: "search_call", toolName: "search_files", input: JSON.stringify({ query }) }],
            finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
          };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir }), model, sessionLog: durability.sink, runtime: { bash: false },
        memory: {
          commit: "read-only",
          maxIndexBytes: 35,
          backend: { load: () => ({ "synthetic.md": `---\ndescription: Synthetic example\n---\n${body}` }) },
        },
      });
      const run = () => generateHarness({ harness, prompt: "Find the example.", session: "search-replay", runId: "run_search_replay" });
      const first = await run();
      assertCompletedTurn(first);
      expect(first.text).toBe("found it");
      expect(model.doGenerateCalls).toHaveLength(2);

      const inlineEvents = durability.events.flatMap((event) =>
        event.payload === undefined ? [] : [{ ...event, payload: event.payload }],
      );
      const request = inlineEvents.find((event) => event.type === "harness.model.called")!.payload.request;
      expect(findModelReplay(inlineEvents, request as Parameters<typeof findModelReplay>[1])).toMatchObject({
        kind: "completed",
        response: { toolCalls: [{ toolName: "search_files", input: { query } }] },
      });
      expect(model.doGenerateCalls).toHaveLength(2);

      // A re-executed search would read this changed body. Ordinary tool-loop replay uses the
      // recorded tool result even when the Harness asks the model to reissue the tool call.
      body = `${query} updated result`;
      const second = await run();
      assertCompletedTurn(second);
      expect(second.text).toBe(first.text);
      expect(results).toHaveLength(2);
      for (const prompt of results) {
        expect(prompt).toContain(original);
        expect(prompt).not.toContain(body);
      }
      expect(durability.events.filter((event) =>
        event.type === "harness.tool_call.succeeded" && event.payload?.toolName === "search_files",
      )).toHaveLength(1);
    });
  });

  it("replays completed runtime bridge tool calls when rerunning an inflight bash call", async () => {
    await withTempDir(async (dir) => {
      const initial = replayDurability();
      let providerCalls = 0;
      let bridgedToolCalls = 0;
      const command =
        "js-exec -c 'await tools.counted({label:\"alpha\"}); throw new Error(\"after bridged tool\")'";
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-replay",
        doGenerate: async () => {
          providerCalls += 1;
          return providerCalls === 1
            ? {
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call_bash",
                    toolName: "bash",
                    input: JSON.stringify({ command }),
                  },
                ],
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: "text", text: "first final" }],
                finishReason: { unified: "stop", raw: "stop" },
                usage,
                warnings: [],
              };
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "first") }),
        model,
        sessionLog: initial.sink,
        tools: {
          counted: tool({
            description: "Count executions.",
            inputSchema: z.object({ label: z.string() }),
            execute: async () => {
              bridgedToolCalls += 1;
              return { value: bridgedToolCalls };
            },
          }),
        },
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any;

      const first = await generateHarness({
        harness,
        messages,
        session: "runtime-bridge-replay",
        runId: "run_runtime_bridge_replay",
        activeTools: ["bash"],
      });
      assertCompletedTurn(first);
      expect(first.text).toBe("first final");
      expect(bridgedToolCalls).toBe(1);

      const bashTerminalIndex = initial.events.findIndex(
        (event) =>
          event.type !== "harness.tool_call.started" &&
          event.type.startsWith("harness.tool_call.") &&
          (event.payload as { caller?: string; toolName?: string } | undefined)?.caller === "model" &&
          (event.payload as { caller?: string; toolName?: string } | undefined)?.toolName === "bash",
      );
      expect(bashTerminalIndex).toBeGreaterThan(0);
      const crashWindow = replayDurability(initial.events.slice(0, bashTerminalIndex));
      let replayProviderCalls = 0;
      const replayHarness = createHarness({
        host: localHost({ dataDir: path.join(dir, "second") }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "runtime-bridge-replay",
          doGenerate: async () => {
            replayProviderCalls += 1;
            return replayProviderCalls === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_bash",
                      toolName: "bash",
                      input: JSON.stringify({ command }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "replayed final" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        sessionLog: crashWindow.sink,
        tools: {
          counted: tool({
            description: "Count executions.",
            inputSchema: z.object({ label: z.string() }),
            execute: async () => {
              bridgedToolCalls += 1;
              return { value: bridgedToolCalls };
            },
          }),
        },
      });

      const second = await generateHarness({
        harness: replayHarness,
        messages,
        session: "runtime-bridge-replay",
        runId: "run_runtime_bridge_replay",
        activeTools: ["bash"],
      });

      assertCompletedTurn(second);
      expect(second.text).toBe("replayed final");
      expect(bridgedToolCalls).toBe(1);
    });
  });

  it("replays repeated runtime bridge calls within the matching parent bash command", async () => {
    await withTempDir(async (dir) => {
      const initial = replayDurability();
      let providerCalls = 0;
      let bridgedToolCalls = 0;
      const firstCommand =
        "js-exec -c 'const result = await tools.counted({label:\"same\"}); console.log(result.value)'";
      const secondCommand =
        "js-exec -c 'const result = await tools.counted({label:\"same\"}); console.log(result.value); throw new Error(\"after second bridge call\")' > /artifacts/second-bridge-value.txt";
      const model = new MockLanguageModelV3({
        provider: "test",
        modelId: "runtime-bridge-parent-scope",
        doGenerate: async () => {
          providerCalls += 1;
          if (providerCalls === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_bash_1",
                  toolName: "bash",
                  input: JSON.stringify({ command: firstCommand }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }
          if (providerCalls === 2) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "call_bash_2",
                  toolName: "bash",
                  input: JSON.stringify({ command: secondCommand }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
              warnings: [],
            };
          }
          return {
            content: [{ type: "text", text: "first final" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [],
          };
        },
      });
      const counted = tool({
        description: "Count executions.",
        inputSchema: z.object({ label: z.string() }),
        execute: async () => {
          bridgedToolCalls += 1;
          return { value: bridgedToolCalls };
        },
      });
      const messages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash twice." }] }] as any;
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "first") }),
        model,
        sessionLog: initial.sink,
        tools: { counted },
      });

      const first = await generateHarness({
        harness,
        messages,
        session: "runtime-bridge-parent-scope",
        runId: "run_runtime_bridge_parent_scope",
        activeTools: ["bash"],
      });
      assertCompletedTurn(first);
      expect(first.text).toBe("first final");
      expect(bridgedToolCalls).toBe(2);
      expect((await first.session.files.read("/artifacts/second-bridge-value.txt")).text()).toBe("2\n");

      const secondBashTerminalIndex = initial.events.findIndex(
        (event) =>
          event.type !== "harness.tool_call.started" &&
          event.type.startsWith("harness.tool_call.") &&
          (event.payload as { caller?: string; toolName?: string; callId?: string } | undefined)?.caller === "model" &&
          (event.payload as { caller?: string; toolName?: string; callId?: string } | undefined)?.toolName === "bash" &&
          (event.payload as { caller?: string; toolName?: string; callId?: string } | undefined)?.callId === "call_bash_2",
      );
      expect(secondBashTerminalIndex).toBeGreaterThan(0);

      const crashWindow = replayDurability(initial.events.slice(0, secondBashTerminalIndex));
      let replayProviderCalls = 0;
      const replayHarness = createHarness({
        host: localHost({ dataDir: path.join(dir, "second") }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "runtime-bridge-parent-scope",
          doGenerate: async () => {
            replayProviderCalls += 1;
            return replayProviderCalls === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_bash_2",
                      toolName: "bash",
                      input: JSON.stringify({ command: secondCommand }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "replayed final" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        sessionLog: crashWindow.sink,
        tools: { counted },
      });

      const second = await generateHarness({
        harness: replayHarness,
        messages,
        session: "runtime-bridge-parent-scope",
        runId: "run_runtime_bridge_parent_scope",
        activeTools: ["bash"],
      });

      assertCompletedTurn(second);
      expect(second.text).toBe("replayed final");
      expect(bridgedToolCalls).toBe(2);
      expect((await second.session.files.read("/artifacts/second-bridge-value.txt")).text()).toBe("2\n");
    });
  });

  it("emits model request and response metadata for every AI SDK model-loop step", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "multi-step-telemetry",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "lookup",
                      input: JSON.stringify({ query: "alpha" }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "final" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        tools: {
          lookup: tool({
            description: "Lookup data.",
            inputSchema: z.object({ query: z.string() }),
            execute: async () => ({ value: 42 }),
          }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Lookup." }] }] as any,
        session: "multi-step-telemetry",
      });

      const requested = events.filter((event) => event.type === "harness.model.called");
      const responded = events.filter((event) => event.type === "harness.model.responded");
      expect(requested.map((event) => event.stepId)).toEqual(["step_1", "step_2"]);
      expect(requested.map((event) => event.metadata.stepNumber)).toEqual([1, 2]);
      expect(responded.map((event) => event.stepId)).toEqual(["step_1", "step_2"]);
      expect(responded.map((event) => event.metadata.stepNumber)).toEqual([1, 2]);
      expect(responded[0]).toMatchObject({
        metadata: {
          finishReason: "tool-calls",
          toolCalls: [
            expect.objectContaining({
              toolName: "lookup",
              toolCallId: "call_1",
              input: expect.objectContaining({ captured: true }),
            }),
          ],
        },
      });
      expect(responded[1]).toMatchObject({
        metadata: {
          finishReason: "stop",
          text: expect.objectContaining({ preview: "final" }),
        },
      });
    });
  });

  it("emits harness.model.failed with an error envelope when the provider call fails", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "failing-model",
          doGenerate: async () => {
            throw new Error("provider down");
          },
        }),
        onEvent: (event) => {
          events.push(event);
        },
      });

      await expect(
        generateHarness({
          harness,
          messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Fail." }] }] as any,
          session: "model-failed",
        }),
      ).rejects.toThrow("provider down");

      expect(events.find((event) => event.type === "harness.model.failed")).toMatchObject({
        stepId: "step_1",
        metadata: {
          stepNumber: 1,
          model: { provider: "test", modelId: "failing-model" },
          error: { name: "Error", message: "provider down" },
        },
      });
      expect(events.find((event) => event.type === "harness.session.failed")).toBeDefined();
    });
  });

  it("honors trace policy that disables model message capture", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("sensitive response"),
        trace: { content: { captureModelMessages: false } },
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Sensitive prompt." }] }] as any,
        session: "model-capture-disabled",
      });

      expect(events.find((event) => event.type === "harness.model.called")).toMatchObject({
        metadata: {
          request: {
            system: { captured: false },
            messages: [expect.objectContaining({ content: { captured: false } })],
          },
        },
      });
      expect(events.find((event) => event.type === "harness.model.responded")).toMatchObject({
        metadata: {
          text: { captured: false },
        },
      });
    });
  });

  it("redacts sensitive metadata keys across model file and staged-message events", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        trace: { redaction: { metadataKeys: ["customerId"] } },
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "redaction-model",
          doGenerate: {
            content: [{ type: "text", text: "done" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage,
            warnings: [{ type: "other", message: "warning", apiKey: "warning-secret" } as any],
            providerMetadata: {
              test: { apiKey: "provider-secret", customerId: "customer-secret", safe: "ok" },
            },
          },
        }),
        inputTypes: {
          job: inputType({
            description: "Write metadata.",
            toMessages: async ({ files }) => {
              await files.writeText("/session/from-input.md", "ok", {
                metadata: { apiKey: "input-secret" },
              });
              return [{ role: "user", content: "Run redaction." }];
            },
          }),
        },
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        type: "job",
        input: {},
        session: "metadata-redaction",
      });

      const serialized = JSON.stringify(events);
      expect(serialized).toContain("[redacted]");
      expect(serialized).toContain("ok");
      expect(serialized).not.toContain("provider-secret");
      expect(serialized).not.toContain("customer-secret");
      expect(serialized).not.toContain("warning-secret");
      expect(serialized).not.toContain("input-secret");
    });
  });

  it("does not persist trace events when per-run trace is disabled but still calls onEvent", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        onEvent: (event) => {
          events.push(event);
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "No trace." }] }] as any,
        session: "trace-disabled",
        trace: false,
      });

      await expect(readFile(result.trace.path!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            schemaVersion: "lh.trace.v2",
            eventId: expect.stringMatching(/^evt_/),
            sequence: 1,
            type: "harness.session.started",
            sessionId: "trace-disabled",
          }),
          expect.objectContaining({
            schemaVersion: "lh.trace.v2",
            type: "harness.model.responded",
            sessionId: "trace-disabled",
          }),
        ]),
      );
    });
  });

  it("does not persist trace events when harness trace is disabled but still calls onEvent", async () => {
    await withTempDir(async (dir) => {
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        trace: false,
        onEvent: (event) => {
          events.push(event);
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "No trace." }] }] as any,
        session: "harness-trace-disabled",
      });

      await expect(readFile(result.trace.path!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            schemaVersion: "lh.trace.v2",
            sequence: 1,
            type: "harness.session.started",
            sessionId: "harness-trace-disabled",
          }),
          expect.objectContaining({
            schemaVersion: "lh.trace.v2",
            type: "harness.model.responded",
            sessionId: "harness-trace-disabled",
          }),
        ]),
      );
    });
  });

  it("emits harness.filesystem.mounted events with mounted file metadata", async () => {
    await withTempDir(async (dir) => {
      const skillRoot = path.join(dir, "skills", "trace-skill");
      await mkdir(skillRoot, { recursive: true });
      await writeFile(
        path.join(skillRoot, "SKILL.md"),
        "---\nname: trace-skill\ndescription: Trace skill.\n---\n\nUse traces.",
        "utf8",
      );
      const mountedEvents: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: path.join(dir, "harness") }),
        model: textModel("done"),
        skills: [skillRoot],
        persistentDirs: [
          {
            harnessDir: "/persistent/memory",
            load: () => ({ "note.md": "PERSISTENT_CONTENT_SENTINEL" }),
            commit: "read-only",
          },
        ],
        inputTypes: {
          job: inputType({
            description: "Write session input.",
            toMessages: async ({ files }) => {
              await files.writeText("/session/input.md", "SESSION_CONTENT_SENTINEL");
              return [{ role: "user", content: "Inspect mounts." }];
            },
          }),
        },
        onEvent: (event) => {
          if (event.type === "harness.filesystem.mounted") {
            mountedEvents.push(event.metadata);
          }
        },
      });

      await generateHarness({ harness, type: "job", input: {}, session: "mounts" });

      expect(mountedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            root: "session",
            harnessDir: "/session",
            source: "session",
            writable: true,
            fileCount: 1,
            files: expect.arrayContaining([
              expect.objectContaining({ path: "/session/input.md", kind: "file", bytes: expect.any(Number) }),
            ]),
          }),
          expect.objectContaining({
            root: "agents",
            harnessDir: "/.agents",
            source: "skill",
            writable: false,
            files: expect.arrayContaining([
              expect.objectContaining({
                path: "/.agents/skills/trace-skill/SKILL.md",
                kind: "file",
                bytes: expect.any(Number),
              }),
            ]),
          }),
          expect.objectContaining({
            root: "persistent",
            harnessDir: "/persistent",
            source: "persistent_dir",
            commit: "read-only",
            writable: true,
            files: expect.arrayContaining([
              expect.objectContaining({
                path: "/persistent/memory/note.md",
                kind: "file",
                bytes: expect.any(Number),
              }),
            ]),
          }),
        ]),
      );
      expect(JSON.stringify(mountedEvents)).not.toContain("PERSISTENT_CONTENT_SENTINEL");
      expect(JSON.stringify(mountedEvents)).not.toContain("SESSION_CONTENT_SENTINEL");
    });
  });

  it("emits file and artifact events for files written by the bash runtime", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: string[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "bash-events",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "bash",
                      input: JSON.stringify({
                        command: "mkdir -p /artifacts/bash && echo bash > /artifacts/bash/out.txt",
                      }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "done" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        onEvent: (event) => {
          events.push(event.type);
        },
      });

      const result = await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any,
        session: "bash-events",
      });

      expect((await result.session.files.read("/artifacts/bash/out.txt")).text()).toBe("bash\n");
      expect(events).toEqual(
        expect.arrayContaining(["harness.file.created", "harness.file.written_by_tool", "harness.artifact.created"]),
      );
    });
  });

  it("emits runtime command telemetry and file diffs for bash writes", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "bash-runtime-events",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "call_1",
                      toolName: "bash",
                      input: JSON.stringify({
                        command: "printf 'new line\\n' > /session/bash-note.md && cat /session/bash-note.md",
                      }),
                    },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "done" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any,
        session: "bash-runtime-events",
      });

      expect(events.find((event) => event.type === "harness.runtime.command.started")).toMatchObject({
        metadata: { command: "printf 'new line\\n' > /session/bash-note.md && cat /session/bash-note.md" },
      });
      expect(events.find((event) => event.type === "harness.runtime.command.succeeded")).toMatchObject({
        metadata: {
          command: "printf 'new line\\n' > /session/bash-note.md && cat /session/bash-note.md",
          exitCode: 0,
          stdout: expect.objectContaining({ captured: true, preview: "new line\n" }),
          stderr: expect.objectContaining({ captured: true, preview: "" }),
        },
      });
      expect(events.find((event) => event.type === "harness.file.created" && event.metadata?.path === "/session/bash-note.md")).toMatchObject({
        metadata: {
          root: "session",
          after: { bytes: 9, sha256: expect.any(String) },
          diff: {
            available: true,
            format: "unified",
            preview: expect.stringContaining("+new line"),
          },
        },
      });
    });
  });

  it("records what the turn ran on in one harness.runtime.usage event before the turn closes", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      const events: any[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "runtime-usage",
          doGenerate: async () => {
            call += 1;
            return call === 1
              ? {
                  content: [
                    { type: "tool-call", toolCallId: "call_1", toolName: "bash", input: JSON.stringify({ command: "echo one" }) },
                    { type: "tool-call", toolCallId: "call_2", toolName: "bash", input: JSON.stringify({ command: "echo two" }) },
                  ],
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
                  usage,
                  warnings: [],
                }
              : {
                  content: [{ type: "text", text: "done" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage,
                  warnings: [],
                };
          },
        }),
        onEvent: (event) => {
          events.push(event);
        },
      });

      await generateHarness({
        harness,
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Use bash." }] }] as any,
        session: "runtime-usage",
      });

      const types = events.map((event) => event.type);
      expect(types.filter((type) => type === "harness.runtime.usage")).toHaveLength(1);
      // LittleDB closes the turn's trace on the terminal session event, so the usage has to
      // come first.
      expect(types.indexOf("harness.runtime.usage")).toBeLessThan(types.indexOf("harness.session.completed"));
      expect(events.find((event) => event.type === "harness.runtime.usage")).toMatchObject({
        metadata: {
          tier: "tier-0",
          commands: { tier0: 2, nextTier: 0, denied: 0 },
          escalations: 0,
          sandbox: { provider: "just-bash", activeMs: expect.any(Number) },
        },
      });
    });
  });

  it("allows manual Persistent Dirs to be committed from the completed result", async () => {
    await withTempDir(async (dir) => {
      const stored: unknown[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: textModel("done"),
        persistentDirs: [
          {
            harnessDir: "/persistent/manual",
            commit: "manual",
            load: () => ({}),
            store: ({ changes }) => {
              stored.push(changes);
            },
          },
        ],
        inputTypes: {
          job: inputType({
            description: "Write manual memory.",
            toMessages: async ({ files }) => {
              await files.writeText("/persistent/manual/note.md", "manual");
              return [{ role: "user", content: "Manual commit." }];
            },
          }),
        },
      });

      const result = await generateHarness({ harness, type: "job", input: {}, session: "manual" });

      assertCompletedTurn(result);
      expect(result.persistence).toMatchObject({
        status: "succeeded",
        commits: [{ harnessDir: "/persistent/manual", commit: "manual", status: "skipped" }],
      });
      expect(stored).toHaveLength(0);

      const manual = await result.commitManual();
      expect(manual).toMatchObject({
        status: "succeeded",
        commits: [{ harnessDir: "/persistent/manual", commit: "manual", status: "succeeded" }],
      });
      expect(stored).toHaveLength(1);
    });
  });

  it("serializes manual Persistent Dir commits with later same-session turns", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      let releaseSecond!: () => void;
      let secondStarted!: () => void;
      const secondStartedPromise = new Promise<void>((resolve) => {
        secondStarted = resolve;
      });
      const releaseSecondPromise = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      const stored: unknown[] = [];
      const harness = createHarness({
        host: localHost({ dataDir: dir }),
        model: new MockLanguageModelV3({
          provider: "test",
          modelId: "manual-commit-lock",
          doGenerate: async () => {
            call += 1;
            if (call === 2) {
              secondStarted();
              await releaseSecondPromise;
            }
            return {
              content: [{ type: "text", text: `done ${call}` }],
              finishReason: { unified: "stop", raw: "stop" },
              usage,
              warnings: [],
            };
          },
        }),
        persistentDirs: [
          {
            harnessDir: "/persistent/manual",
            commit: "manual",
            load: () => ({}),
            store: ({ changes }) => {
              stored.push(changes);
            },
          },
        ],
        inputTypes: {
          write: inputType({
            description: "Write manual memory.",
            toMessages: async ({ files }) => {
              await files.writeText("/persistent/manual/note.md", "manual");
              return [{ role: "user", content: "Write manual memory." }];
            },
          }),
          noop: inputType({
            description: "No-op turn.",
            toMessages: () => [{ role: "user", content: "No-op." }],
          }),
        },
      });

      const first = await generateHarness({ harness, type: "write", input: {}, session: "manual-lock" });
      const second = generateHarness({ harness, type: "noop", input: {}, session: "manual-lock" });
      await secondStartedPromise;

      let manualDone = false;
      assertCompletedTurn(first);
      const manual = first.commitManual().then(() => {
        manualDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(manualDone).toBe(false);
      expect(stored).toHaveLength(0);

      releaseSecond();
      await second;
      await manual;
      expect(stored).toHaveLength(1);
    });
  });
});
