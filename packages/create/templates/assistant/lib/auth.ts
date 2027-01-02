import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin } from "better-auth/plugins/admin";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { eq, type SQL } from "drizzle-orm";
import { assistant } from "./brand.ts";
import { dataFolder, db } from "./db.ts";
import { sendMail } from "./mail.ts";
import * as schema from "./schema.ts";

/** Only the first person can sign up. An admin invites everyone else. Set this to true to let anyone sign up. */
export const openSignUp: boolean = false;

export const passwordLength = 8;

/**
 * The parts of Better Auth a browser can reach. Everything else stays closed, such as the admin
 * plugin's own routes, which can sign in as another person.
 */
export const openAuthPaths = new Set([
  "/sign-in/email", "/sign-out", "/get-session", "/request-password-reset", "/reset-password",
  "/change-password", "/update-user", "/revoke-sessions",
]);

/** The devices that hear from pages: see `notices.ts`. */
const forgetDevices = (which: SQL) => db().delete(schema.pageDevice).where(which).run();

function create() {
  return betterAuth({
    database: drizzleAdapter(db(), { provider: "sqlite", schema }),
    secret: appSecret(),
    // On a server, set BETTER_AUTH_URL to the app's address, such as https://assistant.example.com.
    baseURL: process.env.BETTER_AUTH_URL ?? {
      allowedHosts: ["127.0.0.1:*", "localhost:*"], fallback: "http://127.0.0.1:3000", protocol: "http",
    },
    emailAndPassword: {
      enabled: true,
      // `signUp` and `join` in `people.ts` are the only ways to make an account.
      disableSignUp: true,
      minPasswordLength: passwordLength,
      revokeSessionsOnPasswordReset: true,
      async onPasswordReset({ user }) { forgetDevices(eq(schema.pageDevice.person, user.id)); },
      async sendResetPassword({ user, url, token }) {
        const link = new URL("/reset-password", url);
        link.search = new URLSearchParams({ token, email: user.email }).toString();
        // Nobody waits for it, or the time it takes would say whether an address has an account.
        void sendMail({ to: user.email, subject: "Choose a new password", text: `Open this link to choose a new password for ${assistant}. It works once, for an hour.\n\n${link.href}\n\nIf you didn't ask for it, you can ignore this email.` }).catch(console.error);
      },
    },
    user: {
      additionalFields: {
        team: { type: "string", required: true, input: false },
        builds: { type: "boolean", required: false, input: false, defaultValue: false },
        firstAccount: { type: "string", required: false, unique: true, input: false, returned: false },
      },
    },
    databaseHooks: { session: { delete: {
      // Whoever signs out on a device hears no more there. Signing out everywhere, a new password and a block reach all their
      // devices, also one where the sign-in ran out. By itself that ends nothing: see `claimDevices` in `notices.ts`.
      async before({ id, userId, expiresAt }, context) {
        if (expiresAt > new Date()) forgetDevices(context?.path === "/sign-out" ? eq(schema.pageDevice.session, id) : eq(schema.pageDevice.person, userId));
      },
    } } },
    plugins: [admin({
      roles: { admin: adminAc, member: userAc },
      defaultRole: "member",
      bannedUserMessage: "This account is blocked. Ask an admin.",
    })],
    telemetry: { enabled: false },
  });
}

type Auth = ReturnType<typeof create>;
const shared = globalThis as typeof globalThis & { appAuth?: Auth };

/** Better Auth, ready to use. Restart the app after a change in this file. */
export function auth() {
  return shared.appAuth ??= create();
}

/** Signs the cookies, and the keys in `app-token.ts`. A server needs its own BETTER_AUTH_SECRET. */
export function appSecret() {
  return process.env.BETTER_AUTH_SECRET ?? localSecret();
}

/** Whether a copy of the data folder also has what opens the secrets in it. On a computer of one's own that is fine. */
export const secretBesideData = () => process.env.NODE_ENV === "production" && process.env.BETTER_AUTH_SECRET === undefined;

/** The secret on this computer. */
function localSecret() {
  const file = join(dataFolder, "auth-secret");
  try {
    return readFileSync(file, "utf8");
  } catch {
    mkdirSync(dataFolder, { recursive: true });
    const secret = randomBytes(32).toString("base64url");
    writeFileSync(file, secret, { mode: 0o600, flag: "wx" });
    return secret;
  }
}
