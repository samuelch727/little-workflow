// Manual check from the repository root on Linux or macOS, after pnpm install:
// npm --prefix packages/create run verify:pebble-browser
// Use system Chromium, set CHROMIUM_EXECUTABLE, or run
// pnpm --filter @little-stack/create exec playwright install chromium.
// PEBBLE_EVIDENCE_DIR can point to a directory for screenshots and report.json.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const createPackage = fileURLToPath(new URL("../", import.meta.url));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const host = "127.0.0.1";
const title = "Weekly sales";
const change = 'Change my page "Weekly sales": show the cities too.';
const attachment = "pebble-browser-fixture.txt";
const password = randomUUID();
const checks = [];
const browserErrors = [];
const requestFailures = [];
const externalRequests = new Set();
const evidenceParent = process.env.PEBBLE_EVIDENCE_DIR ?? tmpdir();
await mkdir(evidenceParent, { recursive: true });
const evidence = await mkdtemp(join(evidenceParent, "pebble-browser-"));
const scratch = await mkdtemp(join(tmpdir(), "pebble-app-"));
const app = join(scratch, "pebble");
console.log(`Pebble browser evidence: ${evidence}`);

let browser, context, page, activeCommand, devServer, interrupted;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    interrupted = signal;
    activeCommand?.terminate("SIGTERM");
    devServer?.terminate("SIGTERM");
    void browser?.close().catch(() => {});
  });
}

function start(command, args, cwd, env = process.env) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let tail = "", failure, exited;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { tail = (tail + chunk.toString()).slice(-12_000); });
  }
  child.once("error", error => { failure = error.message; });
  const done = new Promise(resolve => {
    child.once("close", (code, signal) => {
      exited = { code, signal, failure };
      resolve(exited);
    });
  });
  const terminate = (signal) => {
    if (child.pid === undefined) return;
    try {
      // npm, dev.ts and Next run in the same process group.
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  return {
    done, terminate,
    get exited() { return exited; },
    get output() { return redact(tail); },
    async stop() {
      terminate("SIGTERM");
      await Promise.race([done, pause(5_000, undefined, { ref: false })]);
      terminate("SIGKILL");
      await done;
    },
  };
}

async function run(command, args, cwd) {
  assert(!interrupted, `Interrupted by ${interrupted}`);
  const child = activeCommand = start(command, args, cwd);
  try {
    const result = await Promise.race([child.done, pause(300_000, null, { ref: false })]);
    assert(result?.code === 0, `${command} ${args.join(" ")} failed (${result?.failure ?? result?.signal ?? result?.code ?? "timeout"}).\n${child.output}`);
  } finally {
    await child.stop();
    activeCommand = undefined;
  }
}

async function scaffold() {
  const archives = {};
  for (const name of ["little-harness", "little-workflow", "littledb-client"]) {
    const directory = join(repo, "packages", name);
    const { name: dependency, version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    await run("pnpm", ["pack", "--pack-destination", scratch], directory);
    archives[dependency] = `file:${join(scratch, `${dependency.slice(1).replace("/", "-")}-${version}.tgz`)}`;
  }
  await run("pnpm", ["run", "build"], createPackage);
  await run(process.execPath, [join(createPackage, "dist/cli.js"), app, "--template", "assistant",
    "--package-manager", "npm", "--yes", "--no-install"], scratch);

  // Install the same checkout's SDKs, including Harness where Workflow depends on it.
  const manifestPath = join(app, "package.json");
  const manifest = await readFile(manifestPath, "utf8");
  const pkg = JSON.parse(manifest);
  for (const [dependency, archive] of Object.entries(archives)) {
    assert(Object.hasOwn(pkg.dependencies, dependency), `Assistant template depends on ${dependency}`);
    pkg.dependencies[dependency] = archive;
  }
  pkg.overrides = { ...pkg.overrides, "@little-stack/harness": "$@little-stack/harness" };
  await writeFile(manifestPath, JSON.stringify(pkg, null, 2));
  await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], app);
  await writeFile(manifestPath, manifest);
}

async function availablePort() {
  const reservation = createServer();
  await new Promise((resolve, reject) => reservation.once("error", reject).listen(0, host, resolve));
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}

async function ready(origin) {
  const deadline = Date.now() + 90_000;
  let last = "no response";
  while (Date.now() < deadline && !devServer.exited && !interrupted) {
    try {
      const response = await fetch(`${origin}/sign-up`, { signal: AbortSignal.timeout(5_000) });
      await response.body?.cancel();
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error.message;
    }
    await pause(250);
  }
  assert.fail(`npm run dev did not serve /sign-up (${last}).\n${devServer.output}`);
}

function redact(text) {
  return text.replaceAll(password, "[redacted]");
}

async function capture(check) {
  if (!page || page.isClosed()) return;
  const filename = `${check.name}.png`;
  try {
    await page.screenshot({
      path: join(evidence, filename), animations: "disabled", timeout: 10_000,
      mask: [page.locator('input[type="password"]')],
    });
    check.screenshot = filename;
  } catch (error) {
    check.screenshotError = redact(error.message);
  }
}

async function step(name, action, { requires = true } = {}) {
  const check = { name };
  checks.push(check);
  if (!requires || interrupted) {
    check.status = "blocked";
    return false;
  }
  try {
    await action(check);
    check.status = "passed";
  } catch (error) {
    check.status = "failed";
    check.error = redact(error.message);
  }
  if (!check.screenshot) await capture(check);
  if (check.status === "passed" && check.screenshotError) check.status = "failed";
  console.log(`${check.status}: ${name}${check.error ? ` — ${check.error}` : ""}`);
  return check.status === "passed";
}

const message = () => page.getByRole("textbox", { name: "Message Pebble", exact: true });
const send = () => page.getByRole("button", { name: "Send", exact: true });
const words = (text) => page.getByText(text, { exact: true });
const helperWorking = () => page.getByRole("list", { name: "Helpers" })
  .getByRole("button", { name: /^Cities in the chart\b/u })
  .locator('[data-presence="working"]:not([data-off])');
const cities = () => page.getByRole("columnheader", { name: "City", exact: true });

async function say(text) {
  await message().fill(text);
  await send().click();
}

async function verify(origin) {
  context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 1050 } });
  context.setDefaultTimeout(20_000);
  context.setDefaultNavigationTimeout(90_000);
  await context.route(url => ["http:", "https:"].includes(url.protocol) && url.origin !== origin, route => {
    externalRequests.add(new URL(route.request().url()).origin);
    return route.abort();
  });
  context.on("requestfailed", request => {
    const url = new URL(request.url());
    if (url.origin === origin) requestFailures.push({
      step: checks.at(-1)?.name, method: request.method(), path: url.pathname,
      error: request.failure()?.errorText,
    });
  });
  context.on("page", tab => {
    tab.on("pageerror", error => browserErrors.push({
      step: checks.at(-1)?.name, type: "pageerror", text: redact(error.message),
    }));
    tab.on("console", entry => {
      if (entry.type() !== "error") return;
      const { url, lineNumber } = entry.location();
      browserErrors.push({
        step: checks.at(-1)?.name, type: "console.error", text: redact(entry.text()),
        path: url ? new URL(url, origin).pathname : "", line: lineNumber + 1,
      });
    });
  });
  page = await context.newPage();
  const signedIn = await step("01-sign-up", async () => {
    await page.goto("/sign-up");
    await page.getByLabel("Name", { exact: true }).fill("Browser Fixture");
    await page.getByLabel("Email", { exact: true }).fill("pebble-browser@example.test");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    // The first signed-in navigation compiles the full Next.js app.
    await message().waitFor({ timeout: 90_000 });
  });

  await step("02-chat-reply", async () => {
    await say("How many City 2 do we have?");
    await page.getByText(/City 2: 6 in stock/u).waitFor();
  }, { requires: signedIn });

  let pagePath, initial;
  async function savedPage() {
    const response = await context.request.get(`/api${pagePath}`, { timeout: 5_000 });
    assert(response.ok(), `Reading the saved page returned HTTP ${response.status()}`);
    return response.json();
  }
  async function openChat() {
    await page.goto("/");
    await message().waitFor();
  }

  const seeded = await step("03-create-weekly-sales", async () => {
    await say("Make me a page of our sales, week by week");
    await words("This is the best week since the start of November. Switch to euros to see what it brought in.").waitFor();
    await page.goto("/pages");
    pagePath = await page.getByRole("link", { name: /^Weekly sales\b/u }).getAttribute("href");
    assert.match(pagePath, /^\/pages\/[\da-f-]+$/u);
    await page.goto(pagePath);
    await words("This week").waitFor();
    initial = await savedPage();
    assert.equal(initial.version, 1);
    assert.equal(await cities().count(), 0);
  }, { requires: signedIn });

  const started = await step("04-helper-starts", async () => {
    await openChat();
    await say(change);
    await helperWorking().waitFor();
  }, { requires: seeded });

  await step("05-reply-while-helper-works", async () => {
    assert(await helperWorking().isVisible(), "The helper finished before the follow-up could be sent");
    await say("What do you remember about me?");
    await words("Nothing yet. Tell me something to remember.").waitFor();
    assert(await helperWorking().isVisible(), "The follow-up reply did not appear while the helper was working");
  }, { requires: started });

  await step("06-helper-page", async () => {
    await page.getByRole("button", { name: /Weekly sales Page, version 2/u }).waitFor();
    await page.goto(pagePath);
    await cities().waitFor();
    assert.equal((await savedPage()).version, initial.version + 1);
  }, { requires: seeded });

  const closed = await step("07-close-after-asking", async check => {
    // Use the app's history to restore the original synthetic page for the second edit.
    const latest = await savedPage();
    if (latest.version > initial.version) {
      await page.goto(`${pagePath}?version=${initial.version}`);
      const restore = page.getByRole("button", { name: "Use this version", exact: true });
      await restore.click();
      await restore.waitFor({ state: "hidden" });
      const restored = await savedPage();
      assert.equal(restored.version, latest.version + 1, "Restoring should save a new version");
      assert.equal(restored.source, initial.source, "The page must be back to its original content");
      initial = restored;
    }
    await openChat();
    await message().fill(change);
    await capture(check);
    const [accepted] = await Promise.all([
      page.waitForResponse(response => response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/api/agent/") &&
        response.request().postData()?.includes("show the cities too.")),
      send().click(),
    ]);
    assert(accepted.ok(), `Submitting the edit returned HTTP ${accepted.status()}`);
    // Run the normal tab-close lifecycle while the turn is still streaming.
    await Promise.all([
      page.waitForEvent("close", { timeout: 5_000 }),
      page.close({ runBeforeUnload: true }),
    ]);
    assert.equal(context.pages().length, 0, "The browser must have no open app page");
  }, { requires: seeded });

  await step("08-reopen-helper-page", async () => {
    // A read-only probe verifies that reopening the app did not finish the helper.
    const deadline = Date.now() + 60_000;
    let saved;
    try {
      do {
        saved = await savedPage();
        if (saved.version > initial.version) break;
        await pause(500);
      } while (Date.now() < deadline && !interrupted);
    } finally {
      page = await context.newPage();
      await page.goto(pagePath);
    }
    assert.equal(saved?.version, initial.version + 1, "The edit was not saved while the tab was closed");
    await cities().waitFor();
  }, { requires: closed });

  const attached = await step("09-attach-file", async () => {
    await openChat();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("button", { name: "Add files", exact: true }).click(),
    ]);
    await chooser.setFiles({ name: attachment, mimeType: "text/plain", buffer: Buffer.from("Synthetic Pebble browser fixture.\n") });
    await page.getByRole("list", { name: "Files to send" }).getByText(attachment, { exact: true }).waitFor();
  }, { requires: signedIn });

  const sentFile = () => page.getByRole("list", { name: "Files", exact: true }).getByText(attachment, { exact: true });
  const sent = await step("10-send-file", async () => {
    await say("Here is a test attachment.");
    await sentFile().waitFor();
    await words(`I got ${attachment}. A language model would read it now. I'm a stand-in with a small script, so I can't.`).waitFor();
  }, { requires: attached });

  await step("11-reload-file", async () => {
    await page.reload();
    await sentFile().waitFor();
  }, { requires: sent });

  await step("12-console", async () => {
    // Chromium ends what a page still loads when the check goes on to another one, and the page says so.
    const unexpected = browserErrors.filter(({ step, text }) => !(/Failed to fetch/u.test(text) &&
      requestFailures.some(failure => failure.step === step && failure.error === "net::ERR_ABORTED")));
    assert.deepEqual(unexpected, [], "Chromium reported console errors or uncaught exceptions");
    assert.deepEqual([...externalRequests], [], "Chromium attempted requests outside the local app");
  });
}

try {
  const executablePath = process.env.CHROMIUM_EXECUTABLE ??
    (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
  browser = await chromium.launch({ executablePath });
  await scaffold();
  const port = await availablePort();
  const origin = `http://${host}:${port}`;
  devServer = start("npm", ["run", "dev"], app, {
    PATH: process.env.PATH,
    PORT: String(port),
    NEXT_TELEMETRY_DISABLED: "1",
  });
  await ready(origin);
  await verify(origin);
} catch (error) {
  const setup = { name: "setup-or-runner", status: "failed", error: redact(error.message) };
  await capture(setup);
  checks.push(setup);
  console.error(setup.error);
} finally {
  for (const [name, cleanup] of [
    ["Chromium", () => browser?.close()],
    ["development server", () => devServer?.stop()],
    ["temporary app", () => rm(scratch, { recursive: true, force: true })],
  ]) {
    try {
      await cleanup();
    } catch (error) {
      checks.push({ name: `clean-up-${name}`, status: "failed", error: redact(error.message) });
    }
  }
  const report = { checks, browserErrors, requestFailures, externalRequests: [...externalRequests], interrupted };
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`Report: ${join(evidence, "report.json")}`);
  if (interrupted || checks.some(({ status }) => status !== "passed")) process.exitCode = 1;
}
