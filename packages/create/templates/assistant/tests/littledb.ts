import type { Addition, AdditionBy, AdditionServerPolicy, AdditionTry, AdditionWorkflow } from "@little-stack/littledb";

type Offer = AdditionServerPolicy["list"][number];
type Row = Addition & { text?: string; description?: string; files?: Record<string, string>; url?: string; listed?: string; signIn?: Offer["signIn"]; server?: string; hide?: string[]; workflow?: AdditionWorkflow; tries?: AdditionTry[] };
type Sent = Partial<Pick<Row, "name" | "title" | "kind" | "who" | "text" | "description" | "files" | "url" | "listed" | "signIn" | "server" | "hide">> & { by?: AdditionBy; returnTo?: string; code?: string; key?: string };

const problem = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
const now = () => new Date().toISOString();

/**
 * The part of LittleDB that keeps skills and apps, for the tests: who gets one, who may change it, and who is signed in. A
 * company keeps things apart and a team is inside it. Somebody of a team may change the skills of the team, and only an
 * admin those of the company, or an app of either.
 */
export function skillsInLittleDB() {
  const rows: Row[] = [];
  const policy: AdditionServerPolicy = { people: "listed", admins: "any", list: [] };
  /** Who is signed in to which app. Everybody shares the sign-in of a shared one. */
  const signedIn = new Map<string, true | "again">();
  /** What each app can do, by its name. */
  const calls: Record<string, string[]> = {};
  const begun = new Map<string, string>();
  const holder = (by: AdditionBy, row: Row) => `${row.id} ${row.signIn === "shared" && !row.who.person ? "shared" : `${by.groups.company} ${by.user}`}`;
  const reads = ({ groups, user }: AdditionBy, { who }: Row) => Object.entries(who).every(([name, value]) => ({ ...groups, person: user })[name] === value);
  const changes = (by: AdditionBy, { who, kind }: Row) => who.person !== undefined || who.team !== undefined && kind !== "server" || !!who.company && !!by.roles?.includes("admin");
  const summary = ({ text: _text, description: _description, files: _files, url: _url, listed: _listed, hide: _hide, workflow: _workflow, tries: _tries, ...row }: Row, by?: AdditionBy) => (
    { ...row, ...row.kind === "server" && by && row.signIn !== "none" && { connected: signedIn.get(holder(by, { ...row })) ?? false } }
  );

  async function answer(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const [, , , id, action] = pathname.split("/");
    const sent = request.method === "GET" ? { by: JSON.parse(searchParams.get("by") ?? "null") } as Sent : await request.json() as Sent;
    const { by } = sent;
    if (!by) return problem(400, "bad_request", "Say for whom.");
    if (id === "servers") return Response.json(policy);
    if (!id && request.method === "GET") {
      return Response.json({ additions: rows.filter(row => row.state === (searchParams.get("state") ?? "live") && row.kind === (searchParams.get("kind") ?? row.kind) && reads(by, row)).map(row => summary(row, by)), nextCursor: null });
    }
    if (!id) {
      const { by: _by, ...content } = sent;
      const offer = content.kind === "server" && content.listed ? policy.list.find(({ name }) => name === content.listed) : undefined;
      if (content.kind === "server" && !offer && (content.listed || policy[content.who?.person ? "people" : "admins"] !== "any")) return problem(403, "forbidden", "Pick a server from the project's list.");
      const row = { ...content, ...offer && { url: offer.url, signIn: offer.signIn }, id: `add_${rows.length + 1}`, state: "live", version: 1, from: "people", by: { person: by.user }, createdAt: now(), updatedAt: now() } as Row;
      if (!reads(by, row) || !changes(by, row)) return problem(403, "forbidden", "You can't change this for them.");
      if (rows.some(({ name, kind, who, state }) => state !== "removed" && name === row.name && kind === row.kind && JSON.stringify(who) === JSON.stringify(row.who))) return problem(409, "conflict", "The name is taken.");
      rows.push(row);
      return Response.json({ addition: summary(row, by) }, { status: 201 });
    }
    const row = rows.find(each => each.id === id && each.state !== "removed" && reads(by, each));
    if (!row) return problem(404, "not_found", "Not here.");
    if (action === "tries") {
      if (row.who.person !== by.user) return problem(403, "forbidden", "These chats are not all yours.");
      return Response.json({ runs: row.tries?.length ?? 0, tries: (row.tries ?? []).map(each => ({ ...each, scoring: false, worker: null, checks: [] })) });
    }
    if (request.method === "GET") return Response.json({ addition: { ...row, ...summary(row, by), selectedVersion: row.version }, versions: [{ number: row.version }] });
    if (action === "sign-in") {
      const mine = holder(by, row);
      if (row.signIn === "shared" && !changes(by, row)) return problem(403, "forbidden", "You can't change this for them.");
      if (request.method === "DELETE") return signedIn.delete(mine), Response.json({ ok: true });
      if (sent.returnTo) return begun.set(`code-${row.id}`, mine), Response.json({ url: `${row.url}/authorize?${new URLSearchParams({ back: sent.returnTo })}`, expiresAt: now() });
      if (sent.code && begun.get(sent.code) !== mine) return problem(400, "bad_request", "Somebody else started this sign-in.");
      if (sent.key && sent.key.length < 8) return problem(400, "bad_request", "This key is too short or has characters that a key can't have.");
      return signedIn.set(mine, true), Response.json({ connected: true });
    }
    if (action === "test") return Response.json(calls[row.name] ? { ok: true, tools: calls[row.name] } : { ok: false, code: "unreachable" });
    if (!changes(by, row)) return problem(403, "forbidden", "You can't change this for them.");
    if (request.method === "DELETE") row.state = "removed";
    else if (action === "approve") row.state = "live";
    else {
      const { by: _by, ...content } = sent;
      Object.assign(row, content, { version: row.version + 1, by: { person: by.user }, updatedAt: now() });
    }
    return Response.json({ addition: summary(row, by) });
  }
  return { rows, policy, signedIn, calls, answer };
}
