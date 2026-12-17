import { join } from "node:path";
import { findToolReplay, type DurableHarnessEvent, type HarnessToolCallHashInput, type ToolReplay } from "../events/durability.js";
import type { Json } from "../harness-contract-v1/harness.js";
import type { DurableJsonStore } from "../local-host/durable-store.js";
import type { HarnessEvent } from "../types.js";

export type AgentTerminalEvent = Omit<HarnessEvent<"harness.sub_agent.completed">, "sessionId" | "timestamp">;
type Completion = { value: Json; event?: AgentTerminalEvent };
type ToolRecord = { start: DurableHarnessEvent; terminal?: DurableHarnessEvent };
type Entry = { fingerprint: string; position: string; completion?: Completion; projected?: true; toolCalls?: Record<string, ToolRecord> };
type ToolClaim = ToolReplay | { kind: "diverged" };
type State = { entries: Record<string, Entry>; sealed?: true };
type Reservation =
  | { status: "reserved" }
  | { status: "completed"; completion: Completion }
  | { status: "pending" | "diverged" };

export type AgentJournal = {
  reserve(invocation: string, key: string, position: string, fingerprint: string): Promise<Reservation>;
  claimTool(invocation: string, key: string, start: DurableHarnessEvent & { occurrenceId: string }, candidate: HarnessToolCallHashInput): Promise<ToolClaim>;
  finishTool(invocation: string, key: string, terminal: DurableHarnessEvent & { occurrenceId: string }): Promise<void>;
  commit(invocation: string, key: string, completion: Completion): Promise<void>;
  project(invocation: string, key: string, emit: (event: AgentTerminalEvent) => Promise<void>): Promise<void>;
  seal(invocation: string, positions: ReadonlySet<string>): Promise<void>;
};

export function createAgentJournal(store: DurableJsonStore, rootDir: string): AgentJournal {
  function change<T>(invocation: string, fn: (state: State, save: () => Promise<void>) => Promise<T>): Promise<T> {
    if (!/^sha256:[a-f0-9]{64}$/.test(invocation)) throw new Error("Invalid sub-agent journal identity");
    const path = join(rootDir, "sub-agent-journal", invocation.slice(7) + ".json");
    return store.withLock({ kind: "sub-agent-journal", invocation }, async () => {
      const state = await store.readJson<State>(path) ?? { entries: {} };
      return fn(state, async () => {
        if (!store.writeJsonDurable) throw new Error("Sub-agent journal unavailable");
        await store.writeJsonDurable(path, state);
      });
    });
  }

  return {
    reserve(invocation, key, position, fingerprint) {
      return change(invocation, async (state, save) => {
        const existing = state.entries[key];
        if (existing) {
          if (existing.fingerprint !== fingerprint || existing.position !== position) return { status: "diverged" };
          return existing.completion === undefined
            ? { status: "pending" } : { status: "completed", completion: existing.completion };
        }
        if (state.sealed) return { status: "diverged" };
        state.entries[key] = { fingerprint, position };
        await save();
        return { status: "reserved" };
      });
    },
    claimTool(invocation, key, start, candidate) {
      return change(invocation, async (state, save) => {
        const entry = state.entries[key];
        if (!entry || entry.completion) throw new Error("Sub-agent journal reservation was lost");
        const calls = entry.toolCalls ??= {};
        const prior = calls[start.occurrenceId];
        if (prior !== undefined) {
          const events = prior.terminal === undefined ? [prior.start] : [prior.start, prior.terminal];
          const result = findToolReplay(events, candidate, { callId: start.occurrenceId });
          return result.kind === "none" ? { kind: "diverged" } : result;
        }
        calls[start.occurrenceId] = { start };
        await save();
        return { kind: "none" };
      });
    },
    finishTool(invocation, key, terminal) {
      return change(invocation, async (state, save) => {
        const existing = state.entries[key]?.toolCalls?.[terminal.occurrenceId];
        if (existing === undefined || existing.terminal !== undefined) {
          throw new Error("Sub-agent tool reservation was lost");
        }
        existing.terminal = terminal;
        await save();
      });
    },
    commit(invocation, key, completion) {
      return change(invocation, async (state, save) => {
        const entry = state.entries[key];
        if (!entry || entry.completion) throw new Error("Sub-agent journal reservation was lost");
        entry.completion = completion;
        await save();
      });
    },
    project(invocation, key, emit) {
      return change(invocation, async (state, save) => {
        const entry = state.entries[key];
        const event = entry?.completion?.event;
        if (!entry || !event || entry.projected) return;
        await emit(event);
        entry.projected = true;
        await save();
      });
    },
    seal(invocation, positions) {
      return change(invocation, async (state, save) => {
        if (Object.values(state.entries).some(entry => !positions.has(entry.position))) {
          throw new Error("Sub-agent invocation skipped recorded calls");
        }
        if (!state.sealed && Object.keys(state.entries).length > 0) {
          state.sealed = true;
          await save();
        }
      });
    },
  };
}
