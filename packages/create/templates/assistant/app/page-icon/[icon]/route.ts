import { iconPicture } from "../../../lib/icon-picture.ts";
import { partsOf, type PageIcon } from "../../../lib/page-icons.ts";

/** A page's icon for a Home Screen. */
export async function GET(_request: Request, { params }: { params: Promise<{ icon: string }> }) {
  const { icon } = await params;
  return partsOf(icon) ? iconPicture(icon as PageIcon, { "cache-control": "public, max-age=31536000, immutable" }) : new Response(null, { status: 404 });
}
