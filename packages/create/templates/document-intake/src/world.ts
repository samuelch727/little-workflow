import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryFs, type IFileSystem } from "just-bash";
import { localWorld, virtualWorld } from "@little-stack/workflow";
import type { IntakeWorld } from "../workflows/intake/workflow.ts";
import type { Accounts, IntakeResult, LedgerEntry, PurchaseOrder, Supplier } from "../workflows/intake/validate.ts";

const seedPath = new URL("../world/", import.meta.url);
export const localDataDir = fileURLToPath(new URL("../.data/", import.meta.url));

async function readSeed<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, seedPath), "utf8"));
}

export async function readSeeds(): Promise<Accounts> {
  const [suppliers, orders, ledger] = await Promise.all([
    readSeed<Supplier[]>("suppliers.json"),
    readSeed<PurchaseOrder[]>("purchase-orders.json"),
    readSeed<LedgerEntry[]>("ledger.json"),
  ]);
  return { suppliers, orders, ledger };
}

export async function readInbox(document: string): Promise<string> {
  if (!/^inv-\d{4}\.txt$/u.test(document)) throw new Error("Choose a fictional invoice from world/inbox.");
  // The inbox is part of the example project. Other paths and symlinks are outside the demo.
  const inbox = new URL("inbox/", seedPath);
  const files = await readdir(inbox, { withFileTypes: true });
  if (!files.some(file => file.name === document && file.isFile())) throw new Error("Fictional invoice not found.");
  return readFile(new URL(document, inbox), "utf8");
}

type IntakeFiles = {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
};

function accountsWorld(seed: Accounts, files: IntakeFiles, directory: string, readDocument: IntakeWorld["readDocument"]): IntakeWorld {
  async function readRows<T>(name: string, fallback: T[]): Promise<T[]> {
    try {
      return JSON.parse(await files.readFile(join(directory, name), "utf8"));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return fallback;
      throw error;
    }
  }

  async function append<T>(name: string, fallback: T[], row: T) {
    const target = join(directory, name);
    const temp = target + "." + randomUUID() + ".tmp";
    const rows = await readRows(name, fallback);
    try {
      await files.writeFile(temp, JSON.stringify([...rows, row], null, 2) + "\n");
      await files.rename(temp, target);
    } catch (error) {
      await files.unlink(temp).catch(() => {});
      throw error;
    }
  }

  return {
    readDocument,
    async accounts() {
      return { ...seed, ledger: await readRows("ledger.json", seed.ledger) };
    },
    async save(result) {
      if (result.status === "booked") await append("ledger.json", seed.ledger, result.record);
      else await append<IntakeResult>("review.json", [], result);
    },
  };
}

export async function withLocalWorld<T>(seed: Accounts, run: (world: ReturnType<typeof localWorld>, data: IntakeWorld) => Promise<T>) {
  await mkdir(localDataDir, { recursive: true });
  const lock = join(localDataDir, ".intake-lock");
  // Only one writer can validate and record against the same ledger at once.
  await mkdir(lock);
  try {
    return await run(localWorld({ dataDir: localDataDir }), accountsWorld(seed, { readFile, writeFile, rename, unlink }, localDataDir, readInbox));
  } finally {
    await rmdir(lock);
  }
}

export function isolatedWorld(seed: Accounts) {
  const fs = new InMemoryFs({ "/ledger.json": JSON.stringify(seed.ledger), "/review.json": "[]" });
  const world = virtualWorld({ fs, dataDir: "/runs" });
  return { world, data: isolatedData(fs, seed), fs };
}

export function isolatedData(fs: IFileSystem, seed: Accounts): IntakeWorld {
  const files = { readFile: fs.readFile.bind(fs), writeFile: fs.writeFile.bind(fs), rename: fs.mv.bind(fs), unlink: fs.rm.bind(fs) };
  return accountsWorld(seed, files, "/", async () => {
    throw new Error("An isolated run needs the fixture's text in its input.");
  });
}
