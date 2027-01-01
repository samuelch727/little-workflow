import { harnessToolContext, withEffect, type HarnessToolExecutionContext } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { wordsIn, type Words } from "../../lib/office/read.ts";
import { fileInZip, isZip, namesInZip } from "../../lib/zips.ts";

type Files = HarnessToolExecutionContext["files"];
type Read = { file: string; name: string } & Words;

/**
 * Reads files that the person gave the assistant, or that it made in its shell. The assistant runs this itself and not
 * the person's page, so a workflow and a helper can read files too.
 */
export const readFiles = () => withEffect(tool({
  description: "Read the words of files: PDF, Word, Excel, PowerPoint, and everything that is text. Give it a file, a folder, or a zip with all that is in it, such as /attachments/applicants.zip. "
    + "You get one entry for each file. When `scan` is true, there are pages in it that are pictures, and their words are missing: see them with look. `problem` says why a file can't be read.",
  inputSchema: z.object({
    paths: z.array(z.string()).min(1).describe("Where the files are. One file in a zip is /attachments/applicants.zip/Ada_CV.pdf."),
  }),
  outputSchema: z.object({
    files: z.array(z.object({
      file: z.string().describe("Where it is, different for each file"), name: z.string(), text: z.string(),
      scan: z.boolean().optional(), problem: z.string().optional(),
    })),
  }),
  execute: async ({ paths }, options) => {
    const { files } = harnessToolContext(options), found: Read[] = [];
    for (const path of paths) for await (const each of within(files, path.replace(/\/+$/u, ""))) {
      options.abortSignal?.throwIfAborted();
      if (!found.some(({ file }) => file === each.file)) found.push(each);
    }
    return { files: found };
  },
}), "read");

/** The file at a place, or all of them when it is a folder or a zip. */
async function* within(files: Files, path: string): AsyncGenerator<Read> {
  const [, zip, inside] = /^(.+?\.zip)\/(.+)$/iu.exec(path) ?? [];
  const at = zip ?? path, data = await files.read(at).then(({ content }) => content, (error: NodeJS.ErrnoException) => error);
  if (data instanceof Uint8Array) return yield* opened(at, data, inside);
  const listed = zip ? [] : (await files.list(at, { recursive: true }).catch(() => [])).filter(({ kind }) => kind === "file");
  if (!listed.length) yield { file: path, name: nameOf(path), text: "", problem: data.code === "EFBIG" ? tooLarge(at) : "There is no such file or folder here. A file that a command makes in the same step is there in the next one. When your shell has it somewhere else, copy it to /session with cp." };
  for (const { path } of listed) yield* within(files, path);
}

async function* opened(file: string, data: Uint8Array, inside?: string): AsyncGenerator<Read> {
  const say = (problem: string) => ({ file, name: nameOf(file), text: "", problem });
  if (!isZip(file)) return yield { file, name: nameOf(file), ...await wordsIn(file, data) };
  try {
    const names = namesInZip(data), within = names.filter(name => inside === undefined || name === inside || name.startsWith(`${inside}/`) || isZip(name) && inside.startsWith(`${name}/`));
    if (!within.length) yield say(inside === undefined ? "There is nothing in this zip." : `There is no file "${inside}" in this zip.`);
    for (const name of within) yield* opened(`${file}/${name}`, fileInZip(data, name), isZip(name) && inside?.startsWith(`${name}/`) ? inside.slice(name.length + 1) : undefined);
  } catch (error) { yield say((error as Error).message); }
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const tooLarge = (path: string) => isZip(path)
  ? `This zip is too large to read at once. Take the files out first, with unzip ${path} -d /session/files, and read that folder.` : "This file is too large to read here.";
