/**
 * "Export for debugging": sessions and runs of one project in one file, for somebody (or a Claude) who
 * can't open this LittleDB. Keys and sign-ins are hidden while it is read, so nothing that shows or
 * saves the file ever holds one.
 *
 * LittleDB's own page writes the same file from its own copy of this module
 * (littledb, web/src/lib/trace-export.ts). It imports nothing, so that the two stay the same.
 */
type Obj = Record<string, unknown>;
type RunPage = { traces: Obj[]; nextCursor: string | null };

/** How each side reads. They are LittleDB's own read routes, so the file holds what this person may see. */
export type ExportReads = {
  session(id: string, signal: AbortSignal): Promise<{ traces: Obj[] }>;
  /** All runs of a session too long for one read. */
  sessionRuns(id: string, cursor: string | null, signal: AbortSignal): Promise<RunPage>;
  run(id: string, signal: AbortSignal): Promise<Obj>;
  agent(ref: string, signal: AbortSignal): Promise<Obj>;
  settings(ref: string, signal: AbortSignal): Promise<Obj>;
  version(ref: string, id: string, signal: AbortSignal): Promise<Obj>;
  plan(hash: string, workflow: string, signal: AbortSignal): Promise<Obj>;
};

type Ids = Iterable<string[]> | AsyncIterable<string[]>;
/** `whole`: the sessions those runs are in, from start to finish. */
export type ExportAsk = { runs: Ids; whole: boolean } | { sessions: Ids };
export type ExportAbout = { asked: string; project: string; littledb: Obj };
export type ExportProgress = { found: number; read: number; listing: boolean };
export type HiddenKey = { n: number; where: string[]; times: number };
type Run = { trace: Obj; steps: Obj[] };
type Session = { id: string; runs: Run[] };
type Agent = Obj & { id: string; versions: Obj[] };
export type ExportData = {
  about: ExportAbout; madeAt: string; sessions: Session[]; agents: Agent[]; plans: Obj[];
  hidden: HiddenKey[]; missing: string[];
};
export type ExportOptions = {
  /** What people and agents said, and what went in and out of tools. */
  words: boolean;
  /** The agents' instructions, tools and settings, and the workflows' plans. */
  agents: boolean;
  /** The app's ids for people and groups, and email addresses, as they are. */
  people: boolean;
};
export type ExportCounts = { sessions: number; runs: number; steps: number; errors: number; agents: number; people: number };
/** A piece of the file to look at by itself: `parts[from]` up to `parts[to]` is JSON. */
export type ExportPiece = { title: string; at?: string | undefined; status?: string | undefined; words?: string; from: number; to: number };
export type ExportFile = { parts: string[]; counts: ExportCounts; pieces: ExportPiece[] };

const AT_ONCE = 6;
/** GET /sessions/:id answers with this many runs at most. */
const SESSION_RUNS = 500;

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => typeof v === "string" && v ? v : undefined;
const sessionOf = (trace: Obj) => str(trace.sessionKey) ?? str(trace.sessionId) ?? String(trace.id);
const time = (v: unknown) => Date.parse(String(v)) || 0;
/** Lets the page draw and take a click between two pieces of work. */
const breathe = (signal?: AbortSignal) => new Promise<void>((done) => setTimeout(done, 0)).then(() => signal?.throwIfAborted());

async function each<T>(items: readonly T[], signal: AbortSignal, work: (item: T) => Promise<void>) {
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length && !failed) {
      signal.throwIfAborted();
      try {
        await work(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
}

/**
 * What LittleDB doesn't give is named in the file, and the rest goes on. Signed out, asked too often or
 * not reached is different: that ends the export. `extra` is what a run can be read without.
 */
function unreadable(error: unknown, extra = false): string | null {
  const status = isObj(error) || error instanceof Error ? (error as { status?: unknown }).status : undefined;
  if (typeof status !== "number" || status < 400 || status === 401 || status === 408 || status === 429) return null;
  if (status === 404) return "no longer there";
  if (status === 403) return "not yours to read";
  if (status === 413) return "too large to read";
  if (status < 500) return `LittleDB refused it (${status})`;
  return extra || status === 500 ? `LittleDB couldn't read it (${status})` : null;
}

// ---- Keys and sign-ins ----------------------------------------------------

/** A field of this name holds one, whatever it looks like. */
const SECRET_FIELD = /(?:^|_)(?:password|passwd|pwd|pass|passphrase|passcode|otp|secret|token|jwt|bearer|api_?key|access_?key|private_?key|secret_?key|signing_?key|encryption_?key|auth_?key|authorization|cookies?|credentials?|secrets|connection_?string|dsn)$/;
/** Everything inside a field of this name is one. */
const SECRET_GROUP = /(?:cookies?|credentials?|secrets|authorization)$/;
/** An environment variable such as STRIPE_KEY. In other names "key" says nothing: a step has one too. */
const SECRET_ENV = /^[A-Z][A-Z0-9_]*_(?:KEY|PAT|AUTH)$/;
/** What a field says about a key and not the key: a schema's type, a variable's name, a placeholder. */
const NOT_A_KEY = /^(?:string|number|boolean|object|null|undefined|true|false|none|required|optional|missing|present|unset|redacted|masked|[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PAT|AUTH|URL|DSN|CREDENTIALS?|COOKIE)|\[.*\]|<.*>|\*+|•+|\$\{.*\}|\$[A-Z_]+|process\.env\b.*)$/;

const fieldName = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s.-]+/g, "_").toLowerCase();
const mixed = (s: string) => /\d/.test(s) && /[a-z]/i.test(s);

/** Every pattern is bounded, so that a long text costs its length and no more. Group "key" is what goes. */
const SECRET_TEXT: { shape: RegExp; fits?: (key: string) => boolean }[] = [
  { shape: /(?<key>-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,16000}?-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|[\w+/=\s\\:,-]{0,16000}))/g },
  { shape: /(?<![\w-])(?<key>(?:sk|rk)[-_][\w-]{16,400}|(?:gsk|hf|npm|whsec|shpat|shpss|dop_v1|lin_api|lin_oauth|r8|re|phx|sbp|napi|pat|glsa|dckr_pat)_[\w+/=-]{16,400}|(?:xai|tvly|pplx|fc|glpat|GOCSPX|xapp|xox[a-z])-[\w-]{10,400}|ldb(?:m|gk)?_[\w-]{12,400}|gh[pousr]_\w{16,400}|github_pat_\w{16,400}|SG\.[\w-]{16,100}\.[\w-]{16,100})/g, fits: (key) => /\d/.test(key) },
  { shape: /(?<![\w-])(?<key>AIza[\w-]{30,80}|ya29\.[\w.-]{16,2000}|1\/\/0[\w-]{30,400}|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])|eyJ[\w-]{8,8000}\.[\w-]{8,16000}(?:\.[\w-]{0,4000})?|\d{8,10}:AA[\w-]{32,40})/g },
  { shape: /(?<!\w)(?:bearer|basic|token)[ \t]{1,4}(?<key>[\w+/.=~-]{12,8000})/gi, fits: (key) => mixed(key) || /^[A-Za-z0-9+/]{8,}={1,2}$/.test(key) },
  { shape: /(?<!\w)(?:set-)?cookie\\{0,8}["']?[ \t]{0,4}[:=][ \t]{0,4}\\{0,8}["']?(?<key>[^\s"'\\=]{1,200}=[^\r\n"'\\]{4,8000})/gi },
  // A name, then what it is: `api_key=…`, `"clientSecret": "…"`. Between quotes all of it goes.
  { shape: /(?:password|passwd|passphrase|passcode|pwd|secret|(?:api|access|private|secret)[_ -]?key|token|authorization)(?<open>\\{0,8}["'`])[ \t]{0,4}:[ \t]{0,4}\k<open>(?<key>[^\r\n]{4,8000}?)(?<!\\)\k<open>/gi },
  { shape: /(?:(?:api|access|private|secret)[_ -]?key|token|secret|authorization|credentials?)\\{0,8}["'`]?[ \t]{0,4}[:=][ \t]{0,4}\\{0,8}["'`]?(?:bearer |basic )?(?<key>[^\s"'`\\,;&<>(){}[\]]{8,8000})/gi, fits: mixed },
  { shape: /(?:password|passwd|passphrase|passcode|pwd)\\{0,8}["'`]?[ \t]{0,4}[:=][ \t]{0,4}\\{0,8}["'`]?(?<key>[^\s"'`\\,;&<>(){}[\]]{4,400})/gi },
  { shape: /(?<!\w)[a-z][\w+.-]{0,20}:\/\/[^/\s:@"'\\<>]{0,200}:(?<key>[^/\s@"'\\<>]{1,500})@/gi },
  { shape: /[?&#;](?:[\w.-]{0,40}(?:token|key|secret|password|signature|credential|jwt)|sig|code|auth)=(?<key>[^&\s"'\\<>#]{6,8000})/gi, fits: mixed },
  { shape: /(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks)\/(?<key>[\w/-]{12,400})/gi },
];

function secretsIn(text: string): [start: number, end: number][] {
  const found: [number, number][] = [];
  if (text.length < 8) return found;
  for (const { shape, fits } of SECRET_TEXT) {
    for (const match of text.matchAll(shape)) {
      const key = match.groups!.key!;
      if (NOT_A_KEY.test(key) || (fits && !fits(key))) continue;
      const start = match.index + match[0].lastIndexOf(key);
      found.push([start, start + key.length]);
    }
  }
  if (found.length < 2) return found;
  // One key can match twice, such as a token in a named field. It counts once, at its widest.
  const merged: [number, number][] = [];
  for (const span of found.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const last = merged.at(-1);
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  return merged;
}

const START = 5;
const pair = (text: string, at: number) => text.charCodeAt(at) * 65_536 + text.charCodeAt(at + 1);
const inWord = (code: number) => code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122;
/** Finds thousands of known values in a long text by how they start. One pattern of them all would try each at every letter. */
class Finder {
  readonly #pairs = new Set<number>();
  readonly #starts = new Map<string, string[]>();
  readonly #alone: boolean;
  /** `alone`: not as a part of a longer word. */
  constructor(alone: boolean) { this.#alone = alone; }
  add(value: string) {
    const start = value.slice(0, START);
    this.#pairs.add(pair(value, 0));
    // The longest first: one value may begin with another.
    this.#starts.set(start, [...this.#starts.get(start) ?? [], value].sort((a, b) => b.length - a.length));
  }
  replace(text: string, as: (value: string) => string): string {
    if (!this.#pairs.size) return text;
    let out = "", from = 0;
    for (let at = 0; at <= text.length - START; at++) {
      if (!this.#pairs.has(pair(text, at)) || this.#alone && at && inWord(text.charCodeAt(at - 1))) continue;
      const value = this.#starts.get(text.slice(at, at + START))?.find((one) =>
        text.startsWith(one, at) && !(this.#alone && inWord(text.charCodeAt(at + one.length))));
      if (!value) continue;
      out += text.slice(from, at) + as(value);
      from = at + value.length;
      at = from - 1;
    }
    return from ? out + text.slice(from) : text;
  }
}

/** A tool often answers with JSON as text. Read as JSON, its fields say what they hold. */
function jsonIn(text: string): unknown {
  if (!/^\s*[[{][\s\S]*[\]}]\s*$/.test(text)) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

type Part = [key: string, value: unknown, secret: boolean];
function parts(value: Obj, secret: boolean): Part[] {
  // A header or a variable can come as `{ name: "authorization", value: "…" }`.
  const named = str(value.name) ?? str(value.key);
  return Object.entries(value).map(([key, item]) => [key, item, secret || holdsSecret(key, item) || key === "value" && !!named && holdsSecret(named, item)]);
}
function holdsSecret(key: string, value: unknown): boolean {
  const name = fieldName(key);
  if (!SECRET_FIELD.test(name)) return SECRET_ENV.test(key) && typeof value === "string" && value.length >= 12 && mixed(value);
  // `{ password: { type: "string" } }` describes a field.
  return !isObj(value) || SECRET_GROUP.test(name) && !("type" in value);
}
/** A number is a key only in such a field, and a small one is a count. */
const asKey = (value: unknown, secret: boolean) => secret && typeof value === "number" && value >= 1000 ? String(value) : value;

/** One number for each key, so that the file still says where the same one was used. */
class Keys {
  readonly #known = new Map<string, HiddenKey>();
  readonly #again = new Finder(false);
  #hidden = 0;

  /** First over everything: a key found in one place is then hidden where nothing gives it away. */
  learn(found: unknown, secret = false) {
    const value = asKey(found, secret);
    if (typeof value === "string") {
      if (secret) this.#add(value);
      for (const [start, end] of secretsIn(value)) this.#add(value.slice(start, end));
      const json = jsonIn(value);
      if (json) this.learn(json);
    } else if (Array.isArray(value)) {
      const named = value.length === 2 && typeof value[0] === "string" && holdsSecret(value[0], value[1]);
      value.forEach((item, i) => this.learn(item, secret || named && i === 1));
    } else if (isObj(value)) for (const [key, item, hidden] of parts(value, secret)) {
      this.learn(key);
      this.learn(item, hidden);
    }
  }

  #add(key: string) {
    if (!key.trim() || NOT_A_KEY.test(key) || this.#known.has(key)) return;
    this.#known.set(key, { n: 0, where: [], times: 0 });
    // A short or plain word may be in any sentence. It is hidden only where it was found.
    if (key.length >= 8 && (mixed(key) || key.length >= 20)) this.#again.add(key);
  }

  #hide(key: string, where: string) {
    const entry = this.#known.get(key);
    if (!entry) return "[hidden key]";
    entry.n ||= ++this.#hidden;
    if (where) {
      entry.times++;
      if (!entry.where.includes(where)) entry.where.push(where);
    }
    return `[hidden key ${entry.n}]`;
  }

  /** `place` says where a person would look for it: the step, then the field. */
  hide(found: unknown, place: string, path = "", secret = false): unknown {
    const value = asKey(found, secret);
    if (typeof value === "string") return secret && this.#known.has(value) ? this.#hide(value, place + path) : this.text(value, place + path);
    if (Array.isArray(value)) {
      const named = value.length === 2 && typeof value[0] === "string" && holdsSecret(value[0], value[1]);
      return value.map((item, i) => this.hide(item, place, path, secret || named && i === 1));
    }
    if (!isObj(value)) return value;
    return Object.fromEntries(parts(value, secret).map(([key, item, hidden]) => {
      const name = this.text(key, place + path);
      return [name, this.hide(item, place, path ? `${path}.${name}` : ` ${name}`, hidden)];
    }));
  }

  text(text: string, where = ""): string {
    const json = jsonIn(text);
    if (json) {
      // Written again only when a field of it held a key, so that every other text stays as it was.
      const clean = JSON.stringify(this.hide(json, where));
      if (clean !== JSON.stringify(json)) return clean;
    }
    let out = "", at = 0;
    for (const [start, end] of secretsIn(text)) {
      out += text.slice(at, start) + this.#hide(text.slice(start, end), where);
      at = end;
    }
    return this.#again.replace(out + text.slice(at), (key) => this.#hide(key, where));
  }

  list(): HiddenKey[] {
    return [...this.#known.values()].filter((key) => key.times).sort((a, b) => a.n - b.n);
  }
}

/** The hidden keys by where they were: a token that is new for each run is one line and not a hundred. */
export function hiddenPlaces(hidden: readonly HiddenKey[]): { where: string; keys: number[]; times: number }[] {
  const places = new Map<string, { where: string; keys: number[]; times: number }>();
  for (const { n, where, times } of hidden) {
    const text = where.join("; ");
    const place = places.get(text) ?? { where: text, keys: [], times: 0 };
    place.keys.push(n);
    place.times += times;
    places.set(text, place);
  }
  return [...places.values()];
}

const kb = (base64: number) => `${Math.max(1, Math.round(base64 * 0.75 / 1024)).toLocaleString("en-US")} KB`;
/** Pictures and files say their type and size. Their bytes would be most of the export. */
function withoutFiles(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length < 200) return value;
    return value
      .replace(/data:([\w.+/-]{1,100})(?:;[\w.+=-]{1,100}){0,4};base64,([A-Za-z0-9+/=_-]{100,})/g, (_, type: string, data: string) => `[${type}, ${kb(data.length)}, left out]`)
      // A file's bytes, or a thought that the model's provider encrypted. Between dots it is a part of a sign-in (Keys).
      .replace(/(?<![\w+/.-])[\w+/-]{400,}={0,2}(?![\w.])/g, (data) => mixed(data) && /[A-Z]/.test(data) ? `[data, ${kb(data.length)}, left out]` : data);
  }
  if (Array.isArray(value)) return value.map(withoutFiles);
  return isObj(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutFiles(item)])) : value;
}

// ---- Reading --------------------------------------------------------------

const planHash = (run: Run): string | undefined => {
  for (const at of [run.trace.metadata, ...run.steps.map((step) => step.attributes)]) {
    const hash = isObj(at) ? str(at["workflow.planHash"]) ?? str(at.planHash) : undefined;
    if (hash) return hash;
  }
};

const pick = (from: Obj, keys: readonly string[]) => Object.fromEntries(keys.flatMap((key) => from[key] === undefined ? [] : [[key, from[key]]]));
const list = (v: unknown): Obj[] => Array.isArray(v) ? v.filter(isObj) : [];

/** Reads everything that was asked for. What comes back has no key and no sign-in in it. */
export async function collectExport(
  reads: ExportReads, ask: ExportAsk, about: ExportAbout, signal: AbortSignal, progress: (now: ExportProgress) => void = () => {},
): Promise<ExportData> {
  const runs = new Map<string, Run>();
  const extras = new Map<string, Obj>();
  const wanted = new Set<string>();
  const sessions = new Map<string, Obj[]>();
  const missing: string[] = [];
  let listing = true;
  const say = () => progress({ found: wanted.size, read: runs.size, listing });

  /** The runs of a session as rows, oldest first. */
  const session = async (id: string): Promise<Obj[]> => {
    const known = sessions.get(id);
    if (known) return known;
    let rows = (await reads.session(id, signal)).traces;
    if (rows.length >= SESSION_RUNS) {
      const all = new Map(rows.map((row) => [String(row.id), row]));
      let cursor: string | null = null;
      do {
        const page: RunPage = await reads.sessionRuns(id, cursor, signal);
        for (const row of page.traces) if (!all.has(String(row.id))) all.set(String(row.id), row);
        if (page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      } while (cursor);
      rows = [...all.values()];
    }
    sessions.set(id, rows);
    return rows;
  };
  const read = async (ids: readonly string[]) => {
    const fresh = [...new Set(ids)].filter((id) => !wanted.has(id));
    for (const id of fresh) wanted.add(id);
    say();
    await each(fresh, signal, async (id) => {
      try {
        const { trace, spans, scores, version, issues } = await reads.run(id, signal);
        if (!isObj(trace)) throw new Error("LittleDB didn't answer with a run.");
        runs.set(id, withoutFiles({ trace: { ...trace, scores }, steps: list(spans) }) as Run);
        extras.set(id, { version, issues });
      } catch (error) {
        const why = unreadable(error);
        if (!why) throw error;
        wanted.delete(id);
        missing.push(`Run ${id}: ${why}`);
      }
      say();
    });
  };
  const readSessions = async (ids: readonly string[]) => {
    const found: string[] = [];
    await each([...new Set(ids)], signal, async (id) => {
      try {
        found.push(...(await session(id)).map((row) => String(row.id)));
      } catch (error) {
        const why = unreadable(error);
        if (!why) throw error;
        missing.push(`Session ${id}: ${why}`);
      }
    });
    await read(found);
  };

  if ("sessions" in ask) for await (const ids of ask.sessions) await readSessions(ids);
  else {
    for await (const ids of ask.runs) await read(ids);
    if (ask.whole) await readSessions([...runs.values()].map(({ trace }) => sessionOf(trace)));
    else {
      // A run can start others, such as a tool call that starts a workflow. They belong to it.
      const starters = [...runs.values()].filter(({ trace }) => Number(trace.toolCount) > 0 || trace.kind === "workflow");
      const started: string[] = [];
      await each([...new Set(starters.map(({ trace }) => sessionOf(trace)))], signal, async (id) => {
        const rows = await session(id).catch((error: unknown) => {
          if (unreadable(error)) return [];
          throw error;
        });
        const parents = new Map(rows.map((row) => [String(row.id), str(row.parentTraceId)]));
        for (const row of rows) {
          const seen = new Set<string>();
          for (let at = str(row.parentTraceId); at && !seen.has(at); at = parents.get(at)) {
            seen.add(at);
            if (runs.has(at)) {
              started.push(String(row.id));
              break;
            }
          }
        }
      });
      await read(started);
    }
  }
  listing = false;
  say();

  // What each agent was told to do, in the versions that ran.
  const ran = new Map<string, Set<string>>();
  for (const { trace } of runs.values()) {
    const agent = str(trace.subjectId);
    if (!agent) continue;
    const versions = ran.get(agent) ?? new Set<string>();
    if (str(trace.versionId)) versions.add(String(trace.versionId));
    ran.set(agent, versions);
  }
  const agents: Agent[] = [];
  const optional = async <T>(what: string, work: Promise<T>): Promise<T | undefined> => {
    try {
      return await work;
    } catch (error) {
      const why = unreadable(error, true);
      if (!why) throw error;
      missing.push(`${what}: ${why}`);
    }
  };
  await each([...ran], signal, async ([id, versions]) => {
    const found = await optional(`Agent ${id}`, reads.agent(id, signal));
    if (!found) return;
    const subject = isObj(found.subject) ? found.subject : {};
    const name = str(subject.slug) ?? id;
    const live = list(found.releases).map((release) => ({ ...pick(release, ["channel", "liveVersionId", "updatedAt", "trialVersionId", "trialWeight", "trialStartedAt"]) }));
    // A workflow has none: its steps name their own models.
    const settings = subject.kind === "workflow" ? undefined : await optional(`Settings of ${name}`, reads.settings(id, signal));
    const now = live.flatMap((release) => str(release.liveVersionId) ?? []);
    const contents: Obj[] = [];
    await each([...new Set([...versions, ...now])], signal, async (version) => {
      const answer = await optional(`A version of ${name}`, reads.version(id, version, signal));
      const row = answer && (isObj(answer.version) ? answer.version : answer);
      if (row) contents.push({ ...pick(row, ["id", "number", "status", "origin", "createdAt", "summary", "content"]), ran: versions.has(version), live: now.includes(version) });
    });
    agents.push({
      id, ...pick(subject, ["kind", "slug", "name", "description", "origin"]), model: found.model, releases: live, settings,
      history: list(found.versions).slice(0, 50).map((version) => pick(version, ["id", "number", "status", "origin", "createdAt", "summary"])),
      versions: contents.sort((a, b) => Number(a.number) - Number(b.number)),
    });
  });
  const hashes = new Map<string, string>();
  for (const run of runs.values()) {
    const hash = planHash(run);
    if (hash && str(run.trace.workflow)) hashes.set(hash, String(run.trace.workflow));
  }
  const plans: Obj[] = [];
  await each([...hashes], signal, async ([hash, workflow]) => {
    const found = await optional(`The plan of ${workflow}`, reads.plan(hash, workflow, signal));
    if (found) plans.push(pick(found, ["hash", "workflow", "complete", "firstSeenAt", "plan"]));
  });

  const grouped = new Map<string, Session>();
  for (const [id, run] of [...runs].sort(([, a], [, b]) => time(a.trace.startTime) - time(b.trace.startTime))) {
    const key = sessionOf(run.trace);
    const { version, issues } = extras.get(id)!;
    const entry = grouped.get(key) ?? { id: key, runs: [] };
    entry.runs.push({
      trace: { ...run.trace, ...(isObj(version) && { version: version.number }), issues: list(issues).map((issue) => pick(issue, ["number", "title", "state"])) },
      steps: [...run.steps].sort((a, b) => time(a.startTime) - time(b.startTime)),
    });
    grouped.set(key, entry);
  }

  const keys = new Keys();
  for (const { runs } of grouped.values()) for (const run of runs) {
    keys.learn(run.trace);
    keys.learn(run.steps);
    await breathe(signal);
  }
  keys.learn([agents, plans, about.asked]);
  const called = (name: unknown, otherwise: string) => `${keys.text(str(name) ?? otherwise)},`;
  const out: Session[] = [];
  for (const { id, runs } of grouped.values()) {
    const clean: Run[] = [];
    for (const { trace, steps } of runs) {
      clean.push({
        trace: keys.hide(trace, called(trace.harness ?? trace.workflow, "Run")) as Obj,
        steps: steps.map((step) => keys.hide(step, called(step.name, "Step")) as Obj),
      });
      await breathe(signal);
    }
    out.push({ id: keys.text(id, "Session id"), runs: clean });
  }
  return {
    about: { ...about, asked: keys.text(about.asked) }, madeAt: new Date().toISOString(), sessions: out, missing: [...new Set(missing)],
    agents: agents.map((agent) => keys.hide(agent, called(agent.slug, "Agent")) as Agent),
    plans: plans.map((plan) => keys.hide(plan, called(plan.workflow, "Workflow")) as Obj),
    hidden: keys.list(),
  };
}

// ---- Writing --------------------------------------------------------------

const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,5}(?![\w-])/gi;
const PERSON_FIELD = /^(?:user_?id|from|author|email)$/i;
/** In an app's own note of who somebody is, such as `who: { id, name, email }`. Beside a `userId`, a name can be anything's. */
const WHO_ID = /^(?:id|uid|sub)$/i;
const WHOSE_ID = /^(?:id|uid|sub|user_?id)$/i;
const WHO_NAME = /^(?:name|(?:full|first|last|given|family|display|user|nick)_?name|phone(?:_?number)?)$/i;

/** "person 1", "customer 2" and "email 3" in the place of an app's own ids, the same one throughout the file. */
class Names {
  readonly #as = new Map<string, string>();
  readonly #count = new Map<string, number>();
  readonly #groups = new Set<string>();
  readonly #inText = new Finder(true);
  readonly #anywhere = new Finder(false);

  constructor(data: ExportData) {
    for (const { runs } of data.sessions) for (const { trace } of runs) {
      this.#name(trace.userId);
      if (isObj(trace.trigger)) this.#name(trace.trigger.from);
      if (isObj(trace.groups)) for (const [group, value] of Object.entries(trace.groups)) {
        this.#groups.add(group);
        this.#name(value, group);
      }
      for (const score of list(trace.scores)) this.#name(score.author);
    }
    for (const { runs } of data.sessions) for (const { trace } of runs) this.#meet(trace.metadata);
  }
  #known(value: string) { return this.#as.get(value.includes("@") ? value.toLowerCase() : value); }
  #name(value: unknown, kind = "person"): string {
    const id = str(value);
    if (!id) return "";
    const known = this.#known(id);
    if (known) return known;
    const n = (this.#count.get(kind) ?? 0) + 1;
    this.#count.set(kind, n);
    const name = `${kind} ${n}`;
    this.#learn(id, name);
    // `u:8f3kq21x` is often `8f3kq21x` in the app's own data, and `u%3A8f3kq21x` in an address.
    if (!id.includes("@")) for (const other of [encodeURIComponent(id), ...[...id.matchAll(/[:|/]/g)].map((at) => id.slice(at.index + 1))]) {
      if (other.length >= 6 && !this.#as.has(other)) this.#learn(other, name);
    }
    return name;
  }
  #learn(id: string, name: string) {
    if (id.includes("@")) {
      this.#as.set(id.toLowerCase(), name);
      return;
    }
    this.#as.set(id, name);
    // In a longer text only what can't be a word of it: "acme" stays, "user_8812" goes.
    if (id.length >= 16 && mixed(id)) this.#anywhere.add(id);
    else if (id.length >= 6 && (/[\d_:.-]/.test(id) || id.length >= 12 && /[a-z][A-Z]/.test(id))) this.#inText.add(id);
  }
  /** Who this is about, when it is somebody from the runs. */
  #who(value: Obj, field: RegExp): string | undefined {
    for (const [key, id] of Object.entries(value)) if (field.test(key) && typeof id === "string") {
      const name = this.#known(id);
      if (name?.startsWith("person ")) return name;
    }
  }
  /** Somebody's email address is the same person as their id. */
  #meet(value: unknown) {
    if (Array.isArray(value)) value.forEach((item) => this.#meet(item));
    if (!isObj(value)) return;
    const email = str(value.email), name = email && this.#who(value, WHOSE_ID);
    if (name && !this.#known(email)) this.#learn(email, name);
    for (const item of Object.values(value)) this.#meet(item);
  }
  get people() { return this.#count.get("person") ?? 0; }

  replace(value: unknown, key = ""): unknown {
    if (typeof value === "string") {
      if (PERSON_FIELD.test(key) || this.#groups.has(key)) {
        const whole = this.#known(value);
        if (whole) return whole;
      }
      const text = value.includes("@") ? value.replace(EMAIL, (email) => this.#name(email, "email")) : value;
      return this.#inText.replace(this.#anywhere.replace(text, (id) => this.#as.get(id)!), (id) => this.#as.get(id)!);
    }
    if (Array.isArray(value)) return value.map((item) => this.replace(item, key));
    if (!isObj(value)) return value;
    const who = this.#who(value, WHO_ID);
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [this.replace(key), who && item && typeof item === "string" && (WHO_NAME.test(key) || WHO_ID.test(key) && this.#known(item) === who) ? who : this.replace(item, key)]));
  }
}

/** What a field is, and not what somebody wrote. It stays when the words are left out. */
const PLAIN_FIELD = /(?:^|[._])(?:role|type|status|model|provider|modelId|toolName|tool_name|toolCallId|tool_call_id|tool_use_id|callId|spanId|traceId|finishReason|finish_reason|stopReason|stop_reason|mediaType|mimeType|stepKey|planHash)$/;
const LEFT_OUT = /^\[(?:hidden key(?: \d+)?|[\w.+/-]+, [\d,]+ KB, left out)\]$/;
function withoutWords(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if (!value || LEFT_OUT.test(value) || PLAIN_FIELD.test(key) && /^[\w.:/@+-]{1,120}$/.test(value)) return value;
    return `[${value.length.toLocaleString("en-US")} characters]`;
  }
  if (Array.isArray(value)) return value.map((item) => withoutWords(item, key));
  return isObj(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutWords(item, key)])) : value;
}

/** The instructions and tools that each model call carries again. */
function withoutInstructions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutInstructions);
  if (!isObj(value)) return value;
  if (value.role === "system" || value.role === "developer") return { role: value.role, content: "[instructions, left out]" };
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, /^(?:instructions|system|systemPrompt|system_prompt)$/.test(key) && item ? "[instructions, left out]" : key === "tools" && Array.isArray(item) ? `[${item.length} tools, left out]` : withoutInstructions(item)]));
}

/** Nothing said about a field is less to read than `null`. */
function full(row: Obj): Obj {
  return Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== null && value !== undefined && value !== "" && !(value === 0 && key !== "durationMs")
    && !(Array.isArray(value) && !value.length) && !(isObj(value) && !Object.keys(value).length)));
}

const RUN_WORDS = ["input", "output", "metadata"] as const;
const STEP_WORDS = ["input", "output", "attributes"] as const;
const SCORE_FIELDS = ["spanId", "name", "value", "label", "comment", "source", "author", "createdAt", "selection", "tags", "expected"] as const;

const README = "Runs of AI agents, exported from LittleDB for debugging. `sessions` holds each session with its runs in order, and each run its steps (model calls, tool calls, sub-agents). " +
  "A run that another one started names it in parentTraceId and parentSpanId. `agents` holds the instructions, tools and settings of the versions that ran. Times are UTC, costs US dollars. " +
  "A field that was empty is left out. Keys and sign-ins were replaced with [hidden key N], where the same number is the same key. Each step is one line, so the file can be searched line by line.";

/** The file, and what it holds. Changing an option needs no new reading. */
export async function buildExport(data: ExportData, options: ExportOptions, signal?: AbortSignal): Promise<ExportFile> {
  const names = new Names(data);
  const person = <T>(value: T, field = ""): T => options.people ? value : names.replace(value, field) as T;
  const counts: ExportCounts = { sessions: data.sessions.length, runs: 0, steps: 0, errors: 0, agents: data.agents.length, people: 0 };
  const words = (row: Obj, fields: readonly string[]) => {
    const out = { ...row };
    for (const field of fields) {
      if (out[field] === undefined) continue;
      if (!options.agents) out[field] = withoutInstructions(out[field]);
      if (!options.words) out[field] = withoutWords(out[field], field);
    }
    return out;
  };
  const line = (row: Obj) => JSON.stringify(person(full(row)));

  const body: string[] = [];
  const pieces: ExportPiece[] = [];
  // The first part of the file comes last, when everything has been counted.
  const piece = (from: number, about: Omit<ExportPiece, "from" | "to">) => pieces.push({ ...about, from: from + 1, to: body.length + 1 });
  const rows = (name: string, lines: { title: string; text: string }[]) => {
    body.push(`${JSON.stringify(name)}: [${lines.length ? "\n" : ""}`);
    for (const [i, { title, text }] of lines.entries()) {
      if (i) body.push(",\n");
      body.push(text);
      piece(body.length - 1, { title });
    }
    body.push(`${lines.length ? "\n" : ""}],\n`);
  };
  rows("agents", data.agents.map(({ settings, versions, ...agent }) => ({
    title: `${str(agent.slug) ?? agent.id}, the ${agent.kind === "workflow" ? "workflow" : "agent"}`,
    text: line(options.agents ? { ...agent, settings, versions }
      : { ...agent, versions: versions.map(({ content: _content, summary: _summary, ...version }) => version), history: undefined }),
  })));
  rows("workflowPlans", options.agents ? data.plans.map((plan) => ({ title: `${str(plan.workflow) ?? "Workflow"}, its plan`, text: line(plan) })) : []);

  body.push('"sessions": [\n');
  let last = performance.now();
  for (const [c, { id, runs }] of data.sessions.entries()) {
    body.push(`${c ? ",\n" : ""}{"id":${JSON.stringify(person(id))},"runs":[\n`);
    for (const [r, { trace, steps }] of runs.entries()) {
      if (r) body.push(",\n");
      const from = body.length;
      const { projectId: _project, sessionKey: _session, statusExplicit: _explicit, createdAt: _created, updatedAt: _updated, scores, ...row } = trace;
      if (!options.words && isObj(row.trigger)) row.trigger = { ...row.trigger, ...(row.trigger.label ? { label: withoutWords(row.trigger.label) } : {}) };
      const said = words(row, RUN_WORDS);
      const head = line({ ...said, scores: list(scores).map((score) => full(words(pick(score, SCORE_FIELDS), ["comment", "selection", "expected"]))) });
      body.push(`${head.slice(0, -1)},"steps":[`);
      for (const [s, step] of steps.entries()) {
        const { traceId: _run, projectId: _in, endTime: _end, createdAt: _created, updatedAt: _updated, ...rest } = step;
        body.push(`${s ? "," : ""}\n${line(words(rest, STEP_WORDS))}`);
        if (step.status === "error") counts.errors++;
      }
      body.push("]}");
      piece(from, {
        title: str(trace.harness) ?? str(trace.workflow) ?? str(trace.name) ?? String(trace.id), at: str(trace.startTime), status: str(trace.status),
        ...(said.input ? { words: person(typeof said.input === "string" ? said.input : JSON.stringify(said.input)).slice(0, 200) } : {}),
      });
      counts.runs++;
      counts.steps += steps.length;
      if (trace.status === "error" && !steps.some((step) => step.status === "error")) counts.errors++;
      // Give the page a turn about ten times a second, not after each of thousands of runs.
      if (performance.now() - last > 80) {
        await breathe(signal);
        last = performance.now();
      }
    }
    body.push("]}");
  }
  body.push("\n]\n}\n");
  counts.people = options.people ? 0 : names.people;

  const head = {
    format: "littledb-export", formatVersion: 1, readMe: README, madeAt: data.madeAt, littledb: data.about.littledb, project: data.about.project,
    asked: person(data.about.asked),
    leftOut: [
      ...(options.words ? [] : ["What was said, and what went in and out of tools. [N characters] stands in its place. Error messages are kept."]),
      ...(options.agents ? [] : ["The agents' instructions, tools and settings"]),
      ...(options.people ? [] : ["The app's ids for people and groups, and email addresses. \"person 1\" or \"email 1\" stands in their place, the same one throughout."]),
      "The bytes of pictures and files",
    ],
    counts, hiddenKeys: person(data.hidden), notIncluded: person(data.missing),
  };
  return { counts, pieces, parts: [`${JSON.stringify(head, null, 1).slice(0, -2)},\n`, ...body] };
}

export function exportFileName(project: string, madeAt: string) {
  return `littledb-${project.replace(/[^\w-]+/g, "-")}-${madeAt.slice(0, 16).replace("T", "-").replace(":", "")}.json`;
}
