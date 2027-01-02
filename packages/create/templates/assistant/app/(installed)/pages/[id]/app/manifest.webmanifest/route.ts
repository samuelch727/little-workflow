import { signedIn } from "../../../../../../lib/guard.ts";
import { iconAddress } from "../../../../../../lib/icon-picture.ts";
import { iconPath, shownIn } from "../../../../../../lib/page-icons.ts";
import { findPage } from "../../../../../../lib/pages.ts";
import { appPath } from "../../../../../../lib/places.ts";
import { Refused } from "../../../../../../lib/refused.ts";

type Context = { params: Promise<{ id: string }> };

/** What makes a page an app of its own on somebody's device. */
function manifest(id: string, name: string, src: string) {
  const icon = { src, sizes: "512x512", type: "image/png" };
  return Response.json({
    // Each page is another app, because nothing of one is inside the address of another.
    id: appPath(id), start_url: appPath(id), scope: appPath(id),
    name, short_name: name, display: "standalone", background_color: "#ffffff",
    icons: [{ ...icon, purpose: "any" }, { ...icon, purpose: "maskable" }],
  }, { headers: { "content-type": "application/manifest+json" } });
}

/** Its name is the page's, so only people who can open the page get it. */
const ofPage = signedIn<{ id: string }>(async (_request, person, { id }) => {
  const page = findPage(person, id);
  if (!page) throw new Refused(404, "This page is not here any more.");
  return manifest(id, page.title, iconPath(page.icon));
});

export async function GET(request: Request, context: Context) {
  const shown = shownIn(Object.fromEntries(new URL(request.url).searchParams));
  if (!shown) return ofPage(request, context);
  // For `<install>` in `components/install.tsx`. Chrome asks without the sign-in, and it loads no icon from a server in the same house or office. So the icon is in here.
  return manifest((await context.params).id, shown.title, await iconAddress(shown.icon));
}
