import { z } from "zod";
import { LittleDBError } from "./http.js";

/** What the project's hosted agents cost, split by any combination of names. */
export type SpendQuery = {
  /**
   * The names to split by: groups that your backend signs into the user token, such as `["org", "plan"]`, and
   * `user`, `agent`, `model` and `purpose`, which every charge has. Left out, there is one row for everything.
   */
  readonly by?: string | readonly string[] | undefined;
  /** Count only these: `{ org: "acme" }`, or a list for any of several values. `null` is a charge without that group. */
  readonly where?: Readonly<Record<string, string | null | readonly (string | null)[]>> | undefined;
  /** A row's `key`, to read that combination alone. */
  readonly key?: string | undefined;
  /** One row for each day or month, in UTC. */
  readonly per?: "day" | "month" | undefined;
  /** A day in UTC such as `2026-12-01`, or an exact time. The start of the month when left out. */
  readonly from?: string | Date | undefined;
  /** A day in UTC, which is included, or an exact time, which is not. Now when left out. */
  readonly to?: string | Date | undefined;
};

const Amounts = z.object({
  /** Paid with LittleDB credits, in US dollars. */
  usd: z.number(),
  /** What calls on your own provider key cost at the project's prices. The provider bills those. */
  ownKeyUsd: z.number(),
});
const Totals = Amounts.extend({ people: z.number(), answers: z.number() });
const Row = Totals.extend({
  /** One text for this combination, such as `org=acme&user=samuel`, with what `where` and `key` keep. It is the same in every answer. */
  key: z.string(),
  /** `null` is a charge without that group. */
  groups: z.record(z.string(), z.string().nullable()),
  period: z.string().optional(),
});
const Page = Totals.extend({
  from: z.string(),
  to: z.string(),
  by: z.array(z.string()),
  /** The groups that this time's charges have: what else `by` can take. */
  names: z.array(z.string()),
  rows: z.array(Row),
  /** Tests and LittleDB's own work. It is for no person, so it is in no row and not in the totals. */
  shared: Amounts.optional(),
  nextCursor: z.string().nullable(),
});

export type SpendRow = z.infer<typeof Row>;
export type Spend = Omit<z.infer<typeof Page>, "nextCursor">;

const time = (value: string | Date) => typeof value === "string" ? value : value.toISOString();

/** Every row of the answer. LittleDB sends 1,000 at a time and keeps the first page's end, so no row moves in between. */
export async function readSpend(get: (path: string) => Promise<unknown>, query: SpendQuery = {}): Promise<Spend> {
  const params = new URLSearchParams({ limit: "1000" });
  const by = typeof query.by === "string" ? [query.by] : query.by ?? [];
  if (by.length) params.set("by", by.join(","));
  for (const [name, wanted] of Object.entries(query.where ?? {})) {
    const values = Array.isArray(wanted) ? wanted as readonly (string | null)[] : [wanted as string | null];
    // An `undefined` from a missing record, or an empty list, would otherwise count every customer.
    if (values.length === 0 || values.some(value => value === undefined)) throw new TypeError(`where.${name} has no value. Use null for charges without that group.`);
    for (const value of values) params.append("where", `${name}:${value ?? ""}`);
  }
  if ("key" in query) {
    if (!query.key) throw new TypeError("key is empty. Pass the key of a row, or leave it out to count everything.");
    params.set("key", query.key);
  }
  if (query.per !== undefined) params.set("per", query.per);
  if (query.from !== undefined) params.set("from", time(query.from));
  if (query.to !== undefined) params.set("to", time(query.to));

  let answer: Spend | undefined;
  for (let cursor: string | null = ""; cursor !== null;) {
    if (cursor) params.set("cursor", cursor);
    const page = Page.safeParse(await get(`/spend?${params}`));
    if (!page.success || page.data.nextCursor === cursor) throw new LittleDBError("LittleDB returned spend that this version of the package can't read.", 0, "unexpected_response");
    const { nextCursor, ...data } = page.data;
    if (answer) answer.rows.push(...data.rows);
    else answer = data;
    cursor = nextCursor;
  }
  return answer!;
}
