import { fork, type ChildProcess } from "node:child_process";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { Found, Order, Place, Report, Work } from "./function-runner.ts";

// The programs that run the functions of the pages, and that open their databases. This app's own program never does
// either, so a slow question holds nobody up. See `function-runner.ts`.

type Waiting = { program: ChildProcess; timeZone: string | null; store?: string; leaves?: NodeJS.Timeout };
/** The programs that wait for something to do. Next.js loads this file more than once, so they are kept outside it. */
const idle = (globalThis as { idlePrograms?: Waiting[] }).idlePrograms ??= [];
/** So many go on waiting, and for so long, in milliseconds. Each takes about 100 MB, and starting one less than a second. */
const ready = 3, patience = 60_000;

/** So many work at once: they get a quarter of the computer's memory. When all pages are opened at the same moment, such as after the app was away, the others wait for a place. */
const most = Math.max(4, Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 4 / 100e6));
const places = (globalThis as { programPlaces?: { taken: number; waiting: (() => void)[] } }).programPlaces ??= { taken: 0, waiting: [] };
async function inPlace<Result>(work: () => Promise<Result>) {
  if (places.taken < most) places.taken++;
  else await new Promise<void>(resolve => places.waiting.push(resolve));
  try { return await work(); } finally {
    const next = places.waiting.shift();
    if (next) next(); else places.taken--;
  }
}

/** A program does one thing at a time, because one that waits for a slow server would hold up the others in it. It keeps the time zone that it began with. One that had the same database last may still be signed in there. */
function takeProgram(timeZone: string | null, store?: string) {
  const suit = idle.filter(each => each.timeZone === timeZone && each.program.connected), waits = suit.find(each => each.store === store) ?? suit[0];
  if (waits) return take(waits);
  const program = fork(join(/* turbopackIgnore: true */ process.cwd(), "lib", "function-runner.ts"), { env: { NODE_ENV: "production", ...timeZone && { TZ: timeZone } }, execArgv: ["--disable-warning=ExperimentalWarning"] });
  // Without this, one that can't be started, or doesn't listen any more, would end the app.
  program.on("error", () => {});
  // The app can stop while the program waits.
  program.unref();
  program.channel?.unref();
  return program;
}

function take(waits: Waiting) {
  clearTimeout(waits.leaves);
  idle.splice(idle.indexOf(waits), 1);
  return waits.program;
}
/** A program ends by itself when the app lets go of it. */
function letGo(waits: Waiting) {
  const program = take(waits);
  if (program.connected) program.disconnect();
}

type Options = {
  timeZone: string | null;
  /** The program is ended after this. */
  seconds: number;
  /** Looks up what a function asks of the company's data. */
  find?: (source: string, query: unknown) => Promise<Omit<Found, "read">>;
};

/** Has a program do something, and gives its report. What went wrong there is an error here. */
export const inProgram = (order: Order | { store: Place; work: Work }, options: Options) => inPlace(() => reportOf(order, options));

async function reportOf(order: Order | { store: Place; work: Work }, { timeZone, seconds, find }: Options) {
  const store = typeof order.store === "object" ? order.store.address : undefined, program = takeProgram(timeZone, store);
  let late = false, failed = (_error: Error) => {};
  const timer = setTimeout(() => { late = true; program.kill("SIGKILL"); }, seconds * 1000);
  const report = await new Promise<Exclude<Report, { read: number }>>(resolve => {
    program.on("message", async (report: Report) => {
      if (!("read" in report)) return resolve(report);
      const found: Found = { read: report.read, ...await find!(report.source, report.query) };
      if (program.connected) program.send(found);
    });
    program.on("exit", () => resolve({ error: late ? `It took longer than ${seconds} seconds.` : "It stopped before it had an answer." }));
    failed = ({ message }) => {
      if (program.connected) program.disconnect();
      resolve({ error: `The program for it could not be started. ${message}` });
    };
    program.on("error", failed);
    program.send({ seconds, ...order });
  });
  clearTimeout(timer);
  program.removeAllListeners("message").removeAllListeners("exit").off("error", failed);
  const waits: Waiting = { program, timeZone, store };
  waits.leaves = setTimeout(letGo, patience, waits).unref();
  idle.push(waits);
  if (idle.length > ready) letGo(idle[0]!);
  if ("error" in report) throw new Error(report.error);
  return report;
}
