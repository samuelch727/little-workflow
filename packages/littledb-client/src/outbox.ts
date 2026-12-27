// The client's `dir` on disk. The only part of the client that needs a file system, so
// `client.ts` loads it only when an app sets `dir`.
import { randomUUID, scrypt } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { LittleDBErrorHandler } from "./exporter.js";
import { isRecord } from "./util.js";

/** One request LittleDB has not taken, as it goes over the wire. */
export type Unsent = { readonly path: "/ingest" | "/feedback"; readonly body: unknown };

export type Outbox = {
  /** Keep a request for later. Synchronous, so it is on disk before the process can exit. False when the disk refused it. */
  save(unsent: Unsent): boolean;
  /** Say once per outage how many requests wait, and where. */
  warn(reason: unknown): void;
  /** Is anything waiting for this LittleDB and key? */
  waiting(): boolean;
  /**
   * Hand over what waits for `path`, oldest first, while `send` answers true (sent, or not worth
   * keeping). `busy`: another process is sending it.
   */
  send(path: Unsent["path"], send: (body: unknown) => Promise<boolean>): Promise<"done" | "stopped" | "busy">;
};

/** `last-live.json`: the last live answer of each subject, for a process that starts while LittleDB is away. */
export type LastLive = {
  read(): Record<string, unknown>;
  write(entries: Readonly<Record<string, unknown>>): Promise<void>;
};

/** A sender touches its mark four times in this time, so only a process that died is overtaken. */
const SENDER_GONE_MS = 60_000;

const codeOf = (error: unknown) => (error as { code?: unknown } | undefined)?.code;

export async function openDir(
  dir: string,
  to: { readonly url: string; readonly apiKey: string },
  onError: LittleDBErrorHandler,
): Promise<{ outbox: Outbox; lastLive: LastLive }> {
  const root = resolve(dir);
  // One address and one key: a key belongs to one project, and nothing LittleDB answers to every key
  // names that project. A slow hash, so the folder is no quick test for guesses at a key.
  const destination = (await promisify<string, string, number, Buffer>(scrypt)(to.apiKey, to.url, 16)).toString("hex");
  return { outbox: createOutbox(root, destination, onError), lastLive: createLastLive(root, destination) };
}

/** The folder holds what people wrote, so it keeps itself out of git. */
function prepare(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(root, ".gitignore"), "*\n", { flag: "wx" });
  } catch {
    /* It is there already. */
  }
}

/** Replace a file whole, so no reader ever sees half of it. */
function replace(file: string, text: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function createOutbox(root: string, destination: string, onError: LittleDBErrorHandler): Outbox {
  const everyone = join(root, "unsent");
  const folder = join(everyone, destination);
  const sender = join(folder, "sending");
  // Two clients can save in the same millisecond, also from containers that share a process id.
  const writer = randomUUID().slice(0, 8);
  let sequence = 0;
  let time = 0;
  let warned = false;
  let lookedAround = false;
  const failed = (error: unknown) => onError(error, { operation: "dir" });

  const list = (directory: string): string[] => {
    try {
      return readdirSync(directory).sort();
    } catch (error) {
      if (codeOf(error) !== "ENOENT") failed(error);
      return [];
    }
  };
  const requests = (directory: string, ending = ".json") => list(directory).filter((name) => name.endsWith(ending));
  const endingOf = (path: Unsent["path"]) => `-${path.slice(1)}.json`;

  /** What another key or address left here is not ours to send or to delete. */
  function noticeOthers(): void {
    if (lookedAround) return;
    lookedAround = true;
    for (const name of list(everyone)) {
      const count = name === destination ? 0 : requests(join(everyone, name)).length;
      if (count === 0) continue;
      onError(new Error(
        `${join(everyone, name)} holds ${count} unsent request${count === 1 ? "" : "s"} for another LittleDB address or key. This app leaves them there. ` +
        "To send them, start it once with the address and key they were saved with. Or delete the folder.",
      ), { operation: "unsent.other" });
    }
  }

  /**
   * One sender at a time: with two, a slow copy of an older request could arrive after a newer one
   * and put the older words back.
   */
  function claim(): "mine" | "busy" | "unusable" {
    try {
      if (Math.abs(Date.now() - statSync(sender).mtimeMs) < SENDER_GONE_MS) return "busy";
      rmSync(sender, { force: true });
    } catch {
      /* Nobody is sending. */
    }
    try {
      writeFileSync(sender, "", { flag: "wx", mode: 0o600 });
      return "mine";
    } catch (error) {
      if (codeOf(error) === "EEXIST") return "busy";
      failed(error);
      return "unusable";
    }
  }

  return {
    save({ path, body }) {
      try {
        prepare(root);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        // Never back in time, so a corrected clock can't put a newer request first.
        time = Math.max(time, Date.now());
        const name = [String(time).padStart(15, "0"), String(sequence++).padStart(9, "0"), writer].join("-");
        replace(join(folder, `${name}${endingOf(path)}`), JSON.stringify(body));
        return true;
      } catch (error) {
        failed(error);
        return false;
      }
    },
    warn(reason) {
      const count = requests(folder).length;
      if (warned || count === 0) return;
      warned = true;
      onError(new Error(
        `LittleDB did not take ${count} request${count === 1 ? "" : "s"}. What waits in ${folder} is sent later. ${reason instanceof Error ? reason.message : String(reason)}`,
        { cause: reason },
      ), { operation: "unsent" });
    },
    waiting: () => requests(folder).length > 0,
    async send(path, send) {
      noticeOthers();
      if (requests(folder).length === 0) warned = false;
      const ending = endingOf(path);
      if (requests(folder, ending).length === 0) return "done";
      const claimed = claim();
      // A folder that can't be written can't be emptied either: leave it, and go on without it.
      if (claimed !== "mine") return claimed === "busy" ? "busy" : "done";
      const alive = setInterval(() => {
        try { utimesSync(sender, new Date(), new Date()); } catch { /* Only a mark. */ }
      }, SENDER_GONE_MS / 4);
      alive.unref();
      try {
        // Listed after the claim, and again at the end: another process may have added one meanwhile.
        for (let names = requests(folder, ending); names.length > 0; names = requests(folder, ending)) {
          for (const name of names) {
            const file = join(folder, name);
            const body = read(file);
            if (body !== undefined && !(await send(body))) return "stopped";
            rmSync(file, { force: true });
          }
        }
      } catch (error) {
        failed(error);
      } finally {
        clearInterval(alive);
        try { rmSync(sender, { force: true }); } catch { /* It counts as gone after a minute. */ }
      }
      return "done";
    },
  };

  /** Undefined when the file is gone or no longer JSON: then there is nothing left to send. */
  function read(file: string): unknown {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (codeOf(error) === "ENOENT") return undefined;
      if (!(error instanceof SyntaxError)) throw error;
      failed(error);
      return undefined;
    }
  }
}

function createLastLive(root: string, destination: string): LastLive {
  const file = join(root, "last-live.json");
  const own = `${destination}\u0000`;
  const load = (): Record<string, unknown> => {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(saved) && isRecord(saved.entries) ? saved.entries : {};
  };
  return {
    read() {
      try {
        // Another project's version must never run here.
        return Object.fromEntries(Object.entries(load()).flatMap(([key, value]) => (key.startsWith(own) ? [[key.slice(own.length), value]] : [])));
      } catch (error) {
        if (codeOf(error) === "ENOENT") return {};
        throw error;
      }
    },
    async write(entries) {
      let others: [string, unknown][] = [];
      try {
        others = Object.entries(load()).filter(([key]) => !key.startsWith(own));
      } catch {
        /* None yet, or unreadable: this write starts it again. */
      }
      prepare(root);
      replace(file, `${JSON.stringify({
        savedAt: new Date().toISOString(),
        entries: Object.fromEntries([...others, ...Object.entries(entries).map(([key, value]) => [`${own}${key}`, value])]),
      }, null, 2)}\n`);
    },
  };
}
