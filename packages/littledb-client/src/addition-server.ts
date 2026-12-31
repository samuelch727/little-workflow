import { z } from "zod";

/** Who signs in: nobody, one sign-in for the whole audience, or each person for themselves. */
export const signIn = z.enum(["none", "shared", "person"]);
const toolNames = z.array(z.string());

/** `connected` is `"again"` when the server ended the sign-in. Left out where nobody signs in, or where each person has their own. */
export const serverStatus = { signIn, connected: z.union([z.boolean(), z.literal("again")]).optional() };
/** Where a server is. LittleDB decides which addresses, headers and names it takes. */
export const serverContent = {
  description: z.string().optional(), url: z.url({ protocol: /^https?$/ }), signIn, header: z.string().optional(),
  tools: z.object({ include: toolNames.optional(), exclude: toolNames.optional() }).optional(),
};
export const serverTest = z.union([
  z.object({ ok: z.literal(true), tools: toolNames }), z.object({ ok: z.literal(false), code: z.string() }),
]);
/** The server's own sign-in page, for the person's browser. */
export const signInStarted = z.object({ url: z.url({ protocol: /^https?$/ }), expiresAt: z.iso.datetime() });
export const connected = z.object({ connected: z.literal(true) });
export const done = z.object({ ok: z.literal(true) });

export const serverPolicyMode = z.enum(["off", "listed", "any"]);
/** `secret` says if there is one. LittleDB never gives it back. */
const listed = z.object({
  name: z.string(), title: z.string().optional(), description: z.string().optional(), url: serverContent.url, signIn,
  scopes: z.array(z.string()).optional(), client: z.object({ id: z.string(), secret: z.boolean() }).optional(),
});
export const serverPolicy = z.object({ people: serverPolicyMode, admins: serverPolicyMode, list: z.array(listed) });

type Content = z.infer<z.ZodObject<typeof serverContent>>;
export type AdditionServerContent = { readonly [K in keyof Content]: Content[K] };
export type AdditionServerTest = z.infer<typeof serverTest>;
export type AdditionServerPolicy = z.infer<typeof serverPolicy>;
