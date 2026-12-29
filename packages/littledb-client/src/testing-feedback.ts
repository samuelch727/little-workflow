import {
  FeedbackRequestSchema, type FeedbackRequest, type FeedbackResult, type FeedbackSelection,
  type FeedbackAnchor, type ScoreInput, type TraceInput, type SpanInput,
} from "./contract.js";
import { sha256Hex } from "./util.js";

/** A deliberately small fake: exact string-leaf matches only, without the engine's lifecycle. */
function testFeedbackSelection(selection: FeedbackSelection | undefined, output: unknown): FeedbackResult["selection"] {
  if (selection?.quote === undefined) return undefined;
  const quote = selection.quote;
  let target = output;
  if (selection.path !== undefined && selection.path !== "") {
    for (const token of selection.path.slice(1).split("/")) {
      const key = token.replace(/~1/gu, "/").replace(/~0/gu, "~");
      target = target !== null && typeof target === "object" && Object.hasOwn(target, key)
        ? (target as Record<string, unknown>)[key]
        : undefined;
    }
  }
  function find(value: unknown, path: string): FeedbackResult["selection"] {
    if (typeof value === "string") {
      const start = value.indexOf(quote);
      return start < 0 ? undefined : { anchor: { status: "exact", start, end: start + quote.length, path } };
    }
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const found = find(child, `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }
  return find(target, selection.path ?? "") ?? { anchor: { status: "not_found" } };
}

/** Ingested scores and the additional detail kept for user feedback in memory. */
export type TestScore = ScoreInput & {
  readonly feedbackId?: string;
  readonly author?: string;
  readonly survey?: string;
  readonly selection?: FeedbackSelection;
  readonly anchor?: FeedbackAnchor;
  readonly tags?: string[];
  readonly expected?: string;
  readonly role?: string;
};

/** What a report says, as LittleDB's fence compares it: not where it lands, `at` or `metadata`. */
function feedbackDigest(body: FeedbackRequest): string {
  const comment = body.comment?.trim();
  return sha256Hex(JSON.stringify([
    body.name, body.thumbs, body.rating, body.answers, comment === "" ? undefined : comment, body.survey, body.userId, body.spanId,
    body.selection, body.tags, body.expected, body.role, body.action,
  ]));
}

/** One score per answer, with only the public summary returned to the sender. */
function feedbackScores(body: FeedbackRequest, traceId: string, nextId: () => string) {
  const rows: Array<Pick<ScoreInput, "name" | "value" | "label" | "comment" | "metadata">> = [];
  const comment = body.comment?.trim() || undefined;
  const scaleScore = (name: string, raw: number, scale: number, note?: string) => {
    rows.push({
      name, value: (raw - 1) / (scale - 1), metadata: { kind: "scale", raw, scale, min: 1 },
      ...(note === undefined ? {} : { comment: note }),
    });
  };
  if (body.thumbs !== undefined) {
    rows.push({
      name: body.name?.trim() ?? "thumbs", value: body.thumbs === "up" ? 1 : 0, label: body.thumbs,
      metadata: { kind: "binary" }, ...(comment === undefined ? {} : { comment }),
    });
  }
  if (body.rating !== undefined) {
    const name = body.thumbs === undefined ? body.name?.trim() ?? "rating" : "rating";
    scaleScore(name, body.rating.value, body.rating.scale ?? 5, body.thumbs === undefined ? comment : undefined);
  }
  for (const answer of body.answers ?? []) {
    const name = answer.question.trim();
    if ("choice" in answer) rows.push({ name, label: answer.choice.trim(), metadata: { kind: "choice" } });
    else if ("text" in answer) {
      const text = answer.text.trim();
      if (text) rows.push({ name, label: "text", comment: text, metadata: { kind: "text" } });
    } else if (typeof answer.value === "boolean") {
      rows.push({ name, value: answer.value ? 1 : 0, label: answer.value ? "yes" : "no", metadata: { kind: "binary" } });
    } else scaleScore(name, answer.value, answer.scale);
  }
  if (comment !== undefined && body.thumbs === undefined && body.rating === undefined) {
    rows.push({ name: "comment", label: "comment", comment, metadata: { kind: "comment" } });
  }
  if (body.action !== undefined) {
    rows.push({ name: "action", label: body.action, metadata: { kind: "action", ...(body.traceId === undefined ? { about: "session" } : {}) } });
  }
  const prefix = body.id === undefined ? undefined : `fbk_${sha256Hex(body.id).slice(0, 24)}_`;
  return rows.map((row) => ({
    ...row,
    id: prefix === undefined ? nextId() : (prefix + row.name).slice(0, 200),
    source: "user" as const,
    traceId,
    ...(body.spanId === undefined ? {} : { spanId: body.spanId }),
    ...(body.id === undefined ? {} : { feedbackId: body.id }),
    ...(body.userId === undefined ? {} : { author: body.userId }),
    ...(body.survey === undefined ? {} : { survey: body.survey.trim() }),
    ...(body.selection === undefined ? {} : { selection: body.selection }),
    ...(body.tags === undefined ? {} : { tags: body.tags }),
    ...(body.expected === undefined ? {} : { expected: body.expected }),
    ...(body.role === undefined ? {} : { role: body.role }),
    metadata: {
      ...(body.action === undefined ? body.metadata : body.metadata && { data: body.metadata }),
      ...row.metadata,
      ...(body.userId === undefined ? {} : { userId: body.userId }),
      ...(body.id === undefined ? {} : { feedbackId: body.id }),
      ...(body.survey === undefined ? {} : { survey: body.survey.trim() }),
    },
  }));
}

/** Shared by the public testing client and the package's fake transport. */
export function createTestFeedbackStore(
  traces: ReadonlyMap<string, TraceInput>, spans: ReadonlyMap<string, SpanInput>, scores: Map<string, TestScore>,
) {
  const revisions = new Map<string,
    | { revision: number; retracted: false; digest: string; answer: FeedbackResult }
    | { revision: number; retracted: true }
  >();
  let counter = 0;
  const json = (status: number, body: unknown) => ({ status, body });
  const error = (status: number, code: string, message: string) => json(status, { error: { code, message } });

  /**
   * Session feedback belongs to the latest root turn, even if a child or older batch arrived last.
   * Two people's chats can have the same id: the one of `userId` comes first.
   */
  function latestTrace(sessionId: string | undefined, userId: string | undefined) {
    let latest: string | undefined;
    let time = -Infinity;
    const users = usersOf(sessionId);
    for (const trace of traces.values()) {
      if (trace.sessionId !== sessionId) continue;
      if (userId !== undefined && users.has(userId) && trace.userId !== userId) continue;
      if (trace.parentTraceId !== undefined && traces.get(trace.parentTraceId)?.sessionId === sessionId) continue;
      const start = typeof trace.startTime === "number" ? trace.startTime : Date.parse(trace.startTime);
      if (latest === undefined || start > time || (start === time && trace.id > latest)) {
        latest = trace.id;
        time = start;
      }
    }
    return latest;
  }

  function usersOf(sessionId: string | undefined) {
    return new Set([...traces.values()].flatMap((trace) => trace.sessionId === sessionId && trace.userId !== undefined ? [trace.userId] : []));
  }

  function remove(id: string) {
    let removed = 0;
    for (const [key, row] of scores) {
      if (row.feedbackId === id) {
        scores.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function route(method: string, path: string, body: unknown) {
    if (method === "POST" && path === "/v1/feedback") {
      const parsed = FeedbackRequestSchema.safeParse(body);
      if (!parsed.success) return error(400, "bad_request", parsed.error.message);
      const input = parsed.data;
      const traceId = input.traceId ?? latestTrace(input.sessionId, input.userId);
      if (input.id !== undefined) {
        const fence = revisions.get(input.id);
        if (fence !== undefined) {
          if (input.revision === undefined || input.revision < fence.revision || (input.revision === fence.revision && fence.retracted)) {
            return json(200, { traceId: traceId ?? "", scores: [], stale: true, revision: fence.revision });
          }
          if (input.revision === fence.revision) {
            if (!fence.retracted && fence.digest === feedbackDigest(input)) return json(201, fence.answer);
            return error(409, "revision_conflict", "This revision of the feedback was already applied with different answers.");
          }
        }
      }
      if (traceId === undefined) return error(404, "not_found", "That session has no trace yet.");
      if (input.action !== undefined && input.traceId === undefined) {
        const users = usersOf(input.sessionId);
        if (users.size > 1 && (input.userId === undefined || !users.has(input.userId))) {
          return error(422, "session_ambiguous", "Several people have a chat with this sessionId. Send the userId of the chat's owner, or a traceId.");
        }
      }
      if (input.traceId !== undefined && input.sessionId !== undefined) {
        const trace = traces.get(traceId);
        if (!trace) return error(404, "not_found", "Trace not found.");
        if (trace.sessionId !== input.sessionId) return error(422, "trace_session_mismatch", "The trace does not belong to this session.");
      }
      const rows = feedbackScores(input, traceId, () => `fbk_test_${String(++counter)}`);
      if (rows.length === 0) return error(400, "invalid", "Nothing to record: every answer was empty.");
      const output = input.spanId === undefined
        ? traces.get(traceId)?.output
        : [...spans.values()].find((span) => span.traceId === traceId && span.id === input.spanId)?.output;
      const selection = testFeedbackSelection(input.selection, output);
      const answer: FeedbackResult = {
        traceId,
        scores: rows.map((row) => ({ id: row.id, name: row.name, value: row.value ?? null, label: row.label ?? null })),
        ...(selection === undefined ? {} : { selection }),
      };
      if (input.id !== undefined && input.revision !== undefined) {
        // A newer revision replaces the entire report, including omitted answers.
        remove(input.id);
        revisions.set(input.id, { revision: input.revision, retracted: false, digest: feedbackDigest(input), answer });
      }
      for (const row of rows) scores.set(row.id, { ...row, ...(selection === undefined ? {} : { anchor: selection.anchor }) });
      return json(201, answer);
    }
    const retract = /^\/v1\/feedback\/([^/?]+)(?:\?revision=(\d+))?$/u.exec(path);
    if (method === "DELETE" && retract !== null) {
      const id = decodeURIComponent(retract[1]!);
      const fence = revisions.get(id);
      const revision = retract[2] === undefined ? undefined : Number(retract[2]);
      if (fence !== undefined && (revision === undefined || fence.revision > revision)) {
        return json(200, { removed: 0, stale: true, revision: fence.revision });
      }
      if (revision !== undefined) {
        if (fence?.revision === revision && fence.retracted) return json(200, { removed: 0 });
        revisions.set(id, { revision, retracted: true });
      }
      return json(200, { removed: remove(id) });
    }
    return undefined;
  }

  return { route };
}
