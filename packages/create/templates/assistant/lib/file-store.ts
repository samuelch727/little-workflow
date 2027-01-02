import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AwsClient } from "aws4fetch";
import { dataFolder } from "./db.ts";

// Where the files of the documents are, and those that people put into pages. The database only knows their names. That is a folder beside the database, or a
// storage that speaks S3 when FILES_S3 has its address, such as Cloudflare R2, Amazon S3, or a MinIO of your own.

type Store = { put(name: string, data: Uint8Array): Promise<void>; get(name: string): Promise<Uint8Array<ArrayBuffer> | undefined>; remove(name: string): Promise<void> };

// `turbopackIgnore` keeps the build from packing the whole project because of this path.
const pathOf = (name: string) => join(/* turbopackIgnore: true */ dataFolder, "files", name.includes("/") ? "" : name.slice(0, 2), name);
const folder: Store = {
  async put(name, data) {
    await mkdir(dirname(pathOf(name)), { recursive: true });
    await writeFile(pathOf(name), data);
  },
  get: name => readFile(pathOf(name)).then(data => new Uint8Array(data), error => { if (error.code === "ENOENT") return undefined; throw error; }),
  remove: name => rm(pathOf(name), { force: true }),
};

/** `address` has the bucket and, if you like, a folder in it: `https://account.r2.cloudflarestorage.com/pebble/company-1`. */
function bucket(address: string): Store {
  const { FILES_S3_KEY: accessKeyId, FILES_S3_SECRET: secretAccessKey, FILES_S3_REGION: region = "auto" } = process.env;
  if (!accessKeyId || !secretAccessKey) throw new Error("FILES_S3 also needs FILES_S3_KEY and FILES_S3_SECRET.");
  const client = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3" });
  const call = async (name: string, init?: RequestInit) => {
    const response = await client.fetch(`${address.replace(/\/+$/u, "")}/${name}`, init);
    if (!response.ok && response.status !== 404) throw new Error(`The file storage answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response;
  };
  return {
    async put(name, data) {
      const { status } = await call(name, { method: "PUT", body: new Uint8Array(data), headers: { "content-type": "application/octet-stream" } });
      // A missing file is an answer. A missing bucket is not.
      if (status === 404) throw new Error("The file storage has no such bucket. Check FILES_S3.");
    },
    async get(name) { const response = await call(name); return response.ok ? new Uint8Array(await response.arrayBuffer()) : undefined; },
    async remove(name) { await call(name, { method: "DELETE" }); },
  };
}

const { FILES_S3 } = process.env;
const store = FILES_S3 ? bucket(FILES_S3) : folder;

/** Keeps a file and answers its name. A file never changes: what comes after it has a name of its own. With `folder`, such as `pages/4f1c`, it is apart from the others. */
export async function keepFile(data: Uint8Array, folder?: string) {
  const name = `${folder ? `${folder}/` : ""}${randomUUID()}`;
  await store.put(name, data);
  return name;
}
export const readFileOf = (name: string) => store.get(name);
/** Answers the names of those that are still there, because the storage did not answer. */
export const dropFiles = (names: string[]): Promise<string[]> => Promise.all(names.map(name => store.remove(name).then(() => [], error => { console.error("A file could not be deleted:", error); return [name]; }))).then(left => left.flat());
