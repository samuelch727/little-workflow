import { CliError } from "./auth.js";

const paths = ["cheaper", "better", "successor"] as const;
export type UpkeepPath = typeof paths[number];

export type UpkeepBlock = {
  paths?: UpkeepPath[];
  discover?: "list" | "providers";
  schedule?: "on-change" | "daily" | "weekly" | "manual";
  accept?: { quality?: { atLeast?: number | "live" }; cost?: { atMost?: number }; latency?: { atMost?: number } };
  prefer?: "cheapest" | "best" | "newest";
  switch?: "auto" | "ask";
  testBudgetUsdPerMonth?: number | null;
};

export type StoredPolicy = Record<string, unknown> & {
  modelUpkeep?: UpkeepBlock;
  goal?: { objective?: "cost" | "quality" };
  gates?: { margin?: number; maxCostRatio?: number; /** Null means no limit. */ maxLatencyRatio?: number | null };
};
export type PolicyDefaults = {
  goal: Required<NonNullable<StoredPolicy["goal"]>>;
  gates: Required<NonNullable<StoredPolicy["gates"]>>;
};
export type EffectiveUpkeep = Required<Omit<UpkeepBlock, "accept">> & {
  accept: { quality?: { atLeast: number | "live" }; cost: { atMost: number }; latency?: { atMost: number } };
};
export type Source = "agent" | "project" | "default";
export type UpkeepSources = Record<keyof Omit<UpkeepBlock, "accept">, Source> & {
  accept: Record<keyof NonNullable<UpkeepBlock["accept"]>, Source>;
};

export const adjustFlags = ["paths", "discover", "schedule", "quality", "cost", "latency", "prefer", "switch", "test-budget"] as const;
type AdjustFlag = typeof adjustFlags[number];
type Flags = Record<string, string>;

/** The defaults and the leaf-by-leaf merge used by LittleDB's effectivePolicy and effectiveModelUpkeep. */
export function upkeepRule(defaults: PolicyDefaults, project: StoredPolicy, agent?: StoredPolicy) {
  const inherited = project.modelUpkeep;
  const own = agent?.modelUpkeep;
  const from = (a: unknown, p: unknown): Source => a !== undefined ? "agent" : p !== undefined ? "project" : "default";
  const gates = { ...defaults.gates, ...project.gates, ...agent?.gates };
  const costGoal = (agent?.goal?.objective ?? project.goal?.objective ?? defaults.goal?.objective) === "cost";
  const quality = own?.accept?.quality?.atLeast ?? inherited?.accept?.quality?.atLeast;
  const latency = own?.accept?.latency?.atMost ?? inherited?.accept?.latency?.atMost ?? gates.maxLatencyRatio;
  const budget = own?.testBudgetUsdPerMonth !== undefined ? own.testBudgetUsdPerMonth : inherited?.testBudgetUsdPerMonth;
  const effective: EffectiveUpkeep = {
    paths: own?.paths ?? inherited?.paths ?? (costGoal ? ["cheaper"] : []),
    discover: own?.discover ?? inherited?.discover ?? "list",
    schedule: own?.schedule ?? inherited?.schedule ?? "on-change",
    prefer: own?.prefer ?? inherited?.prefer ?? (costGoal ? "cheapest" : "best"),
    switch: own?.switch ?? inherited?.switch ?? "auto",
    testBudgetUsdPerMonth: budget ?? null,
    accept: {
      ...(quality === undefined ? {} : { quality: { atLeast: quality } }),
      cost: { atMost: own?.accept?.cost?.atMost ?? inherited?.accept?.cost?.atMost ?? gates.maxCostRatio },
      ...(latency === null ? {} : { latency: { atMost: latency } }),
    },
  };
  const fromFields: UpkeepSources = {
    paths: from(own?.paths, inherited?.paths),
    discover: from(own?.discover, inherited?.discover),
    schedule: from(own?.schedule, inherited?.schedule),
    prefer: from(own?.prefer, inherited?.prefer),
    switch: from(own?.switch, inherited?.switch),
    testBudgetUsdPerMonth: from(own?.testBudgetUsdPerMonth, inherited?.testBudgetUsdPerMonth),
    accept: {
      quality: from(own?.accept?.quality?.atLeast, inherited?.accept?.quality?.atLeast),
      cost: from(own?.accept?.cost?.atMost, inherited?.accept?.cost?.atMost),
      latency: from(own?.accept?.latency?.atMost, inherited?.accept?.latency?.atMost),
    },
  };
  return { effective, fromFields, gates: { margin: gates.margin } };
}

type Rule = ReturnType<typeof upkeepRule>;

/** Match the server's model-upkeep loosen checks, including changes by inheritance. */
export function loosenReasons(before: Rule, after: Rule): string[] {
  const qualityFloor = ({ effective, gates }: Rule) => {
    const quality = effective.accept.quality?.atLeast;
    return quality === "live" ? 1 : quality ?? 1 - gates.margin;
  };
  const was = before.effective;
  const next = after.effective;
  const reasons: string[] = [];
  if (qualityFloor(after) < qualityFloor(before)) reasons.push("a lower quality bar");
  if (next.accept.cost.atMost > was.accept.cost.atMost) reasons.push("a higher cost ceiling");
  if ((next.accept.latency?.atMost ?? Infinity) > (was.accept.latency?.atMost ?? Infinity)) {
    reasons.push(next.accept.latency ? "a higher latency ceiling" : "no latency ceiling");
  }
  if (was.switch === "ask" && next.switch === "auto") reasons.push("switching without a person");
  if (was.discover === "list" && next.discover === "providers") reasons.push("adding models to your list");
  const added = next.paths.filter(path => !was.paths.includes(path));
  if (added.length) reasons.push(`looking for more models (${added.join(", ")})`);
  const oldBudget = was.testBudgetUsdPerMonth;
  const newBudget = next.testBudgetUsdPerMonth;
  if (oldBudget !== null && (newBudget === null || newBudget > oldBudget)) {
    reasons.push(newBudget === null ? "upkeep tests without their own budget cap" : "a higher upkeep test budget");
  }
  return reasons;
}

function choice<T extends string>(flag: string, value: string, values: readonly T[]): T {
  const match = values.find(option => option === value);
  if (match === undefined) throw new CliError(`--${flag} needs one of ${values.join(", ")}.`);
  return match;
}

function numberFlag(flag: string, value: string, max = Infinity): number {
  const amount = Number(value);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(amount) || amount > max) {
    throw new CliError(`--${flag} needs ${max === Infinity ? "a nonnegative number" : `a number from 0 to ${max}`}.`);
  }
  return amount;
}

function cheaper(floor: "live" | number): UpkeepBlock {
  return { paths: ["cheaper"], accept: { quality: { atLeast: floor } }, prefer: "cheapest", switch: "auto" };
}

const presets = ["never-worse", "trade", "better", "current", "ask", "off"] as const;

function presetBlock(preset: string, floor: string | undefined): UpkeepBlock {
  switch (choice("preset", preset, presets)) {
    case "never-worse": return cheaper("live");
    case "trade": return cheaper(numberFlag("floor", (floor ?? "").replace(/%$/, ""), 100) / 100);
    case "better": return { paths: ["better"], accept: { cost: { atMost: 1 } }, prefer: "best", switch: "auto" };
    case "current": return { paths: ["successor"], accept: { quality: { atLeast: "live" } }, prefer: "newest", switch: "auto" };
    case "ask": return { paths: [...paths], switch: "ask" };
    case "off": return { paths: [] };
  }
}

function adjusted(base: UpkeepBlock, flags: Flags, reset: AdjustFlag[]): UpkeepBlock {
  const next = structuredClone(base);
  for (const field of reset) {
    if (field === "quality") {
      const quality = next.accept?.quality;
      if (quality) delete quality.atLeast;
      if (quality && !Object.keys(quality).length) delete next.accept?.quality;
    } else if (field === "cost" || field === "latency") {
      const ceiling = next.accept?.[field];
      if (ceiling) delete ceiling.atMost;
      if (ceiling && !Object.keys(ceiling).length) delete next.accept?.[field];
    } else delete next[field === "test-budget" ? "testBudgetUsdPerMonth" : field];
  }
  if (flags.paths !== undefined) {
    const selected = flags.paths === "none" ? [] : flags.paths.split(",").map(path => choice("paths", path.trim(), paths));
    if (new Set(selected).size !== selected.length) throw new CliError("--paths needs each path at most once.");
    next.paths = selected;
  }
  if (flags.discover !== undefined) next.discover = choice("discover", flags.discover, ["list", "providers"]);
  if (flags.schedule !== undefined) next.schedule = choice("schedule", flags.schedule, ["on-change", "daily", "weekly", "manual"]);
  if (flags.prefer !== undefined) next.prefer = choice("prefer", flags.prefer, ["cheapest", "best", "newest"]);
  if (flags.switch !== undefined) next.switch = choice("switch", flags.switch, ["auto", "ask"]);
  if (flags["test-budget"] !== undefined) {
    next.testBudgetUsdPerMonth = flags["test-budget"] === "none" ? null : numberFlag("test-budget", flags["test-budget"]);
  }
  if (flags.quality !== undefined) {
    next.accept ??= {};
    next.accept.quality = { ...next.accept.quality, atLeast: flags.quality === "live" ? "live" : numberFlag("quality", flags.quality, 1) };
  }
  for (const field of ["cost", "latency"] as const) {
    const value = flags[field];
    if (value === undefined) continue;
    next.accept ??= {};
    next.accept[field] = { ...next.accept[field], atMost: numberFlag(field, value) };
  }
  if (next.accept && !Object.keys(next.accept).length) delete next.accept;
  return next;
}

export function upkeepEdit(flags: Flags, inherit: boolean): (stored: UpkeepBlock | undefined) => UpkeepBlock | undefined {
  const reset = flags.reset?.split(",").map(field => choice("reset", field.trim(), adjustFlags)) ?? [];
  const adjustments = adjustFlags.filter(field => flags[field] !== undefined);
  if (inherit) {
    if (flags.preset !== undefined || flags.floor !== undefined || adjustments.length || reset.length) {
      throw new CliError("Use --inherit by itself to clear the agent's upkeep rule.");
    }
    return () => undefined;
  }
  if (flags.floor !== undefined && flags.preset !== "trade") throw new CliError("--floor needs --preset trade.");
  if (flags.preset === "trade" && flags.floor === undefined) throw new CliError("--preset trade needs --floor <pct>.");
  if (flags.preset === undefined && !adjustments.length && !reset.length) {
    throw new CliError("Choose a preset, an adjustment, or --reset <field>.");
  }
  if (reset.some(field => adjustments.includes(field))) throw new CliError("Choose either an adjustment or --reset for each field.");
  const preset = flags.preset === undefined ? undefined : presetBlock(flags.preset, flags.floor);
  const changes = adjusted(preset ?? {}, flags, reset);
  if (preset !== undefined) return () => changes;
  return stored => {
    const next = stored ? adjusted(stored, flags, reset) : changes;
    return Object.keys(next).length ? next : undefined;
  };
}
