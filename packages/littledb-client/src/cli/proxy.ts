import { spawn } from "node:child_process";

import { hasProxyEnvironment } from "../network-diagnostics.js";
export { hasProxyEnvironment } from "../network-diagnostics.js";

export function proxyStartup(
  env: NodeJS.ProcessEnv,
  flags = process.allowedNodeEnvironmentFlags,
): "run" | "restart" {
  if (!hasProxyEnvironment(env) || env.NODE_USE_ENV_PROXY !== undefined)
    return "run";
  if (!flags.has("--use-env-proxy"))
    throw new Error(
      "CLI proxy support requires Node.js 22.21.0+ or 24.5.0+. Upgrade Node.js and retry.",
    );
  // Invalid env URLs can crash Node before the child's script runs, including
  // the raw URL in its own error output. Reject them here without echoing input.
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    if (!env[name]) continue;
    try {
      const url = new URL(env[name]);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
    } catch {
      throw new Error(`Use a valid http or https proxy URL in ${name}; percent-encode reserved @ : / characters in credentials.`);
    }
  }
  return "restart";
}

/** Node reads proxy configuration at startup, before fetch is initialized. */
export async function withEnvironmentProxy(run: () => Promise<void>): Promise<void> {
  if (proxyStartup(process.env) === "run") return run();
  const child = spawn(
    process.execPath,
    // Keep diagnostics to the request cause and hint. Suppress only Node's
    // known proxy-agent experimental notice; retain all other process warnings.
    [...process.execArgv, "--disable-warning=UNDICI-EHPA", ...process.argv.slice(1)],
    { env: { ...process.env, NODE_USE_ENV_PROXY: "1" }, stdio: "inherit" },
  );
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const forwards = signals.map((signal) => [signal, () => { child.kill(signal); }] as const);
  for (const [signal, forward] of forwards) process.on(signal, forward);
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (result.signal) {
      // Restore the default disposition before terminating with the child's signal.
      for (const [signal, forward] of forwards) process.removeListener(signal, forward);
      process.kill(process.pid, result.signal);
    } else process.exitCode = result.code ?? 1;
  } finally {
    for (const [signal, forward] of forwards) process.removeListener(signal, forward);
  }
}
