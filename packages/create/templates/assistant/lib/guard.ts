import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { personFrom, type Person } from "./people.ts";
import { Refused } from "./refused.ts";

type Context<Params> = { params: Promise<Params> };

/** A route anyone can call from this app's own pages. */
export function anyone(handle: (request: Request) => Promise<Response>) {
  return async (request: Request) => answer(async () => {
    checkOrigin(request);
    return handle(request);
  });
}

/** A route for a signed-in person. */
export function signedIn<Params = object>(handle: (request: Request, person: Person, params: Params) => Promise<Response>) {
  return async (request: Request, context: Context<Params>) => answer(async () => {
    const person = await personFrom(request.headers);
    if (!person) throw new Refused(401, "Sign in first.");
    checkOrigin(request);
    return handle(request, person, await context.params);
  });
}

/** A route for an admin. */
export function adminOnly<Params = object>(handle: (request: Request, person: Person, params: Params) => Promise<Response>) {
  return signedIn<Params>(async (request, person, params) => {
    if (person.role !== "admin") throw new Refused(403, "Only an admin can do this.");
    return handle(request, person, params);
  });
}

/** The request's JSON, or a 400 that says what is wrong with it. */
export async function read<Schema extends z.ZodType>(request: Request, schema: Schema): Promise<z.output<Schema>> {
  return parse(schema, await request.json().catch(() => undefined));
}

/** The file that a request brings. It stops where that gets too large, also when the request doesn't say how large it is. */
export async function bytesOf(request: Request, most: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new Refused(413, `It is too large. A file can have ${most / 1_000_000} MB.`);
  if (Number(request.headers.get("content-length")) > most) throw tooLarge();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of request.body ?? []) {
    if ((size += part.length) > most) throw tooLarge();
    parts.push(part);
  }
  return new Uint8Array(Buffer.concat(parts));
}

export function parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const result = schema.safeParse(value);
  if (!result.success) throw new Refused(400, result.error.issues[0]!.message);
  return result.data;
}

/** Another website can make a browser send a request here. Its address is then in `origin`. */
function checkOrigin(request: Request) {
  if (request.method === "GET") return;
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== host) throw new Refused(403, "This request came from another website.");
}

/** What went wrong, in words for the page. */
export async function answer(run: () => Promise<Response>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refused) return Response.json({ message: error.message }, { status: error.status });
    if (isAPIError(error)) return Response.json({ message: error.message }, { status: error.statusCode });
    throw error;
  }
}
