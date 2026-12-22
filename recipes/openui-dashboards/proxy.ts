import { NextResponse, type NextRequest } from "next/server";
import { viewers } from "./hr/viewers.ts";
import { browserSession, selectViewer } from "./server/browser.ts";

/** Give the first localhost page visit the same default viewer the page displays. */
export function proxy(request: NextRequest) {
  const response = NextResponse.next();
  const site = request.headers.get("sec-fetch-site");
  if (request.method === "GET" && (site === null || site === "none" || site === "same-origin") &&
    !browserSession(request)) {
    for (const cookie of selectViewer(request, viewers[0].id) ?? []) {
      response.headers.append("set-cookie", cookie);
    }
  }
  return response;
}

export const config = { matcher: "/" };
