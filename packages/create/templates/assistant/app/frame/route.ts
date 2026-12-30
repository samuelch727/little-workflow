import { pageHeaders, pageHtml } from "@little-ui/frame-web/page";

/** The empty, locked frame that a game or a 3D scene of the assistant runs in. It holds nothing of this app or of a person, so it needs no sign-in. The headers are a part of the lock. */
export const GET = () => new Response(pageHtml, { headers: pageHeaders });
