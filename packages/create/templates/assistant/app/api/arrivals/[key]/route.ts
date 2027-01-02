import { arrive, inputWith } from "../../../../lib/arrivals.ts";
import { answer } from "../../../../lib/guard.ts";
import { Refused } from "../../../../lib/refused.ts";

/** In characters. */
const longest = 1_000_000;

/** Something outside sends here, and no browser: the key in the address says for whom. It says only whether it came in. */
export const POST = (request: Request, { params }: { params: Promise<{ key: string }> }) => answer(async () => {
  const input = inputWith((await params).key), { page, taken } = await arrive(input, await sentIn(request));
  return Response.json(taken ? { taken } : { taken, message: page ? "It came in, but the page can't read it. Open the page to see why." : "It came in, and waits for a page that takes it." }, { status: taken ? 200 : 202 });
});

const noFiles = "Only text can come in here, and no files.";

/** Whatever it is, the function gets an object. Words that are no JSON and no form are a `text`, and a JSON of another kind is a `value`. */
async function sentIn(request: Request): Promise<Record<string, unknown>> {
  const isForm = /^(?:multipart\/form-data|application\/x-www-form-urlencoded)/iu.test(request.headers.get("content-type") ?? "");
  const sent = isForm ? Object.fromEntries(await request.formData()) : wordsIn(await request.arrayBuffer());
  if (isForm && Object.values(sent).some(value => typeof value !== "string")) throw new Refused(415, noFiles);
  if (JSON.stringify(sent).length > longest) throw new Refused(413, "This is too much at once.");
  return sent;
}

function wordsIn(bytes: ArrayBuffer): Record<string, unknown> {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new Refused(415, noFiles); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return text.trim() ? { text } : {}; }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { value };
}
