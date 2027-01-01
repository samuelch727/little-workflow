import { signedIn } from "../../../../../../lib/guard.ts";
import { iconPath } from "../../../../../../lib/page-icons.ts";
import { findPage } from "../../../../../../lib/pages.ts";
import { appPath } from "../../../../../../lib/places.ts";
import { Refused } from "../../../../../../lib/refused.ts";

/** What makes a page an app of its own on somebody's device. Its name is the page's, so only people who can open the page get it. */
export const GET = signedIn<{ id: string }>(async (_request, person, { id }) => {
  const page = findPage(person, id);
  if (!page) throw new Refused(404, "This page is not here any more.");
  const icon = { src: iconPath(page.icon), sizes: "512x512", type: "image/png" };
  return Response.json({
    // Each page is another app, because nothing of one is inside the address of another.
    id: appPath(id), start_url: appPath(id), scope: appPath(id),
    name: page.title, short_name: page.title, display: "standalone", background_color: "#ffffff",
    icons: [{ ...icon, purpose: "any" }, { ...icon, purpose: "maskable" }],
  }, { headers: { "content-type": "application/manifest+json" } });
});
