import { withEffect } from "../tool-effects.js";
import { driveContinuationsForTerminalTask } from "../tasks/control-tools.js";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { SHELL_TASK_PURPOSE, type HarnessTaskId } from "../tasks/types.js";
import type { HarnessOrchestrationServices } from "../types.js";
import type { ShellCommandResult } from "./shell-runtime.js";

export type ShellTaskScope = {
  readonly inTurn?: true;
  track(completion: Promise<ShellCommandResult>, controller: AbortController): Promise<string>;
  drain(options?: { readonly cancel?: boolean }): Promise<void>;
};

export type ShellTaskView = { taskId: string } & (
  | { status: "running" | "cancelled" }
  | { status: "completed" | "failed"; output: ShellCommandResult }
  | { status: "failed"; error: string }
);

/** Where a turn records its background commands, for a run that goes on with it after a restart. */
export type ShellTaskRecords = {
  /** The commands of the earlier run. One without a view still ran when it was cut off. */
  readonly saved?: ReadonlyMap<string, ShellTaskView | undefined> | undefined;
  started(taskId: string): Promise<void>;
  ended(view: ShellTaskView): Promise<void>;
};

const INTERRUPTED_COMMAND = "A restart cut this command off. It may have done part of its work. Check before you run it again.";

type InTurnShellTask = {
  controller: AbortController;
  cancelRequested: boolean;
  done: Promise<void>;
  view: ShellTaskView;
};

/** One turn owns every handle and result. Nothing is registered with durable orchestration. */
export function createInTurnShellTaskScope(signal?: AbortSignal, records?: ShellTaskRecords) {
  const tasks = new Map<string, InTurnShellTask>([...records?.saved ?? []].map(([taskId, view]) => [taskId, {
    controller: new AbortController(), cancelRequested: false, done: Promise.resolve(),
    view: view ?? { taskId, status: "failed", error: INTERRUPTED_COMMAND },
  }]));
  const prefix = "shell_";
  const taskIdSchema = z.string().regex(/^shell_[\da-f-]{36}$/u);
  const requireTask = (taskId: string) => {
    const task = tasks.get(taskId);
    if (task === undefined) throw new Error("Shell task was not found in this turn.");
    return task;
  };
  const cancel = (task: InTurnShellTask, reason: string) => {
    if (task.view.status !== "running" || task.controller.signal.aborted) return;
    task.cancelRequested = true;
    task.controller.abort(new Error(reason));
  };
  let closed = false;

  return {
    inTurn: true as const,
    async track(completion: Promise<ShellCommandResult>, controller: AbortController): Promise<string> {
      if (closed) {
        controller.abort(new Error("Shell command cancelled because the turn ended."));
        await completion;
        throw controller.signal.reason;
      }
      const taskId = `${prefix}${crypto.randomUUID()}`;
      const started = Promise.resolve(records?.started(taskId));
      const task: InTurnShellTask = { controller, cancelRequested: false, view: { taskId, status: "running" }, done: Promise.resolve() };
      task.done = completion.then(
        output => {
          task.view = task.cancelRequested || signal?.aborted
            ? { taskId, status: "cancelled" }
            : { taskId, status: output.exitCode === 0 ? "completed" : "failed", output };
        },
        () => { task.view = { taskId, status: "failed", error: "Could not finish the shell command." }; },
      ).then(async () => {
        // A turn that has ended is never gone on with. A record that can't be saved ends the turn by itself.
        if (!closed) await started.then(() => records?.ended(task.view)).catch(() => {});
      });
      tasks.set(taskId, task);
      await started;
      return taskId;
    },
    async drain(): Promise<void> {
      closed = true;
      const outstanding = [...tasks.values()].filter(task => task.view.status === "running");
      for (const task of outstanding) cancel(task, "Shell command cancelled because the turn ended.");
      await Promise.all(outstanding.map(task => task.done));
      tasks.clear();
    },
    tools(fallback?: ToolSet[string]): ToolSet {
      return {
        check_task: withEffect(tool({
          description: "Inspect a shell command started in this turn.",
          inputSchema: z.object({ taskId: taskIdSchema }),
          execute: async ({ taskId }) => requireTask(taskId).view,
        }), "read"),
        cancel_task: withEffect(tool({
          description: "Cancel a shell command started in this turn and wait for it to stop.",
          inputSchema: z.object({ taskId: taskIdSchema }),
          execute: async ({ taskId }) => {
            const task = requireTask(taskId);
            cancel(task, "Shell command cancelled.");
            await task.done;
            return task.view;
          },
        }), "write"),
        await_tasks: withEffect(tool({
          description: "Wait in this turn for selected shell commands to finish." +
            (fallback === undefined ? "" : " Also inspect the terminal status of selected workflow or input tasks."),
          inputSchema: z.object({
            taskIds: z.array(fallback === undefined ? taskIdSchema : z.union([taskIdSchema, z.string().regex(/^task_\d+$/u)])).min(1),
            mode: z.enum(["all", "any"]),
            maxWaitMs: z.number().int().nonnegative().optional(),
          }),
          execute: async (input, options) => {
            signal?.throwIfAborted();
            if (fallback?.execute && input.taskIds.every(id => !id.startsWith(prefix))) return fallback.execute(input, options);
            const selected = [...new Set(input.taskIds)].map(requireTask);
            const done = selected.map(task => task.done);
            if (input.mode === "all" || selected.every(task => task.view.status === "running")) {
              await waitForTasks(input.mode === "all" ? Promise.all(done) : Promise.race(done), signal, input.maxWaitMs);
            }
            const terminal = selected.map(task => task.view).filter(task => task.status !== "running");
            return {
              status: (input.mode === "all" ? terminal.length === selected.length : terminal.length > 0) ? "satisfied" : "pending",
              tasks: terminal,
            };
          },
        }), fallback === undefined ? "read" : "write"),
      };
    },
  } satisfies ShellTaskScope & { tools(fallback?: ToolSet[string]): ToolSet };
}

async function waitForTasks(done: Promise<unknown>, signal?: AbortSignal, maxWaitMs?: number): Promise<void> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([done, new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (maxWaitMs !== undefined) timer = setTimeout(resolve, Math.min(maxWaitMs, 2_147_483_647));
    })]);
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
  }
}

export function createShellTaskScope(options: {
  readonly sessionId: string;
  readonly sessionDataDir: string;
  readonly services: HarnessOrchestrationServices;
}) {
  const { sessionId, sessionDataDir, services } = options;
  const active = new Map<HarnessTaskId, { controller: AbortController; done: Promise<void> }>();

  return {
    async track(completion: Promise<ShellCommandResult>, controller: AbortController): Promise<HarnessTaskId> {
      const task = await services.tasks.reserveTask({ sessionId, kind: "bash", purpose: SHELL_TASK_PURPOSE });
      const { taskId } = task;
      await services.tasks.updateTask({ ...task, status: "running", updatedAt: new Date().toISOString() });
      const done = (async () => {
        const output = await completion;
        // Ledger cancellation owns the terminal state. Do not publish a cancelled command's output.
        if ((await services.tasks.getTask({ sessionId, taskId }))?.status === "cancelled") return;
        const result = await services.results.allocate({ sessionId, sessionDataDir, kind: "bash" });
        await services.results.commit({ sessionId, resultId: result.resultId }, output);
        await services.tasks.updateTaskTerminal({
          sessionId,
          taskId,
          status: output.exitCode === 0 ? "completed" : "failed",
          terminalResultId: result.resultId,
          outputSummary: `Command exited with ${output.exitCode}.`,
        });
        await driveContinuationsForTerminalTask({
          sessionId, taskId, ledger: services.tasks,
          continuations: services.continuations, resumeQueue: services.resumeQueue,
        });
      })().catch(async () => {
        await services.tasks.updateTaskTerminal({
          sessionId, taskId, status: "failed", error: "Could not record the shell command result.",
        });
        await driveContinuationsForTerminalTask({
          sessionId, taskId, ledger: services.tasks,
          continuations: services.continuations, resumeQueue: services.resumeQueue,
        });
      }).finally(() => active.delete(taskId));
      active.set(taskId, { controller, done });
      // A storage failure must be observed even when the command finishes during a model step.
      void done.catch(() => {});
      return taskId;
    },
    async cancel(taskId: HarnessTaskId): Promise<void> {
      const run = active.get(taskId);
      if (run !== undefined) {
        run.controller.abort(new Error(`Shell task ${taskId} cancelled.`));
        await run.done;
      }
    },
    async drain(options?: { readonly cancel?: boolean }): Promise<void> {
      const runs = [...active.values()];
      if (options?.cancel === true) {
        for (const { controller } of runs) controller.abort(new Error("Shell command cancelled because the turn ended."));
      }
      await Promise.all(runs.map(({ done }) => done));
    },
  };
}
