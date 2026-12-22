import { NextResponse } from "next/server";
import { demoCookie, demoPerson, isLocalRequest } from "../../../src/demo-session";

export async function POST(request: Request) {
  if (!isLocalRequest(request)) return new Response("Use the loopback demo.", { status: 403 });
  const value = (await request.formData().catch(() => null))?.get("person");
  const person = demoPerson(typeof value === "string" ? value : undefined);
  if (!person) return new Response("Select a sample staff member.", { status: 400 });
  const response = new NextResponse(null, { status: 303, headers: { location: "/" } });
  response.cookies.set(demoCookie, person.alias, {
    path: "/", httpOnly: true, sameSite: "strict", secure: new URL(request.url).protocol === "https:",
  });
  return response;
}
