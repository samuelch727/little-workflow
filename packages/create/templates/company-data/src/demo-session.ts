import { demoStaff } from "../agents/data-assistant/access";

export const demoCookie = "pebble-demo-staff";

export function demoPerson(alias: string | undefined) {
  return demoStaff.find(person => person.alias === alias);
}

export function currentDemoPerson(request: Request) {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  return demoPerson(cookies.find(cookie => cookie.trim().startsWith(`${demoCookie}=`))?.trim().slice(demoCookie.length + 1));
}

export function isLocalRequest(request: Request) {
  const url = new URL(request.url);
  // Next may normalize request.url to localhost even for a 127.0.0.1 request.
  const host = request.headers.get("host") ?? url.host;
  const origin = request.headers.get("origin");
  return /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host) &&
    (origin === null || origin === `${url.protocol}//${host}`);
}

export function chatSession(alias: string, id: string) {
  return `company-data:${alias}:${id}`;
}
