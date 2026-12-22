import { CliError, type ServiceConfig } from "./auth.js";
import { configuredFetch } from "./service-api.js";

const renewBeforeMs = 60_000;
const retryAfterMs = 15_000;
const scopedTesterToken = /^(?:lut3\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}|lut4\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{64})$/;

/** One connection and tester identity for the life of the terminal chat. */
export function chatCredential(service: ServiceConfig, path: string, connection: string, params?: Record<string, unknown>) {
  const lifetime = new AbortController();
  let held: { token: string; user: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: { at: number; error: unknown } | undefined;

  function scheduleRenewal(expiresAt: number) {
    clearTimeout(timer);
    const wait = Math.max(0, expiresAt - Date.now() - renewBeforeMs);
    timer = setTimeout(() => {
      if (expiresAt - Date.now() > renewBeforeMs) scheduleRenewal(expiresAt);
      else void get().catch(() => {});
    }, wait);
    timer.unref();
  }

  async function mint(): Promise<string> {
    const request = await configuredFetch(service, "POST", `${path}/test-user`, JSON.stringify({ connection, params }),
      { "content-type": "application/json" }, "error", AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]))
      .catch(() => { throw new CliError("Could not reach the Agents service to get a tester credential."); });
    if (!request.ok) {
      if (request.status === 403) throw new CliError("403: Named chat needs existing deploy access to get a tester credential.");
      throw new CliError(`Could not get a tester credential (${request.status}).`);
    }
    const reply = await request.json().catch(() => null) as {
      token?: unknown; user?: unknown; connection?: unknown; expiresAt?: unknown;
    } | null;
    lifetime.signal.throwIfAborted();
    const expiresAt = typeof reply?.expiresAt === "string" ? Date.parse(reply.expiresAt) : NaN;
    const remaining = expiresAt - Date.now();
    if (reply?.connection !== connection || typeof reply.token !== "string" || !scopedTesterToken.test(reply.token)
        || typeof reply.user !== "string" || !/^u:littledb-test:.+$/.test(reply.user)
        || (held && reply.user !== held.user) || !Number.isFinite(remaining)
        || remaining <= renewBeforeMs || remaining > 600_000 + renewBeforeMs) {
      throw new CliError("The service did not return a valid tester credential for this connection and identity.");
    }
    held = { token: reply.token, user: reply.user, expiresAt };
    retry = undefined;
    // Renew while the prompt is idle. A failure waits for the next request and has a cooldown.
    scheduleRenewal(expiresAt);
    return held.token;
  }

  async function get(): Promise<string> {
    lifetime.signal.throwIfAborted();
    if (held && held.expiresAt - Date.now() > renewBeforeMs) return held.token;
    if (retry && Date.now() < retry.at) throw retry.error;
    pending ??= mint().catch((error: unknown) => {
      retry = { at: Date.now() + retryAfterMs, error };
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return { get, close() { clearTimeout(timer); lifetime.abort(); held = undefined; } };
}
