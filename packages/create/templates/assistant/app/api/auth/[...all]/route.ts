import { auth, openAuthPaths } from "../../../../lib/auth.ts";

async function handle(request: Request) {
  const path = new URL(request.url).pathname.replace(/^\/api\/auth/u, "");
  if (!openAuthPaths.has(path)) return new Response(null, { status: 404 });
  return auth().handler(request);
}

export { handle as GET, handle as POST };
