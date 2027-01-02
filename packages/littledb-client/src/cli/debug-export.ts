import { safeMessage } from "../network-diagnostics.js";
import { CliError } from "./auth.js";
import { tableCell } from "./format.js";
import { saveDownload, type ProjectApi } from "./project-files.js";
import { buildExport, collectExport, exportFileName, hiddenPlaces, type ExportAsk, type ExportCounts, type ExportData, type ExportReads } from "./trace-export.js";

type Row = Record<string, unknown>;
type RunPage = { traces: Row[]; nextCursor: string | null };
const plain = (text: string) => safeMessage(tableCell(text));
const many = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** `traces export --full`: the same file as "Export for debugging" on LittleDB's pages. */
export async function exportForDebugging(
  flags: Record<string, string | undefined>, query: Record<string, string>, request: ProjectApi, status: (line: string) => void, stdout: NodeJS.WritableStream,
) {
  for (const flag of ["full", "whole-sessions", "real-ids"]) if (flags[flag] !== undefined && flags[flag] !== "true") throw new CliError(`--${flag} takes no value.`);
  const leaveOut = flags["leave-out"]?.split(",").map((part) => part.trim()) ?? [];
  if (leaveOut.some((part) => part !== "words" && part !== "instructions")) throw new CliError("--leave-out expects words, instructions or both with a comma.");
  const { sessionId, ids, since } = query;
  if (!sessionId && !ids && !since) throw new CliError("Say what to export: --session <id>, --ids <ids> or --since 24h.");

  const get = <T>(path: string, signal: AbortSignal) => request<T>("GET", path, undefined, signal);
  const id = encodeURIComponent;
  const reads: ExportReads = {
    session: (session, signal) => get(`/sessions/${id(session)}`, signal),
    sessionRuns: (session, cursor, signal) => get(`/traces?${new URLSearchParams({ sessionId: session, limit: "200", ...(cursor ? { cursor } : {}) })}`, signal),
    run: (run, signal) => get(`/traces/${id(run)}`, signal),
    agent: (ref, signal) => get(`/subjects/${id(ref)}`, signal),
    settings: (ref, signal) => get(`/subjects/${id(ref)}/settings`, signal),
    version: (ref, version, signal) => get(`/subjects/${id(ref)}/versions/${id(version)}`, signal),
    plan: (hash, workflow, signal) => get(`/workflow-plans/${id(hash)}?${new URLSearchParams({ workflow })}`, signal),
  };
  async function* matching(signal: AbortSignal) {
    let cursor: string | null = null;
    do {
      const page: RunPage = await get<RunPage>(`/traces?${new URLSearchParams({ ...query, limit: "200", ...(cursor ? { cursor } : {}) })}`, signal);
      yield page.traces.map((row) => String(row.id));
      if (page.nextCursor !== null && page.nextCursor === cursor) throw new CliError("LittleDB did not advance the export.");
      cursor = page.nextCursor;
    } while (cursor);
  }
  const session = sessionId && Object.keys(query).length === 1 ? sessionId : undefined;
  const whole = flags["whole-sessions"] !== undefined;
  const asked = session ? `The session ${session}` : `Runs where ${Object.entries(query).map(([name, value]) => `${name} = ${value}`).join("; ")}${whole ? ", with their whole sessions" : ""}`;
  const project = flags.project ?? process.env.LITTLEDB_PROJECT ?? "";

  const madeAt = new Date();
  const out = flags.out ?? exportFileName(project || "export", madeAt.toISOString());
  let saved: { data: ExportData; counts: ExportCounts; bytes: number } | undefined;
  await saveDownload(async function* (_directory, signal) {
    const ask: ExportAsk = session ? { sessions: [[session]] } : { runs: matching(signal), whole };
    let told = Date.now();
    const data = await collectExport(reads, ask, { asked, project, littledb: { exportedFrom: "the littledb command" } }, signal, ({ read, found }) => {
      if (Date.now() - told < 5_000) return;
      told = Date.now();
      status(`${read.toLocaleString("en-US")} of ${many(found, "run")} read`);
    });
    if (!data.sessions.length) throw new CliError(data.missing.length ? plain(data.missing.join(". ")) : "No runs match.");
    const { parts, counts } = await buildExport(data, { words: !leaveOut.includes("words"), agents: !leaveOut.includes("instructions"), people: flags["real-ids"] !== undefined }, signal);
    saved = { data, counts, bytes: parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0) };
    yield* parts;
  }, out, stdout);

  const { data, counts, bytes } = saved!;
  status(`Saved ${many(counts.sessions, "session")}, ${many(counts.runs, "run")} and ${many(counts.steps, "step")} to ${plain(out)} (${Math.ceil(bytes / 1024).toLocaleString("en-US")} KB).`);
  for (const what of data.missing) status(`Not in it: ${plain(what)}`);
  status(data.hidden.length ? `${many(data.hidden.length, "key or sign-in").replace("key or sign-ins", "keys and sign-ins")} hidden:` : "No keys or sign-ins found.");
  for (const { where, keys, times } of hiddenPlaces(data.hidden)) status(`  ${keys.length > 1 ? many(keys.length, "key") : `[hidden key ${keys[0]}]`} ${many(times, "time")}: ${plain(where)}`);
  if (!leaveOut.includes("words")) status("Messages are in it as they were written. Look through the file before you share it, or leave them out with --leave-out words.");
}
