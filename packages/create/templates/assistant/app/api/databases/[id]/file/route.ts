import { downloadDatabase } from "../../../../../lib/databases.ts";
import { timeZone } from "../../../../../lib/fields.ts";
import { signedIn } from "../../../../../lib/guard.ts";

/** All of it as an Excel file, with the times as the clock shows them in `?timeZone=`. */
export const GET = signedIn<{ id: string }>(async (request, person, { id }) => {
  const zone = timeZone.safeParse(new URL(request.url).searchParams.get("timeZone"));
  const { name, data } = await downloadDatabase(person, id, zone.data ?? null);
  return new Response(data, { headers: {
    "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "x-content-type-options": "nosniff", "cache-control": "private, no-store",
  } });
});
