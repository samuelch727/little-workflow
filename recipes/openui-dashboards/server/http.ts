export const noStore = { "cache-control": "no-store" };

export function refused(status: number, error: string) {
  return Response.json({ error }, { status, headers: noStore });
}

export function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return Promise.resolve(undefined);
  }
  return request.json().catch(() => undefined);
}
