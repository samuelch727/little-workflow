import { safeMessage } from "../network-diagnostics.js";
export { safeMessage } from "../network-diagnostics.js";
import { HOSTED_ORIGIN } from "./hosted.js";
import { commandHint } from "./messages.js";
import { cliFetch as fetch } from "./network.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rm,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, dirname } from "node:path";
export type Flags = Record<string, string>;
type Named = { slug: string; name: string };
export type Login = {
  url: string;
  agentsUrl: string | null;
  key: string;
  organization?: Named;
  project?: Named;
  scopes?: string[];
};
export type ServiceConfig = {
  url: string;
  key: string;
  project?: string | undefined;
  organizationName?: string | undefined;
  projectName?: string | undefined;
};
export class CliError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message.replace(/\blittledb login\b/g, commandHint("login")), options);
  }
}
const file = () => join(homedir(), ".config", "littledb", "config.json");
const pendingFile = () => join(dirname(file()), "login-pending.json");
const legacyFile = () => join(dirname(file()), "agents.json");
async function read<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}
async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
export const savedLogin = () => read<Login>(file());
export async function savedConfig(legacy = false) {
  const s = await savedLogin();
  if (s) return { url: s.url, key: s.key, project: s.project?.slug };
  return legacy ? ((await read<LegacyLogin>(legacyFile())) ?? {}) : {};
}
export function origin(value: string) {
  try {
    const u = new URL(value);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/"
    )
      throw 0;
    return u.origin;
  } catch {
    throw new CliError(
      "Use a LittleDB http or https origin, without credentials or a path.",
    );
  }
}
function explicitKey(flags: Flags, legacy: boolean) {
  return (
    flags.key ||
    process.env.LITTLEDB_MANAGEMENT_KEY ||
    (legacy ? process.env.LITTLEDB_AGENTS_KEY : undefined)
  );
}
export function assertSavedDestination(savedUrl: string, targetUrl: string) {
  if (origin(savedUrl) !== origin(targetUrl))
    throw new CliError(
      `You are signed in to ${origin(savedUrl)}, not ${origin(targetUrl)}. Run littledb login --url ${origin(targetUrl)}.`,
    );
}

async function savedApiLogin(approval = false) {
  const saved = await savedLogin();
  if (typeof saved?.url !== "string" || typeof saved.key !== "string" || !saved.key.startsWith("ldbm_")) {
    throw new CliError("Run littledb login to sign in before using the API.");
  }
  const url = origin(saved.url);
  if (approval) {
    // Only the saved application origin can authorize opening an approval link.
    const { protocol, hostname } = new URL(url);
    const validHost = hostname.startsWith("[") || (hostname.length <= 253 &&
      hostname.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)));
    if (!validHost || (saved.url !== url && saved.url !== url + "/") ||
        (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) ||
        !/^ldbm_[a-zA-Z0-9_-]+$/.test(saved.key)) {
      throw new CliError("Cannot verify the saved LittleDB origin or terminal sign-in.");
    }
  }
  if (process.env.LITTLEDB_URL && origin(process.env.LITTLEDB_URL) !== url) {
    throw new CliError("The saved sign-in is for a different LittleDB origin. Run littledb login for the configured origin.");
  }
  return { ...saved, url };
}

function savedApiProject(saved: Login, projectFlag: string | undefined): string {
  const project = projectFlag ?? (process.env.LITTLEDB_PROJECT || saved.project?.slug);
  if (typeof project !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) {
    throw new CliError("Choose a valid project slug with --project <slug>.");
  }
  return project;
}

/** Resolve the saved terminal login locally for a direct LittleDB REST request. */
export async function savedApiConnection(projectFlag: string | undefined, { approval = false } = {}) {
  const saved = await savedApiLogin(approval);
  const project = savedApiProject(saved, projectFlag);
  // A terminal login belongs to one organization. Its saved project is the default.
  // The server resolves the target within the key's organization and rechecks membership.
  const organization = approval ? saved.organization?.slug : undefined;
  if (approval) {
    if (saved.scopes !== undefined && (!Array.isArray(saved.scopes) ||
        !saved.scopes.includes("read") || !saved.scopes.includes("deploy"))) {
      throw new CliError("Approvals require a terminal sign-in with read and deploy access.");
    }
    if (saved.organization !== undefined || project !== saved.project?.slug) {
      if (typeof organization !== "string" || !/^[a-z0-9-]{1,63}$/.test(organization)) {
        throw new CliError("Cannot verify the saved organization for this approval. Check your terminal sign-in.");
      }
    }
  }
  return { url: saved.url, key: saved.key, project, ...(organization ? { organization } : {}) };
}

/** Make a new project the default of a sign-in that has none. Returns whether it did. */
export async function chooseFirstProject({ slug, name }: Named): Promise<boolean> {
  const saved = await savedLogin();
  if (!saved || saved.project) return false;
  await save(file(), { ...saved, project: { slug, name } });
  return true;
}

/** Use the agents service designated by this saved sign-in. The Worker verifies terminal provenance. */
export async function savedGatewayKeyConnection(projectFlag?: string): Promise<ServiceConfig> {
  const saved = await savedApiLogin();
  const project = savedApiProject(saved, projectFlag);
  const agentsUrl = saved.agentsUrl ?? (await cliServiceConfig(saved.url, "error")).agentsUrl;
  if (!agentsUrl) throw new CliError("This LittleDB has no agents service.");
  return { url: origin(agentsUrl), project, key: saved.key };
}

/** Explicit memory credentials need an explicit origin. A saved key stays bound to its login. */
export async function memoryApiConnection(projectFlag: string | undefined) {
  const key = process.env.LITTLEDB_SESSION_TOKEN || process.env.LITTLEDB_MANAGEMENT_KEY || process.env.LITTLEDB_API_KEY;
  if (!key) return savedApiConnection(projectFlag);
  if (!process.env.LITTLEDB_URL) throw new CliError("Set LITTLEDB_URL when supplying an explicit memory credential.");
  const project = projectFlag ?? process.env.LITTLEDB_PROJECT;
  if ((!project && !key.startsWith("ldb_")) || (project !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project))) {
    throw new CliError("Choose a valid project slug with --project <slug>.");
  }
  return { url: origin(process.env.LITTLEDB_URL), key, project };
}

/** Owner-only settings use a person session. The server checks project ownership. */
export function projectSessionConnection(project: string | undefined): ServiceConfig & { project: string } {
  if (project === undefined || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) {
    throw new CliError("Choose a valid project slug with --project <slug>.");
  }
  const key = process.env.LITTLEDB_SESSION_TOKEN;
  if (!key || !/^[\x21-\x7e]+$/.test(key) || /^(?:ldb|ldbm|ldbak)_/.test(key)) {
    throw new CliError("Set LITTLEDB_SESSION_TOKEN to a signed-in project owner session.");
  }
  const url = process.env.LITTLEDB_URL;
  if (!url) throw new CliError("Set LITTLEDB_URL to the origin for the project owner session.");
  return { url: origin(url), key, project };
}

export async function savedOrgApiConnection() {
  const saved = await savedApiLogin();
  return { url: saved.url, key: saved.key, organization: saved.organization?.slug };
}

export type AgentPullSignIn = {
  url?: string;
  project?: string;
  interactive: boolean;
  report: (line: string) => void;
};

/** Resolve Create's terminal sign-in without using an ambient API key or agents URL. */
export async function agentPullConnection({ url, project, interactive, report }: AgentPullSignIn): Promise<ServiceConfig> {
  const saved = await savedLogin();
  const target = origin(url ?? saved?.url ?? (process.env.LITTLEDB_URL || HOSTED_ORIGIN));
  const slug = project ?? (saved === undefined ? process.env.LITTLEDB_PROJECT : undefined);
  if (slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug))
    throw new CliError("Choose a valid project slug with --project <slug>.");
  const matches = (value: Login | undefined): value is Login & { project: Named } =>
    typeof value?.url === "string" && origin(value.url) === target &&
    typeof value.key === "string" && value.key.startsWith("ldbm_") &&
    typeof value.project?.slug === "string" && (slug === undefined || slug === value.project.slug);
  let active = saved;
  if (!matches(active)) {
    // A saved sign-in decides where a bare `login` goes, so name the address whenever there is one.
    const command = `littledb login${target === HOSTED_ORIGIN && saved === undefined ? "" : ` --url ${JSON.stringify(target)}`}${slug ? ` --project ${slug}` : ""}`;
    if (!interactive) throw new CliError(`Run ${command} to sign in to LittleDB, then retry.`);
    await login({ url: target, ...(slug ? { project: slug } : {}) }, (line) => report(safeMessage(line)), { openBrowser: () => {} });
    active = await savedLogin();
    if (!matches(active)) throw new CliError(`The approved sign-in did not match the requested destination. Run ${command} and retry.`);
  }
  const agentsUrl = active.agentsUrl ?? (await cliServiceConfig(origin(active.url))).agentsUrl;
  if (!agentsUrl) throw new CliError("This LittleDB has no agents service.");
  return { url: origin(agentsUrl), key: active.key, project: active.project.slug };
}

function assertSavedAgentsDestination(savedUrl: string, targetUrl: string) {
  if (origin(savedUrl) !== origin(targetUrl))
    throw new CliError(
      `LITTLEDB_AGENTS_URL (or --url in littledb-agents) names another agents service than the one signed in to: ${origin(targetUrl)} instead of ${origin(savedUrl)}. Use an explicit key with --key or LITTLEDB_MANAGEMENT_KEY to use it.`,
    );
}
type LegacyLogin = { url: string; key: string; project?: string };
async function legacyControlUrl(
  old: LegacyLogin,
  project = old.project,
): Promise<string | undefined> {
  // The saved service alone may designate the control plane for its saved key.
  // Never query an override with this credential or follow a redirect.
  const response = await fetch(origin(old.url) + "/v1/me", {
    redirect: "error",
    headers: {
      authorization: `Bearer ${old.key}`,
      ...(project ? { "x-littledb-project": project } : {}),
    },
  });
  if (!response.ok)
    throw new CliError(
      "Could not discover LittleDB from the saved agents service.",
    );
  const me = (await response.json()) as { littledbUrl?: string };
  return me.littledbUrl ? origin(me.littledbUrl) : undefined;
}
/** An agents key is never a control-plane credential. Saved keys stay origin-bound. */
export async function boundControlKey(
  flags: Flags,
  url: string,
  legacy = false,
): Promise<string | undefined> {
  const agentsKey = legacy ? process.env.LITTLEDB_AGENTS_KEY : undefined;
  const management = [
    flags.key,
    process.env.LITTLEDB_MANAGEMENT_KEY,
    agentsKey,
  ].find((key) => key?.startsWith("ldbm_"));
  if (management) return management;
  const projectKey = process.env.LITTLEDB_API_KEY;
  if (projectKey && !projectKey.startsWith("ldbak_")) return projectKey;
  if (flags.key || agentsKey) return undefined;
  const saved = await savedLogin();
  if (saved) {
    assertSavedDestination(saved.url, url);
    return saved.key.startsWith("ldbm_") ? saved.key : undefined;
  }
  if (!legacy) return undefined;
  const old = await read<LegacyLogin>(legacyFile());
  if (old?.key?.startsWith("ldbm_")) {
    const trustedUrl = await legacyControlUrl(
      old,
      flags.project || process.env.LITTLEDB_PROJECT || old.project,
    );
    if (!trustedUrl)
      throw new CliError(
        "The saved agents service did not name a LittleDB address.",
      );
    assertSavedDestination(trustedUrl, url);
    return old.key;
  }
  return undefined;
}
export async function config(
  flags: Flags,
  legacy = false,
  { discover = true } = {},
): Promise<ServiceConfig> {
  const s = await savedLogin();
  const old = legacy ? await read<LegacyLogin>(legacyFile()) : undefined;
  const url = flags.url || process.env.LITTLEDB_URL || s?.url;
  const chosen = explicitKey(flags, legacy);
  const key = chosen || s?.key || old?.key;
  const project =
    flags.project ||
    process.env.LITTLEDB_PROJECT ||
    s?.project?.slug ||
    old?.project;
  if (!key && legacy)
    throw new CliError(
      "Not logged in. Run littledb-agents login --url <service> --key <key>, or set LITTLEDB_AGENTS_URL and LITTLEDB_AGENTS_KEY.",
    );
  if (!key)
    throw new CliError(
      `Not signed in. Run littledb login${url && origin(url) !== HOSTED_ORIGIN ? ` --url ${origin(url)}` : ""}. Ask an organization owner or admin to approve.`,
    );
  let agentsUrl = process.env.LITTLEDB_AGENTS_URL || undefined;
  if (legacy)
    agentsUrl = flags.url || agentsUrl || old?.url || s?.agentsUrl || undefined;
  if (!chosen) {
    if (s) {
      if (legacy && agentsUrl)
        assertSavedAgentsDestination(s.agentsUrl ?? s.url, agentsUrl);
      else if (url) assertSavedDestination(s.url, url);
      if (process.env.LITTLEDB_AGENTS_URL && s.agentsUrl)
        assertSavedAgentsDestination(
          s.agentsUrl,
          process.env.LITTLEDB_AGENTS_URL,
        );
      if (process.env.LITTLEDB_AGENTS_URL && !s.agentsUrl)
        throw new CliError(
          "Sign in to this agents service with an explicit key before overriding its address.",
        );
    } else if (old?.url) {
      if (agentsUrl) assertSavedAgentsDestination(old.url, agentsUrl);
      agentsUrl ??= old.url;
    }
  }
  if (!agentsUrl && url) {
    const base = origin(url);
    agentsUrl = s?.url === base ? (s.agentsUrl ?? undefined) : undefined;
    if (!agentsUrl) {
      if (!discover) throw new CliError("No Agents service is configured. Sign in again or set LITTLEDB_AGENTS_URL for the configured key.");
      const r = await fetch(base + "/api/cli/config");
      if (!r.ok)
        throw new CliError(
          "Could not read LittleDB configuration. Check the address and try login again.",
        );
      agentsUrl =
        ((await r.json()) as { agentsUrl: string | null }).agentsUrl ??
        undefined;
    }
  }
  if (!agentsUrl && !url) agentsUrl = old?.url;
  if (!agentsUrl && !url)
    throw new CliError(
      "No LittleDB address is known for this key. Set LITTLEDB_URL, pass --url <LittleDB>, or run littledb login.",
    );
  if (!agentsUrl)
    throw new CliError(
      "This LittleDB has no agents service; you can still send runs with the client library.",
    );
  if (key.startsWith("ldbm_") && !project)
    throw new CliError(
      legacy
        ? "A LittleDB management key needs the project: --project <slug>, or LITTLEDB_PROJECT."
        : "Choose a project with --project <slug> or LITTLEDB_PROJECT, then run login again.",
    );
  // The saved names describe the saved key and its own project, not whatever was chosen instead.
  const names = key === s?.key ? s : undefined;
  return {
    url: origin(agentsUrl),
    key,
    project,
    organizationName: names?.organization?.name,
    projectName: project === names?.project?.slug ? names?.project?.name : undefined,
  };
}

async function cliServiceConfig(url: string, redirect?: RequestRedirect) {
  const response = await fetch(url + "/api/cli/config", redirect === undefined ? undefined : { redirect });
  if (!response.ok)
    throw new CliError("Could not read LittleDB configuration. Check --url and try login again.");
  return (await response.json()) as { agentsUrl: string | null };
}

export function openBrowser(url: string) {
  try {
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const child = spawn(
      command,
      process.platform === "win32"
        ? ["/c", "start", "", url]
        : [url],
      { stdio: "ignore" },
    );
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export async function login(
  flags: Flags,
  out: (s: string) => void,
  options: {
    sleep?: (ms: number) => Promise<void>;
    openBrowser?: (url: string) => void;
    device?: string;
  } = {},
) {
  const s = await savedLogin();
  const address = flags.url || process.env.LITTLEDB_URL || s?.url;
  // A key says nothing about which LittleDB it belongs to, so it never goes to the default.
  if (!address && flags.key)
    throw new CliError(
      `Name the LittleDB this key belongs to: --url <LittleDB> or LITTLEDB_URL. Hosted LittleDB is ${HOSTED_ORIGIN}.`,
    );
  const url = origin(address || HOSTED_ORIGIN);
  const server = await cliServiceConfig(url);
  if (flags.key) {
    if (!flags.key.startsWith("ldbm_"))
      throw new CliError(
        "Use a management key, or run login without --key for browser approval.",
      );
    const project = flags.project || process.env.LITTLEDB_PROJECT;
    const r = await fetch(
      url + "/api/org/key" + (project ? "?project=" + encodeURIComponent(project) : ""),
      {
        headers: {
          authorization: `Bearer ${flags.key}`,
          ...(project ? { "x-littledb-project": project } : {}),
        },
      },
    );
    if (!r.ok)
      throw new CliError(
        "The management key was refused. Ask an owner or admin for read and deploy access.",
      );
    const me = (await r.json()) as {
      organization: Named;
      project?: Named;
      key: { scopes: string[] };
    };
    await save(file(), {
      url,
      agentsUrl: server.agentsUrl,
      key: flags.key,
      organization: me.organization,
      ...(me.project ? { project: me.project } : {}),
      scopes: me.key.scopes,
    });
    out(me.project
      ? `Signed in to ${me.organization.name} / ${me.project.name}.`
      : `Signed in to ${me.organization.name}. No project is chosen yet. Make one with ` +
        `${commandHint("projects create <name> --slug <slug>")}, or name one with --project <slug>.`);
    return;
  }
  type Pending = {
    url: string;
    project?: string;
    code: string;
    pollSecret: string;
    verifyUrl: string;
    interval: number;
  };
  let pending = await read<Pending>(pendingFile());
  if (!pending || pending.url !== url || pending.project !== flags.project) {
    const pollSecret = randomBytes(32).toString("base64url");
    const r = await fetch(url + "/api/cli/logins", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        device:
          (options.device ?? hostname())
            .replace(
              /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
              "",
            )
            .trim()
            .slice(0, 80) || "Terminal",
        ...(flags.project ? { project: flags.project } : {}),
        pollSecretHash: createHash("sha256").update(pollSecret).digest("hex"),
      }),
    });
    if (!r.ok)
      throw new CliError(
        "Could not start terminal sign-in. Check the address and try again.",
      );
    const start = (await r.json()) as {
      code: string;
      verifyUrl: string;
      interval: number;
    };
    pending = {
      url,
      ...(flags.project ? { project: flags.project } : {}),
      pollSecret,
      ...start,
    };
    await save(pendingFile(), pending);
  }
  out(`Open ${pending.verifyUrl}\nCode: ${pending.code}`);
  (options.openBrowser ?? openBrowser)(pending.verifyUrl);
  let seconds = pending.interval;
  let lastConflict: string | undefined;
  for (;;) {
    await (options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
      Math.max(0, seconds) * 1000,
    );
    let r: Response;
    try {
      r = await fetch(url + "/api/cli/logins/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: pending.code,
          pollSecret: pending.pollSecret,
        }),
      });
    } catch (cause) {
      throw new CliError(
        "Sign-in interrupted. Run the same login command to resume.",
        { cause },
      );
    }
    if (r.status === 429) {
      seconds = Number(r.headers.get("retry-after")) || pending.interval;
      continue;
    }
    seconds = pending.interval;
    const data = (await r.json()) as Record<string, any>;
    if (r.status === 409) {
      const message = safeMessage(
        data.error?.message ??
          data.error ??
          "Revoke an unused management key in Settings, then keep this terminal open.",
      )
        .split(pending.pollSecret)
        .join("[redacted]");
      if (message !== lastConflict) out(message);
      lastConflict = message;
      continue;
    }
    if (!r.ok)
      throw new CliError(
        "Sign-in could not continue. Run the same login command to resume.",
      );
    if (data.status === "pending") continue;
    if (data.status === "approved") {
      await save(file(), {
        url,
        agentsUrl: data.agentsUrl ?? null,
        key: data.key,
        organization: data.organization,
        project: data.project,
        scopes: ["read", "deploy"],
      });
      await rm(pendingFile(), { force: true });
      out(`Signed in to ${data.organization.name} / ${data.project.name}.`);
      return;
    }
    if (data.status === "denied" || data.status === "expired") {
      await rm(pendingFile(), { force: true });
      throw new CliError(
        `Sign-in ${data.status}. Run littledb login${url === HOSTED_ORIGIN && !s ? "" : ` --url ${url}`} to start again.`,
      );
    }
    throw new CliError(
      "Unexpected sign-in response. Run the same login command to resume.",
    );
  }
}
export async function logout(out: (s: string) => void, legacy = false) {
  const s = await savedLogin();
  const removed: string[] = [];
  for (const [path, name] of [
    [file(), "config.json"],
    ...(legacy ? [[legacyFile(), "legacy agents.json"] as const] : []),
    [pendingFile(), "login-pending.json"],
  ] as const) {
    try {
      await unlink(path);
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  out(
    `Signed out on this machine. ${removed.length ? `Removed ${removed.join(", ")}.` : "No saved sign-in files were present."} This does not revoke the key${s?.url ? ` at ${s.url}` : ""}.`,
  );
}
export async function whoami(out: (s: string) => void, flags: Flags = {}) {
  const saved = await savedLogin();
  const url = flags.url ?? process.env.LITTLEDB_URL ?? saved?.url;
  const key = flags.key || process.env.LITTLEDB_MANAGEMENT_KEY || saved?.key;
  if (saved && !flags.key && !process.env.LITTLEDB_MANAGEMENT_KEY && url)
    assertSavedDestination(saved.url, url);
  const project =
    flags.project ?? process.env.LITTLEDB_PROJECT ?? saved?.project?.slug;
  if (!saved && (!url || !key || !project))
    throw new CliError("Not signed in. Run littledb login.");
  if (
    url &&
    key &&
    project &&
    (flags.url || flags.key || process.env.LITTLEDB_MANAGEMENT_KEY)
  ) {
    const response = await fetch(
      origin(url) + "/api/org/key?project=" + encodeURIComponent(project),
      { headers: { authorization: `Bearer ${key}` } },
    );
    if (!response.ok)
      throw new CliError(
        "The management key was refused. Run login and ask an owner or admin to approve.",
      );
    const me = (await response.json()) as {
      organization: Named;
      project: Named;
      key: { scopes: string[] };
    };
    out(
      `${origin(url)}\n${me.organization.name} / ${me.project.name}\nScopes: ${me.key.scopes.join(", ")}`,
    );
    return;
  }
  out(
    `${saved!.url}\n${saved!.organization?.name ?? "Organization"} / ${saved!.project?.name ?? "No project chosen"}\nScopes: ${saved!.scopes?.join(", ") ?? "check Settings"}`,
  );
}
