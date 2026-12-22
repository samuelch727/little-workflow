import { SignJWT, jwtVerify } from "jose";
import { sessionById, toolKey } from "./browser.ts";
import { hrScope } from "../hr/remote.ts";

const issuer = "pebble-bikes.demo-app";

/** Lasts as long as the sign-in, so a long agent turn keeps its access. Switching viewer ends both. */
export function signHrToken(session: NonNullable<ReturnType<typeof sessionById>>, chatSessionId?: string) {
  return new SignJWT({ sid: session.id, ...(chatSessionId === undefined ? {} : { chatSessionId }) })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(issuer).setAudience(hrScope)
    .setSubject(session.viewer.id)
    .setIssuedAt().setExpirationTime(new Date(session.expiresAt))
    .sign(toolKey);
}

export async function hrPrincipal(request: Request) {
  const token = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || process.env.NODE_ENV === "production") return undefined;
  try {
    const { payload } = await jwtVerify(token, toolKey, {
      algorithms: ["HS256"], typ: "JWT", issuer, audience: hrScope,
      requiredClaims: ["sub", "sid", "exp", "iat"],
    });
    const session = sessionById(typeof payload.sid === "string" ? payload.sid : undefined);
    if (!session || session.viewer.id !== payload.sub) return undefined;
    return {
      id: session.viewer.id,
      viewer: session.viewer,
      chatSessionId: typeof payload.chatSessionId === "string" ? payload.chatSessionId : undefined,
    };
  } catch {
    return undefined;
  }
}
