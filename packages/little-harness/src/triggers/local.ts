import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { generateHarness } from "../execution/generate-harness.js";
import type { Json } from "../harness-contract-v1/harness.js";
import { createFileDurableStore } from "../local-host/durable-services.js";
import { recordKey } from "../local-host/durable-store.js";
import { fileSessionLog } from "../remote-session/session-log-store.js";
import { nextCronTime, parseCron } from "../schedules/cron.js";
import type { Harness, HarnessSession } from "../types.js";
import { canonicalJson, stableHash } from "../utils/canonical-hash.js";
import { triggerCausedEvent } from "./cause-chain.js";
import { checkContext, readTriggerTools, runTriggerCase, runTriggerCheck } from "./check.js";
import type {
  HarnessTriggerStore, SetTriggerResult, TestTriggerResult, TriggerEvent, TriggerListEntry, TriggerRunRecord, TriggerSpec, TriggerWakeContext,
} from "./contract.js";
import { intervalMs, normalizeTriggerThen, normalizeTriggerWhen, script } from "./definition.js";
import { decideTriggerFire } from "./firing.js";
import { countOwnTrigger, ownTrigger, type OwnTrigger, type OwnTriggerCheck, type OwnTriggerDay } from "./own.js";
import { loadTriggerSource, TriggerSourceError, triggerSourcePath, type DeveloperTrigger, type TriggerSource } from "./source.js";
import { TriggerFileError } from "./source-files.js";
import { failedTriggerTest, setTriggerSchema } from "./tools.js";

type Wake = { id: string; late?: true; count: number; at: string; record?: TriggerRunRecord; failure?: true; continuation?: string;
  event?: Pick<TriggerEvent, "id" | "cause">; uncheckedData?: Json };
type LocalEntry = {
  readonly key: string;
  readonly generation: string;
  readonly owner: string | null;
  readonly spec: TriggerSpec;
  readonly source?: TriggerSource;
  readonly snapshot?: string;
  status: "armed" | "paused" | "pending" | "disarmed" | "failed";
  next?: number;
  approvedAt?: string;
  late?: true;
  state: Json;
  matched?: boolean;
  lastRun?: TriggerRunRecord;
  lastFiredAt?: string;
  fires: number;
  days?: OwnTriggerDay[];
  /** Up to ten checks, newest first. */
  checks?: OwnTriggerCheck[];
  failureReported?: boolean;
  developerRevision?: string;
  active?: Wake;
  pending?: Wake;
  // Local development retains seen IDs for the life of the trigger. Managed event admission is 02c.
  seenEvents?: string[];
};
const isDeveloper = (entry: LocalEntry) => entry.developerRevision !== undefined;
const nextTime = (spec: TriggerSpec, after: number): number | undefined => {
  switch (spec.when.kind) {
    case "at": return Math.max(after, Date.parse(spec.when.at));
    case "cron": return nextCronTime(parseCron(spec.when.cron), new Date(after), spec.when.timezone)?.getTime();
    case "every": {
      const date = new Date(Math.ceil(after + intervalMs(spec.when.every))).getTime();
      return Number.isFinite(date) ? date : undefined;
    }
    case "event": return undefined;
  }
};

function nextInterval(scheduled: number, finished: number, interval: number): number | undefined {
  const elapsed = Math.max(0, finished - scheduled);
  const next = Math.max(finished + 1, Math.ceil(scheduled + (Math.floor(elapsed / interval) + 1) * interval));
  return Number.isFinite(new Date(next).getTime()) ? next : undefined;
}

function project(entry: LocalEntry): TriggerListEntry {
  const { spec, fires, snapshot, lastRun, lastFiredAt } = entry;
  return {
    spec, fires, costUsd: 0, ...(snapshot ? { snapshot } : {}), ...(lastRun ? { lastRun } : {}), ...(lastFiredAt ? { lastFiredAt } : {}),
    ...(entry.status === "failed" ? { status: "failed", reason: "permanent_refusal", message: "The trigger's session or local delivery is unavailable." } : { status: entry.status }),
  };
}

export function localTriggerDatabase(root: string, agentName: string) {
  const store = createFileDurableStore(root);
  const path = join(root, "triggers", recordKey(agentName), "book.json");
  return {
    watch(onChange: () => void): FSWatcher {
      return watch(dirname(path), { persistent: false }, (_event, file) => {
        if (file === null || file === basename(path)) onChange();
      });
    },
    read: async () => await store.readJson<LocalEntry[]>(path) ?? [],
    change: <T>(update: (entries: LocalEntry[]) => T) => store.withLock(path, async () => {
      const entries = await store.readJson<LocalEntry[]>(path) ?? [];
      const result = update(entries);
      // A small local book is rewritten even on quiet checks. Managed books have their own store.
      await (store.writeJsonDurable ?? store.writeJson)(path, entries);
      return result;
    }),
    log: (id: string) => fileSessionLog({ path: join(root, "triggers", recordKey(agentName), "runs", recordKey(id) + ".ndjson") }),
    dispatch: <T>(id: string, fn: () => Promise<T>) => store.withLock([path, "wake", id], fn),
  };
}

/** Approval is a decision on an exact pending entry. Only its owning local runtime can start it. */
export async function decideLocalTriggerApproval(
  database: ReturnType<typeof localTriggerDatabase>,
  owner: string,
  id: string,
  decision: "approve" | "decline",
): Promise<boolean> {
  return database.change(entries => {
    const index = entries.findIndex(entry => entry.owner === owner && entry.developerRevision === undefined && entry.spec.id === id && entry.status === "pending");
    const entry = entries[index];
    if (!entry) return false;
    if (decision === "decline") entries.splice(index, 1);
    else entry.approvedAt ??= new Date().toISOString();
    return true;
  });
}

export function createLocalTriggerRuntime(input: {
  harness: Harness<any, any>;
  agentDir: string;
  agentName: string;
  dataDir: string;
  developer: readonly DeveloperTrigger[];
  log(message: string): void;
  agentAuthored: boolean;
  emitting?: boolean;
}) {
  const { harness, agentDir } = input;
  const db = localTriggerDatabase(input.dataDir, input.agentName);
  const checking = new Set<string>();
  const events = new Map<string, Promise<void>>();
  const delivering = new Set<string>();
  const tasks = new Set<Promise<unknown>>();
  const abort = new AbortController();
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  let revisingAlarm: Promise<void> = Promise.resolve();
  const enabled = (entry: LocalEntry) => entry.owner === null ||
    (input.agentAuthored && (isDeveloper(entry) || harness.config.triggers !== undefined));
  const triggerRef = (entry: LocalEntry) => recordKey([
    input.agentName, "local", [isDeveloper(entry) ? "developer" : "session", entry.owner], entry.spec.id,
  ]);
  const timestamp = () => new Date().toISOString();

  function track(work: Promise<unknown>) {
    const tracked = work.catch(() => input.log("[trigger] Local trigger work could not finish.")).finally(() => tasks.delete(tracked));
    tasks.add(tracked);
  }

  function alarm() {
    const refresh = revisingAlarm.then(async () => {
      clearTimeout(timer);
      if (!active) return;
      const entries = await db.read();
      if (!active) return;
      let due = Infinity;
      for (const entry of entries) {
        if (!enabled(entry)) continue;
        if (!checking.has(entry.key)) {
          if (entry.status === "armed" && entry.next !== undefined) due = Math.min(due, entry.next);
          if (entry.status === "pending" && entry.approvedAt !== undefined) due = Date.now();
        }
        if (!delivering.has(entry.key) && entry.active && !entry.active.continuation) due = Date.now();
      }
      if (Number.isFinite(due)) {
        timer = setTimeout(() => track(tick()), Math.min(2_147_483_647, Math.max(0, due - Date.now())));
        timer.unref();
      }
    });
    revisingAlarm = refresh.catch(() => input.log("[trigger] Could not update the local trigger alarm."));
    return revisingAlarm;
  }

  function checker(session: HarnessSession, signal: AbortSignal, beforeInvocation?: () => Promise<void>) {
    // Turn hooks and execution registries can narrow authorization. The local timer has no
    // trusted policy for re-creating those capabilities and cannot call their tools.
    const unavailable = harness.config.turnOptions !== undefined || harness.config.executionRegistry !== undefined
      ? "This local host cannot establish a read-tool scope when turnOptions or executionRegistry supplies per-turn policy."
      : undefined;
    return readTriggerTools(unavailable ? {} : harness.config.tools, {
      session, files: session.files, artifacts: session.artifacts, abortSignal: signal,
      ...(beforeInvocation ? { beforeInvocation } : {}),
    }, unavailable);
  }

  function storeFor(session: HarnessSession, signal: AbortSignal): HarnessTriggerStore {
    const owner = session.id;
    const load = async (value: string) => {
      const source = triggerSourcePath(value, agentDir, session.dataDir === undefined ? undefined : {
        dataDir: input.dataDir, persistent: join(session.dataDir, "persistent"),
      });
      return loadTriggerSource(agentDir, source.entry, source.read);
    };
    return {
      async set(raw): Promise<SetTriggerResult> {
        const parsed = setTriggerSchema.safeParse(raw);
        if (!active || signal.aborted || !harness.config.triggers || !parsed.success) {
          return { status: "refused", reason: "invalid", message: "Trigger changes are unavailable for this session or input." };
        }
        const { id, script: path, args, fire, once, description } = parsed.data;
        let spec: TriggerSpec;
        try {
          const then = normalizeTriggerThen(parsed.data.then);
          if (then.session !== undefined && then.session !== "here" && then.session !== "new" && then.session !== owner) {
            return { status: "refused", reason: "invalid", message: "A local agent can wake its own session or request a new one." };
          }
          spec = {
            id, when: normalizeTriggerWhen(parsed.data.when), then: { ...then, session: then.session ?? "here" },
            ...(path === undefined ? {} : { check: script(path, args) }),
            ...(fire === undefined ? {} : { fire }), ...(once === undefined ? {} : { once }),
            ...(description === undefined ? {} : { description }),
          };
        } catch { return { status: "refused", reason: "invalid", message: "Invalid trigger timing or action." }; }

        let source: TriggerSource | undefined;
        let first: TriggerRunRecord | undefined;
        let state: Json = null;
        try { if (path !== undefined) source = await load(path); }
        catch (error) {
          if (error instanceof TriggerSourceError && error.diagnostics) return { status: "refused", reason: "type_error", message: error.message, details: error.diagnostics };
          return { status: "refused", reason: "script_not_found", message: error instanceof TriggerSourceError || error instanceof TriggerFileError ? error.message : "Could not read the requested check script." };
        }
        const context = checkContext(id, timestamp(), args === undefined ? {} : { args });
        for (const saved of source?.cases ?? []) {
          const result = await runTriggerCase(source!, saved, context, signal);
          if (!result.passed) return {
            status: "refused", reason: "case_failed", message: `Saved case '${saved.name}' failed.`,
            details: JSON.parse(JSON.stringify({ name: saved.name, expected: saved.expect, actual: result.record.result, state: result.state, error: result.record.error })),
          };
        }
        const needsApproval = harness.config.triggers.approval === "ask";
        if (source && spec.when.kind !== "event" && !needsApproval) {
          const result = await runTriggerCheck(source.program, context, checker(session, signal), signal);
          first = result.record;
          if (first.status !== "ok") return { status: "refused", reason: "first_run_failed", message: first.error?.message ?? "The first check failed." };
          state = result.state;
        }
        const next = needsApproval ? undefined : nextTime(spec, Date.now());
        const key = recordKey([owner, id]);
        const snapshot = source?.program.hash;
        const entry: LocalEntry = {
          key, generation: randomUUID(), owner, spec, state, fires: 0, status: needsApproval ? "pending" : "armed",
          ...(next === undefined ? {} : { next }),
          ...(source === undefined ? {} : { source }),
          ...(snapshot === undefined ? {} : { snapshot }),
          ...(first === undefined ? {} : { lastRun: first, matched: first.result!.fire,
            ...countOwnTrigger({}, { record: first, fired: false, now: Date.now() }) }),
        };
        const committed = await db.change(entries => {
          if (!active || signal.aborted) return false;
          const previous = entries.findIndex(item => item.key === key);
          if (previous >= 0) entries[previous] = entry;
          else entries.push(entry);
          return true;
        });
        if (!committed) return { status: "refused", reason: "invalid", message: "This trigger invocation closed before arming." };
        await alarm();
        if (needsApproval) return { status: "pending", id, reason: "owner_approval" };
        return {
          status: "armed", id, cases: { passed: source?.cases.length ?? 0 },
          ...(snapshot === undefined ? {} : { snapshot }), ...(first === undefined ? {} : { first }),
          ...(next === undefined ? {} : { next: new Date(next).toISOString() }),
        };
      },
      async test(request, selected): Promise<TestTriggerResult> {
        let source;
        try { source = await load(request.script); }
        catch (error) {
          const detail = error instanceof TriggerSourceError || error instanceof TriggerFileError ? error.message : "Could not read the requested check script.";
          return failedTriggerTest(detail, error instanceof TriggerSourceError && (error.diagnostics || error.invalid) ? "invalid" : "script_not_found", request.state);
        }
        const context = checkContext("test", timestamp(), request);
        if (selected.kind === "live") return asTest(await runTriggerCheck(source.program, context, checker(session, signal), signal));
        const saved = selected.kind === "recorded" ? selected.case : source.cases.find(item => item.name === selected.name);
        if (!saved) return failedTriggerTest("No saved case has that name.", "invalid", request.state);
        return asTest(await runTriggerCase(source, saved, context, signal));
      },
      async list() {
        return Promise.all((await db.read()).filter(item => item.owner === owner && item.developerRevision === undefined).map(async item => {
          const listed = project(item);
          if (!item.snapshot || !item.spec.check || !("path" in item.spec.check)) return listed;
          const latest = await load(item.spec.check.path).catch(() => undefined);
          return { ...listed, scriptChanged: latest?.program.hash !== item.snapshot };
        }));
      },
      async remove(id) {
        const removed = await db.change(entries => {
          if (!active || signal.aborted) return false;
          const index = entries.findIndex(item => item.owner === owner && item.developerRevision === undefined && item.spec.id === id);
          if (index < 0) return false;
          entries.splice(index, 1);
          return true;
        });
        await alarm();
        return { removed };
      },
    };
  }

  async function applyApproval(entry: LocalEntry) {
    if (entry.owner === null || entry.approvedAt === undefined) return;
    const session = await harness.sessions.get(entry.owner);
    if (!session) {
      await db.change(entries => {
        const current = entries.find(item => item.generation === entry.generation && item.status === "pending");
        if (current) current.status = "failed";
      });
      return;
    }
    const context = checkContext(entry.spec.id, timestamp(), {
      ...(entry.spec.check && "args" in entry.spec.check && entry.spec.check.args !== undefined ? { args: entry.spec.check.args } : {}),
    });
    const scope = checker(session, abort.signal, async () => {
      if (!active || !(await db.read()).some(item => item.generation === entry.generation &&
          item.status === "pending" && item.approvedAt === entry.approvedAt)) {
        throw new Error("Trigger approval is no longer current.");
      }
    });
    const checked = entry.source && entry.spec.when.kind !== "event"
      ? await runTriggerCheck(entry.source.program, context, scope, abort.signal)
      : undefined;
    if (!active) return;
    await db.change(entries => {
      const current = entries.find(item => item.generation === entry.generation && item.status === "pending" && item.approvedAt === entry.approvedAt);
      if (!current) return;
      delete current.approvedAt;
      if (checked) {
        current.state = checked.state;
        current.lastRun = checked.record;
        Object.assign(current, countOwnTrigger(current, { record: checked.record, fired: false, now: Date.now() }));
        if (checked.record.result) current.matched = checked.record.result.fire;
      }
      if (checked?.record.status === "failed") {
        current.status = "disarmed";
        return;
      }
      current.status = "armed";
      const next = nextTime(current.spec, Date.now());
      if (next !== undefined) current.next = next;
      if (current.spec.when.kind === "at" && Date.parse(current.spec.when.at) < Date.parse(entry.approvedAt!)) current.late = true;
    });
  }

  async function tick() {
    const now = Date.now();
    for (const entry of await db.read()) {
      if (!active) return;
      if (!enabled(entry)) continue;
      if (entry.active && !entry.active.continuation && !delivering.has(entry.key)) startDelivery(entry);
      if (checking.has(entry.key)) continue;
      const work = entry.status === "pending" && entry.approvedAt !== undefined ? applyApproval(entry)
        : entry.status === "armed" && entry.next !== undefined && entry.next <= now ? check(entry, now) : undefined;
      if (work) {
        checking.add(entry.key);
        track(work.finally(() => { checking.delete(entry.key); return alarm(); }));
      }
    }
    await alarm();
  }

  async function check(entry: LocalEntry, now: number, event?: TriggerEvent) {
    const { spec, source } = entry;
    const at = new Date(now).toISOString();
    const session = entry.owner === null
      ? await harness.sessions.getOrCreate({ id: `trigger:${spec.id}` })
      : await harness.sessions.get(entry.owner);
    if (!session) {
      if (entry.owner === null) return;
      await db.change(entries => {
        const item = entries.find(item => item.generation === entry.generation);
        if (!item) return;
        if (isDeveloper(item)) entries.splice(entries.indexOf(item), 1);
        else { item.status = "failed"; delete item.active; delete item.pending; }
      });
      return;
    }
    const base = checkContext(spec.id, at, {
      ...(spec.check && "args" in spec.check && spec.check.args !== undefined ? { args: spec.check.args } : {}),
      state: entry.state, ...(event ? { event } : {}),
    });
    const scope = checker(session, abort.signal, async () => {
      if (!active || !(await db.read()).some(item => item.generation === entry.generation && item.status === "armed")) {
        throw new Error("Trigger is no longer armed.");
      }
    });
    const result = source && await runTriggerCheck(source.program, {
      ...base, trigger: { id: spec.id, fires: entry.fires, ...(entry.lastRun ? { lastCheckedAt: entry.lastRun.at } : {}),
        ...(entry.lastFiredAt ? { lastFiredAt: entry.lastFiredAt } : {}) },
    }, scope, abort.signal);
    if (!active) return;
    await db.change(entries => {
      const item = entries.find(item => item.generation === entry.generation);
      if (!item || item.status !== "armed" || item.next !== entry.next || (event && item.seenEvents?.includes(event.id))) return;
      if (event) (item.seenEvents ??= []).push(event.id);
      if (spec.when.kind === "at") delete item.next;
      else if (!event) {
        const finished = Date.now();
        const next = spec.when.kind === "every" && item.next !== undefined
          ? nextInterval(item.next, finished, intervalMs(spec.when.every))
          : nextTime(spec, finished);
        if (next === undefined) delete item.next;
        else item.next = next;
      }
      const record = result ? result.record : undefined;
      const failure = record?.status === "failed";
      const decision = decideTriggerFire({
        when: spec.when.kind, armed: true, wake: item.active ? "in_flight" : "idle", queue: "available",
        check: !record ? "unchecked" : failure ? "failed" : record.result?.fire ? "matched" : "unmatched",
        ...(spec.fire === undefined ? {} : { fire: spec.fire }),
        ...(spec.once === undefined ? {} : { once: spec.once }),
        ...(item.matched === undefined ? {} : { lastMatched: item.matched }),
      });
      const notifyFailure = failure && item.developerRevision === undefined && !item.failureReported;
      if (record) {
        item.lastRun = { ...record, fired: decision.action !== "nothing" };
        item.state = result!.state;
        item.failureReported = failure;
      }
      if (decision.lastMatched !== undefined) item.matched = decision.lastMatched;
      if (decision.action !== "nothing") { item.lastFiredAt = at; item.fires++; }
      Object.assign(item, countOwnTrigger(item, { record, fired: decision.action !== "nothing", now }));
      if (notifyFailure || decision.action !== "nothing") {
        const wake: Wake = {
          id: item.pending?.id ?? randomUUID(), at, count: (item.pending?.count ?? 0) + 1,
          ...(item.lastRun ? { record: item.lastRun } : {}), ...(notifyFailure ? { failure: true } : {}),
          ...(item.late ? { late: true } : {}),
          ...(event ? {
            event: { id: event.id, cause: [...new Set([...(item.pending?.event?.cause ?? []), ...event.cause, triggerRef(item)])] },
            ...(!record ? { uncheckedData: event.data } : {}),
          } : {}),
        };
        if (item.active) item.pending = wake;
        else item.active = wake;
      }
      if (decision.disarm || spec.when.kind === "at") { item.status = "disarmed"; delete item.next; }
    });
  }

  function bindHarness(sessionId: string | undefined, signal: AbortSignal, queueIfBusy = false,
    origin?: { session?: string; cause: readonly string[] }): Harness {
    const host = harness.config.host;
    return {
      ...harness,
      config: { ...harness.config, host: {
        ...host,
        runExclusive(session, options, run) {
          return host.runExclusive(session, queueIfBusy ? { ...options, queueIfBusy: true } : options, run);
        },
        async prepareTurn(options) {
          const prepared = await host.prepareTurn(options);
          if (!input.agentAuthored || options.session.id !== sessionId || options.extraBody !== undefined) return prepared;
          let live = true;
          return { ...prepared,
            ...(prepared.triggerStore || !harness.config.triggers || (origin && origin.session !== sessionId)
              ? {} : { triggerStore: storeFor(options.session, signal) }),
            ...(!input.emitting || prepared.emitTriggerEvent ? {} : {
              async emitTriggerEvent(name, data, occurrenceKey) {
                signal.throwIfAborted();
                if (!active || !live) throw new Error("The emitting run is closed.");
                if (typeof name !== "string" || name.length === 0) throw new Error("An event name must be a nonempty string.");
                const owner = origin ? origin.session : sessionId;
                const id = occurrenceKey === undefined ? randomUUID() : recordKey(["workflow-event", owner, occurrenceKey]);
                await runtime.event({ id, name, data: z.json().parse(data), at: timestamp(), from: "agent", cause: origin?.cause ?? [] },
                  owner);
              },
              async dispose() { live = false; await prepared.dispose?.(); },
            }),
          };
        },
      } },
    };
  }

  function startDelivery(entry: LocalEntry) {
    const wake = entry.active!;
    delivering.add(entry.key);
    track(db.dispatch(wake.id, async () => {
      const current = async () => (await db.read()).find(item => item.generation === entry.generation && item.active?.id === wake.id);
      if (!active || !(await current())) return;
      const then = normalizeTriggerThen(entry.spec.then);
      const parent = entry.owner ?? `trigger:${entry.spec.id}`;
      const session = isDeveloper(entry) && entry.spec.when.kind === "event" ? parent
        : then.session === "new" ? `trigger-wake:${wake.id}` : then.session === "here" || then.session === undefined ? parent : then.session;
      const owningSession = entry.owner === null ? undefined : await harness.sessions.get(parent);
      if (entry.owner !== null && owningSession === undefined) {
        await db.change(entries => {
          const item = entries.find(item => item.generation === entry.generation);
          if (!item) return;
          if (isDeveloper(item)) entries.splice(entries.indexOf(item), 1);
          else { item.status = "failed"; delete item.active; delete item.pending; }
        });
        return;
      }
      const prompt = wake.failure ? "This trigger check failed. Fix and set it again, or remove it." : then.prompt;
      const record = wake.record;
      const data = record ? record.result?.data : wake.uncheckedData;
      const wakeContext: TriggerWakeContext = {
        trigger: entry.spec.id, firedAt: wake.at, count: wake.count, ...(wake.late ? { late: true } : {}),
        ...(wake.failure && record?.error ? { error: record.error, logs: record.logs } : {}),
        ...(data === undefined ? {} : { data }),
      };
      let continuation: string | undefined;
      try {
        const log = isDeveloper(entry) && owningSession?.dataDir !== undefined
          ? fileSessionLog({ path: join(owningSession.dataDir, "triggers", recordKey(input.agentName), recordKey(wake.id) + ".ndjson") })
          : db.log(wake.id);
        const result = await generateHarness({
          harness: bindHarness(session, abort.signal, true, {
            ...(entry.owner === null ? {} : { session: parent }), cause: wake.event?.cause ?? [triggerRef(entry)],
          }),
          session, runId: wake.id, sessionLog: log, abortSignal: abort.signal,
          beforeInvocation: async () => { if (!active || !(await current())) throw new Error("Trigger wake no longer authorized."); },
          prompt: prompt + "\n\n```json\n" + canonicalJson(wakeContext) + "\n```",
          ...(wake.record ? { triggerRun: wake.record } : {}),
          trigger: { kind: "trigger", source: entry.spec.id, ...wakeContext,
            ...(wake.event ? { eventId: wake.event.id } : {}),
            ...(entry.spec.description === undefined ? {} : { label: entry.spec.description }) },
        });
        if (result.status === "parked") continuation = result.continuationId;
      } catch {
        if (!active) return; // Continue the recorded wake on the next start.
        input.log(`[trigger] Turn for '${entry.spec.id}' failed.`);
      }
      await db.change(entries => {
        const item = entries.find(item => item.generation === entry.generation && item.active?.id === wake.id);
        if (!item) return;
        if (continuation && item.active) item.active.continuation = continuation;
        else finishDelivery(item);
      });
    }).finally(() => { delivering.delete(entry.key); return alarm(); }));
  }

  function finishDelivery(entry: LocalEntry) {
    if (entry.pending) entry.active = entry.pending;
    else delete entry.active;
    delete entry.pending;
  }

  const runtime = {
    async start() {
      const definitions = await db.read();
      const replacements = new Map<string, LocalEntry>();
      for (const def of input.developer) {
        const key = recordKey([null, def.spec.id]);
        const revision = stableHash({ spec: def.spec, snapshot: def.manifest.check?.snapshot, cases: def.source?.cases });
        if (definitions.some(entry => entry.key === key && entry.developerRevision === revision)) continue;
        let failure: TriggerRunRecord | undefined;
        if (def.source) {
          for (const saved of def.source.cases) {
            const result = await runTriggerCase(def.source, saved, checkContext(def.spec.id, timestamp()));
            if (result.passed) continue;
            failure = {
              ...result.record, status: "failed",
              error: result.record.error ?? { reason: "invalid_result", message: `Saved case '${saved.name}' failed.` },
            };
            input.log(`[trigger] '${def.spec.id}' has a failing saved case.`);
            break;
          }
        }
        if (def.python) input.log(`[trigger] '${def.spec.id}' requires the Python machine runner (02d).`);
        const next = def.python || failure ? undefined : nextTime(def.spec, Date.now());
        replacements.set(key, {
          key, generation: randomUUID(), owner: null, spec: def.spec, state: null, fires: 0, developerRevision: revision,
          status: def.python || failure ? "disarmed" : "armed",
          ...(failure ? { lastRun: failure } : {}),
          ...(def.source ? { source: def.source } : {}),
          ...(def.manifest.check ? { snapshot: def.manifest.check.snapshot } : {}), ...(next === undefined ? {} : { next }),
        });
      }
      const current = new Map(input.developer.map(({ spec }) => [spec.id,
        replacements.get(recordKey([null, spec.id]))?.developerRevision ??
          definitions.find(entry => entry.owner === null && entry.spec.id === spec.id)?.developerRevision]));
      const missingOwners = new Set<string>();
      for (const owner of new Set(definitions.flatMap(entry => entry.owner !== null && isDeveloper(entry) ? [entry.owner] : []))) {
        if (!(await harness.sessions.get(owner))) missingOwners.add(owner);
      }
      await db.change(entries => {
        for (let i = entries.length - 1; i >= 0; i--) {
          const item = entries[i]!;
          if ((item.owner === null || isDeveloper(item)) &&
              (!current.has(item.spec.id) || current.get(item.spec.id) !== item.developerRevision ||
                item.owner !== null && missingOwners.has(item.owner))) entries.splice(i, 1);
        }
        for (const [key, entry] of replacements) {
          const index = entries.findIndex(item => item.key === key);
          if (index < 0) entries.push(entry);
          else if (entries[index]?.developerRevision !== entry.developerRevision) entries[index] = entry;
        }
      });
      watcher = db.watch(() => { void alarm(); });
      active = true;
      watcher.on("error", () => input.log("[trigger] Could not watch local approvals."));
      await alarm();
    },
    bind: bindHarness,
    /**
     * The triggers of one person: those of the sessions `<user>` and `<user>.<chat>`. A local trigger belongs to one
     * chat, so the id names both, `<trigger>.<chat>`, and can only ever reach a session of the same person.
     */
    own(user: string) {
      const enabled = input.agentAuthored && harness.config.triggers !== undefined;
      const mine = (entry: LocalEntry) => enabled && !isDeveloper(entry) && (entry.owner === user || entry.owner?.startsWith(`${user}.`));
      const idOf = (entry: LocalEntry) => entry.spec.id + entry.owner!.slice(user.length);
      const shown = (entry: LocalEntry) => ownTrigger(idOf(entry), entry.owner!.slice(user.length + 1) || user, entry);
      const view = (entry: LocalEntry | undefined) => entry && { ...shown(entry), checks: entry.checks ?? [] };
      const find = (entries: readonly LocalEntry[], id: string) => entries.find(entry => mine(entry) && idOf(entry) === id);
      return {
        async list(): Promise<{ enabled: boolean; triggers: OwnTrigger[]; nextCursor: null }> {
          const triggers = (await db.read()).filter(mine).map(shown);
          return { enabled, triggers: triggers.sort((a, b) => a.id < b.id ? -1 : 1), nextCursor: null };
        },
        get: async (id: string) => view(find(await db.read(), id)),
        /** `undefined` when there is no such trigger, `false` when it is neither armed nor paused. */
        async control(id: string, action: "pause" | "resume") {
          const changed = await db.change(entries => {
            const entry = find(entries, id);
            if (!entry) return undefined;
            const wanted = action === "pause" ? "paused" : "armed";
            if (entry.status === wanted) return view(entry);
            if (entry.status !== (action === "pause" ? "armed" : "paused")) return false;
            entry.status = wanted;
            const next = action === "pause" ? undefined : nextTime(entry.spec, Date.now());
            if (next === undefined) delete entry.next;
            else entry.next = next;
            return view(entry);
          });
          await alarm();
          return changed;
        },
        async remove(id: string) {
          const removed = await db.change(entries => {
            const entry = find(entries, id);
            if (entry) entries.splice(entries.indexOf(entry), 1);
            return entry !== undefined;
          });
          await alarm();
          return removed;
        },
      };
    },
    async event(event: TriggerEvent, sessionId?: string) {
      if (!active) return;
      if (sessionId !== undefined && !input.agentAuthored) return;
      if (sessionId !== undefined && !(await harness.sessions.get(sessionId))) {
        await db.change(entries => {
          for (let i = entries.length - 1; i >= 0; i--) {
            const item = entries[i]!;
            if (item.owner === sessionId && isDeveloper(item)) entries.splice(i, 1);
          }
        });
        return;
      }
      const matches = (item: LocalEntry) => item.spec.when.kind === "event" && item.spec.when.event === event.name;
      const entries = sessionId === undefined ? await db.read() : await db.change(book => {
        for (const definition of book.filter(item => item.owner === null && matches(item) && (item.status === "armed" || item.fires > 0))) {
          const key = recordKey(["developer", sessionId, definition.spec.id]);
          if (book.some(item => item.key === key)) continue;
          const { spec, source, snapshot, developerRevision } = definition;
          const scoped: LocalEntry = { key, owner: sessionId, spec, generation: randomUUID(), status: "armed", state: null, fires: 0,
            ...(source === undefined ? {} : { source }), ...(snapshot === undefined ? {} : { snapshot }),
            ...(developerRevision === undefined ? {} : { developerRevision }) };
          if (!triggerCausedEvent(triggerRef(scoped), event.cause)) book.push(scoped);
        }
        return book;
      });
      for (const item of entries) {
        if (!enabled(item) || item.status !== "armed" || !matches(item) || item.owner !== (sessionId ?? null) ||
            triggerCausedEvent(triggerRef(item), event.cause)) continue;
        const previous = events.get(item.key) ?? Promise.resolve();
        const work = previous.catch(() => {}).then(async () => {
          if (!active) return;
          const entry = (await db.read()).find(entry => entry.generation === item.generation);
          if (entry?.status === "armed" && !entry.seenEvents?.includes(event.id)) {
            await check(entry, Date.now(), event);
          }
        }).finally(() => {
          if (events.get(item.key) === work) events.delete(item.key);
          return alarm();
        });
        events.set(item.key, work);
        track(work);
      }
    },
    async continuation(id: string, next?: string) {
      const book = await db.read();
      if (!book.some(item => item.active?.continuation === id)) return;
      await db.change(entries => {
        const entry = entries.find(item => item.active?.continuation === id);
        if (!entry?.active) return;
        if (next) entry.active.continuation = next;
        else finishDelivery(entry);
      });
      await alarm();
    },
    async close() {
      active = false;
      watcher?.close();
      abort.abort();
      clearTimeout(timer);
      await Promise.allSettled([...tasks]);
    },
  };
  return runtime;
}

function asTest(result: Awaited<ReturnType<typeof runTriggerCheck>>): TestTriggerResult {
  return { record: result.record, state: result.state, case: result.case === null ? null : JSON.parse(JSON.stringify(result.case)) };
}
