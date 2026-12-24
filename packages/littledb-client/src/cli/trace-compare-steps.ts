// Keep the recorded-step projection and alignment in sync with LittleDB web/src/lib/trace-compare.ts.
type TraceStep = { id: string; parentId: string | null; name: string; type: string };

/** Trace markers are bookkeeping from the harness, separate from its recorded calls. */
export function visibleTraceSpans<T extends TraceStep>(spans: readonly T[]): T[] {
  return spans.filter(span => span.name !== "skill.opened" &&
    !(span.type === "event" && span.name.startsWith("harness.snapshot.")));
}

/** A single agent or workflow root describes the run as a whole. */
export function traceWrapper<T extends TraceStep>(spans: readonly T[]): T | undefined {
  const ids = new Set(spans.map(span => span.id));
  const roots = spans.filter(span => span.parentId === null || !ids.has(span.parentId));
  const root = roots.length === 1 ? roots[0] : undefined;
  return root && (root.type === "agent" || root.type === "workflow") ? root : undefined;
}

export type CompareSpan = {
  id: string;
  parentId: string | null;
  type: string;
  name: string;
  status: string;
  model: string | null;
  input: unknown;
  output: unknown;
  durationMs: number | null;
  costUsd: number | null;
  attributes?: Readonly<Record<string, unknown>>;
};

export type Step = { span: CompareSpan; children: Step[] };
export type StepChange = "Input" | "Answer" | "Status" | "Model" | "Only in A" | "Only in B";
export type AlignedStep = { a: Step | undefined; b: Step | undefined; changes: StepChange[]; children: AlignedStep[]; differences: number };

export function traceCompareId(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value === "." || value === ".." || /[\p{Cc}\p{Cs}]/u.test(value)) return;
  return value;
}

export function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isRedacted(value: unknown): boolean {
  return value === "[redacted]" ||
    (jsonObject(value) && (
      value.version === 1 && value.scope === "public-request" && value.status !== "captured" ||
      value.unavailable === true && ["storage_limit", "redacted"].includes(String(value.reason)) ||
      value.captured === false && typeof value.unavailableReason === "string"
    ));
}

export function containsRedaction(value: unknown): boolean {
  if (isRedacted(value)) return true;
  return (Array.isArray(value) ? value : jsonObject(value) ? Object.values(value) : []).some(containsRedaction);
}

/** Recognize the capture envelope and standard redaction marker without recovering missing text. */
export function savedValue(value: unknown): unknown {
  if (value === null || value === undefined || isRedacted(value)) return undefined;
  if (jsonObject(value) && value.version === 1 && value.scope === "public-request") {
    return value.status === "captured" ? savedValue(value.input) : undefined;
  }
  return value;
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  }
  if (!jsonObject(a) || !jsonObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

const MODEL_SETTINGS = [
  "temperature", "topP", "topK", "maxTokens", "maxOutputTokens", "frequencyPenalty", "presencePenalty", "seed", "reasoning",
] as const;
const MODEL_INSTRUCTIONS = ["instructions", "system", "prompt"] as const;

function recordedText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() && !isRedacted(value) ? value : undefined;
  if (!Array.isArray(value)) return;
  const parts = value.flatMap(part => jsonObject(part) && part.type === "text" && typeof part.text === "string" && !isRedacted(part.text) ? [part.text] : []);
  const text = parts.join("\n\n");
  return text.trim() ? text : undefined;
}

/** Only explicit saved instructions and settings belong to the model row. Earlier messages have their own rows. */
function modelInput(input: unknown, attributes: CompareSpan["attributes"]): unknown {
  const saved = savedValue(input);
  const request = jsonObject(saved) ? saved : undefined;
  const settings = jsonObject(request?.settings) ? request.settings : undefined;
  const fields: [string, string | number | boolean][] = [];
  for (const key of MODEL_INSTRUCTIONS) {
    const text = recordedText(request?.[key]);
    if (text !== undefined) fields.push([key, text]);
  }
  for (const key of MODEL_SETTINGS) {
    const value = savedValue(request?.[key] ?? settings?.[key] ?? (key === "reasoning" ? attributes?.[key] : undefined));
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") fields.push([key, value]);
  }
  return fields.length ? Object.fromEntries(fields) : undefined;
}

function modelAnswer(output: unknown): string | undefined {
  const saved = savedValue(output);
  if (!jsonObject(saved)) return recordedText(saved);
  return recordedText(saved.text ?? saved.answer ?? saved.content);
}

export function stepName(span: Pick<CompareSpan, "type" | "name">): string {
  return span.type === "llm" ? "Model step" : span.name;
}

/** Spans are already in run order. Keep nested calls under the span that recorded them. */
export function comparisonSteps(all: readonly CompareSpan[]): Step[] {
  let spans = visibleTraceSpans(all);
  // A run made for an experiment or a try has its one turn inside a session. Take both off, so its steps line up with the run it answers.
  for (let wrapper = traceWrapper(spans); wrapper; ) {
    const { id, name } = wrapper;
    spans = spans.filter(span => span.id !== id);
    wrapper = name === "session" ? traceWrapper(spans) : undefined;
  }
  const roots: Step[] = [];
  const steps = new Map<string, Step>();
  for (const { attributes, ...span } of spans) {
    const model = span.type === "llm";
    const captured = {
      ...span,
      input: model ? modelInput(span.input, attributes) : savedValue(span.input),
      output: model ? modelAnswer(span.output) : savedValue(span.output),
    };
    steps.set(span.id, { span: captured, children: [] });
  }
  for (const step of steps.values()) {
    const parent = step.span.parentId === null ? undefined : steps.get(step.span.parentId);
    if (parent && parent !== step) parent.children.push(step);
    else roots.push(step);
  }
  return roots;
}

export function hasRecordedStepText(steps: readonly Step[]): boolean {
  return steps.some(({ span, children }) => {
    const input = span.input;
    const recorded = span.type === "llm" ? jsonObject(input) && MODEL_INSTRUCTIONS.some(key => Object.hasOwn(input, key)) : input !== undefined;
    return recorded || span.output !== undefined || hasRecordedStepText(children);
  });
}

export function visibleChange(a: unknown, b: unknown): boolean {
  if (a === b || isRedacted(a) || isRedacted(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length !== b.length || a.some((value, index) => visibleChange(value, b[index]));
  }
  if (jsonObject(a) && jsonObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].some(key => visibleChange(Object.hasOwn(a, key) ? a[key] : undefined, Object.hasOwn(b, key) ? b[key] : undefined));
  }
  // When the shape changes, a nested redaction could stand for the other shape.
  return !containsRedaction(a) && !containsRedaction(b);
}

const textDiffers = (a: unknown, b: unknown) => {
  const left = savedValue(a);
  const right = savedValue(b);
  return left !== undefined && right !== undefined && visibleChange(left, right);
};

function stepPair(a?: Step, b?: Step): AlignedStep {
  const children = alignSteps(a?.children ?? [], b?.children ?? [], (a ?? b)?.span.type === "llm");
  const changes: StepChange[] = [];
  if (!a) changes.push("Only in B");
  else if (!b) changes.push("Only in A");
  else {
    if (textDiffers(a.span.input, b.span.input)) changes.push("Input");
    if (textDiffers(a.span.output, b.span.output)) changes.push("Answer");
    if (a.span.status !== b.span.status) changes.push("Status");
    if (a.span.model !== b.span.model) changes.push("Model");
  }
  return { a, b, changes, children, differences: Number(!!changes.length) + children.reduce((sum, row) => sum + row.differences, 0) };
}

type StepPair = [Step | undefined, Step | undefined];
const model = ({ span }: Step) => span.type === "llm";
const tool = ({ span }: Step) => span.type === "tool";

function stepsByModel(steps: readonly Step[]): Step[][] {
  const batches: Step[][] = [[]];
  for (const step of steps) {
    if (model(step)) batches.push([step]);
    else batches.at(-1)!.push(step);
  }
  return batches;
}

/** Pair model calls in order by kind. Tools following a model belong to its batch. */
export function alignSteps(a: readonly Step[], b: readonly Step[], withinModel = false): AlignedStep[] {
  const left = stepsByModel(a);
  const right = stepsByModel(b);
  const rows = (withinModel ? batchPairs(left[0]!, right[0]!) : orderedPairs(left[0]!, right[0]!))
    .map(([first, second]) => stepPair(first, second));
  for (let i = 1; i < Math.max(left.length, right.length); i++) {
    const [before, ...beforeBatch] = left[i] ?? [];
    const [after, ...afterBatch] = right[i] ?? [];
    rows.push(stepPair(before, after));
    for (const [first, second] of batchPairs(beforeBatch, afterBatch)) rows.push(stepPair(first, second));
  }
  return rows;
}

/** Inside one batch, all exact recorded inputs get first pick before any same-name fallback. */
function batchPairs(a: readonly Step[], b: readonly Step[]): StepPair[] {
  if (!a.some(tool) || !b.some(tool)) return orderedPairs(a, b);
  const matches = new Map<Step, Step>();
  const used = new Set<Step>();
  for (const [left, right] of orderedPairs(a.filter(step => !tool(step)), b.filter(step => !tool(step)))) {
    if (left && right) {
      matches.set(left, right);
      used.add(right);
    }
  }
  const rightTools = b.filter(tool);
  const exact = new Map<string, Step[]>();
  for (const step of rightTools.slice().reverse()) {
    const key = toolInputKey(step);
    if (key !== undefined) addToGroup(exact, key, step);
  }
  for (const step of a.filter(tool)) {
    const key = toolInputKey(step);
    const match = key === undefined ? undefined : exact.get(key)?.pop();
    if (match) {
      matches.set(step, match);
      used.add(match);
    }
  }
  const names = new Map<string, Step[]>();
  for (const step of rightTools.slice().reverse()) if (!used.has(step)) addToGroup(names, step.span.name, step);
  return [
    ...a.map((step): StepPair => {
      const match = matches.get(step) ?? (tool(step) ? names.get(step.span.name)?.pop() : undefined);
      if (match) used.add(match);
      return [step, match];
    }),
    ...b.filter(step => !used.has(step)).map((step): StepPair => [undefined, step]),
  ];
}

function addToGroup(groups: Map<string, Step[]>, key: string, step: Step) {
  const group = groups.get(key);
  if (group) group.push(step);
  else groups.set(key, [step]);
}

function toolInputKey({ span }: Step): string | undefined {
  const input = savedValue(span.input);
  if (input === undefined || containsRedaction(input)) return;
  return JSON.stringify([span.name, input], (_, value: unknown) =>
    jsonObject(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
}

/** Longest common subsequence for steps outside a batch, with a stable A-first tie break. */
function orderedPairs(a: readonly Step[], b: readonly Step[]): StepPair[] {
  const width = b.length + 1;
  // The existing detail read caps each run at 5,000 spans.
  const lengths = new Uint16Array((a.length + 1) * width);
  const key = ({ span }: Step) => JSON.stringify([span.type, span.name]);
  const left = a.map(key);
  const right = b.map(key);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j;
      lengths[at] = left[i] === right[j] ? 1 + lengths[at + width + 1]! : Math.max(lengths[at + width]!, lengths[at + 1]!);
    }
  }
  const rows: StepPair[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && left[i] === right[j]) rows.push([a[i++], b[j++]]);
    else if (j === b.length || (i < a.length && lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) rows.push([a[i++], undefined]);
    else rows.push([undefined, b[j++]]);
  }
  return rows;
}

export function countSteps(steps: readonly Step[]): number {
  return steps.reduce((sum, { children }) => sum + 1 + countSteps(children), 0);
}
