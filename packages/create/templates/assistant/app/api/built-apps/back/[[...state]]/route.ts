import { finishSignIn, keepForm } from "../../../../../lib/built-apps/sign-in.ts";
import { answer } from "../../../../../lib/guard.ts";
import { personFrom } from "../../../../../lib/people.ts";

type Params = { state?: string[] };

/** The state stands at the end of the address, or behind the question mark as in OAuth. */
const stateIn = ({ state }: Params, { searchParams }: URL) => state?.[0] ?? searchParams.get("state") ?? "";

/** A person comes back from the sign-in page of an app that somebody built. It counts only for the person who began it. */
export const GET = (request: Request, context: { params: Promise<Params> }) => answer(async () => {
  const person = await personFrom(request.headers), params = await context.params, url = new URL(request.url);
  if (!person) return go("/connected?failed=1");
  const { app, ok } = await finishSignIn(person, stateIn(params, url), Object.fromEntries(url.searchParams));
  return go(`/connected?${new URLSearchParams({ ...app && { app }, ...!ok && { failed: "1" } })}`);
});

/**
 * The sign-in page sends a form from its own site, and the browser then doesn't say who the person is. So what came
 * waits under the state, and the browser comes again by itself.
 */
export const POST = (request: Request, context: { params: Promise<Params> }) => answer(async () => {
  const url = new URL(request.url), form = await request.formData().catch(() => new FormData());
  const came = Object.fromEntries([...url.searchParams, ...[...form].flatMap(([name, value]) => typeof value === "string" && value.length < 20_000 ? [[name, value] as [string, string]] : [])]);
  const state = stateIn(await context.params, url) || came.state || "";
  const ticket = keepForm(state, came);
  return go(ticket ? `/api/built-apps/back/${encodeURIComponent(state)}?ticket=${ticket}` : "/connected?failed=1");
});

const go = (location: string) => new Response(null, { status: 303, headers: { location, "referrer-policy": "no-referrer", "cache-control": "no-store" } });
