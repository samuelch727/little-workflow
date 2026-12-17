import {
  admitRedacted, REDACTION_FIELDS, RedactionError, redactStrings, type Redact, type RedactItem,
} from "../redact.js";

const hooks = {
  "mask-digits": redactStrings(text => text.replace(/\d+/g, "#")),
  identity: ({ value }) => value,
  rename: ({ value }) => ({ ...value, name: "changed" }),
  "add-field": ({ value }) => ({ ...value, unexpected: "synthetic47" }),
  raise: () => { throw new Error("synthetic47"); },
  awaitable: ({ value }) => Promise.resolve(value),
  nothing: () => null,
  "not-json": ({ value }) => ({ ...value, output: new Date(0) }),
  "same-key": redactStrings(() => "#"),
  "change-answer": ({ value }) => ({ ...value, answers: [{ question: "changed", text: "sample47" }] }),
  "grow-answers": ({ value }) => ({ ...value, answers: [
    { question: "question47", text: "sample47" }, { question: "question48", text: "sample48" },
  ] }),
  "empty-comment": ({ value }) => ({ ...value, comment: "" }),
} satisfies Record<string, (item: RedactItem) => unknown>;

const trace = { id: "trace47", name: "turn47", startTime: 1, input: { field47: ["sample47", { deep48: "sample48" }] } };
const feedback = { traceId: "trace47", comment: "sample47", answers: [{ question: "question47", text: "sample47" }] };
const cases = [
  { name: "mask-trace", kind: "trace", hook: "mask-digits", value: {
    ...trace, output: "sample47", metadata: { field47: "sample47" }, tags: ["tag47"],
    trigger: { kind: "trigger47", source: "source47", from: "source47", label: "label47", sessionId: "session47" },
  } },
  { name: "mask-span", kind: "span", hook: "mask-digits", value: {
    traceId: "trace47", id: "span47", name: "span47", startTime: 1, endTime: 2, model: "model47",
    input: ["sample47"], output: "sample47", attributes: { field47: "sample47" },
    error: { type: "type47", message: "sample47" }, usage: { inputTokens: 47 }, costUsd: 0.05,
  } },
  { name: "mask-score", kind: "score", hook: "mask-digits", value: {
    id: "score47", traceId: "trace47", name: "score47", label: "label47", value: 47,
    comment: "sample47", metadata: { field47: "sample47" },
  } },
  { name: "mask-feedback", kind: "feedback", hook: "mask-digits", value: {
    ...feedback, survey: "survey47", tags: ["tag47"], expected: "sample47", metadata: { field47: "sample47" },
    selection: { quote: "sample47", prefix: "prefix47", suffix: "suffix47", start: 47, path: "/field47" },
  } },
  { name: "mask-outcome", kind: "outcome", hook: "mask-digits", value: {
    sessionId: "session47", id: "outcome47", name: "name47", value: 47, label: "label47", metadata: { field47: "sample47" },
  } },
  { name: "mask-run", kind: "run", hook: "mask-digits", value: {
    traceId: "trace47", workerId: "worker47", attempt: 47, output: { field47: "sample47" }, error: "error47",
    scores: [{ name: "score47", value: 47, label: "label47", comment: "sample47" }],
  } },
  { name: "identity", kind: "trace", hook: "identity", value: trace },
  { name: "changed-structure", kind: "trace", hook: "rename", value: trace },
  { name: "unknown-field", kind: "trace", hook: "add-field", value: trace },
  { name: "hook-raises", kind: "trace", hook: "raise", value: trace },
  { name: "awaitable-result", kind: "trace", hook: "awaitable", value: trace },
  { name: "no-value", kind: "trace", hook: "nothing", value: trace },
  { name: "non-json", kind: "trace", hook: "not-json", value: trace },
  { name: "colliding-keys", kind: "trace", hook: "same-key", value: { ...trace, input: { first47: 1, second47: 2 } } },
  { name: "changed-list-entry", kind: "feedback", hook: "change-answer", value: feedback },
  { name: "changed-list-length", kind: "feedback", hook: "grow-answers", value: feedback },
  { name: "invalid-content", kind: "feedback", hook: "empty-comment", value: feedback },
] as const satisfies readonly { name: string; kind: RedactItem["kind"]; hook: keyof typeof hooks; value: unknown }[];

export function generateWireRedaction(): string {
  const vectors = cases.map(vector => {
    const hook = hooks[vector.hook];
    try {
      // Test hooks deliberately exercise returns that do not satisfy the public callback type.
      return { ...vector, expect: { value: admitRedacted(vector.kind, vector.value, hook as Redact) } };
    } catch (error) {
      if (!(error instanceof RedactionError)) throw error;
      return { ...vector, expect: { reason: error.reason, field: error.field ?? null } };
    }
  });
  return JSON.stringify({ fields: REDACTION_FIELDS, vectors }, null, 2) + "\n";
}
