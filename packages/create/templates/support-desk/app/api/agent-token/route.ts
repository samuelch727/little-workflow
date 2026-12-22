import { sampleCredentials } from "../../sample-auth";

export async function POST(request: Request) {
  const session = await sampleCredentials(request);
  if (!session) return new Response(null, { status: 401 });
  return Response.json({ token: await session.token() }, { headers: { "cache-control": "no-store" } });
}
