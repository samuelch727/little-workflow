import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runAlerts } from "./alerts.js";
import { ApiError } from "./service-api.js";

const slack = { id: "place_1", kind: "slack", label: "#sample-desk", lastSentAt: Date.parse("2026-12-23T12:00:00Z"), failures: 0, failure: null };
const webhook = { id: "place_2", kind: "webhook", label: "alerts.example.test", lastSentAt: null, failures: 5, failure: { status: 500 } };
const matrix = { email: ["waiting"], slack: ["waiting", "rolled_back"], webhook: ["errors_jumped", "added_later"] };
const view = (over: object = {}) => ({
  project: "Desks", matrix, revision: 4, emailEnabled: true, ownEmailVerified: true, secretsAvailable: true, destinations: [slack, webhook], ...over,
});

function server(page: unknown = view(), answer: unknown = { ok: true }) {
  const sent: { project: string | undefined; body: Record<string, unknown> }[] = [];
  const request = vi.fn(async (flags: { project?: string }, method: string, path: string, body?: unknown) => {
    expect(path).toBe("/settings?alerts=true");
    if (method === "PATCH") sent.push({ project: flags.project, body: body as Record<string, unknown> });
    const reply = method === "GET" ? page : answer;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const out: string[] = [];
  return { go: (...argv: string[]) => runAlerts(argv, request, line => out.push(line)), out, sent, request };
}

beforeEach(() => { vi.stubEnv("npm_command", undefined); });
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

test("lists what is sent and where, with why a destination stopped", async () => {
  const s = server();
  await s.go();
  expect(s.out[0]!.split("\n")).toEqual([
    "                   Email    Slack    Webhook",
    "waiting            on       on       off      A fix waits for you",
    "rolled-back        off      on       off      A version was rolled back",
    "model-key-failing  off      off      off      A provider key stops working",
    "errors-jumped      off      off      on       Errors jump",
    "spend-jumped       off      off      off      Spend jumps or reaches a limit",
    "", "Where they go",
    "  #sample-desk  Slack  last sent 2026-12-23T12:00:00.000Z  place_1",
    "  alerts.example.test  Webhook  stopped after 5 failed tries, it answered HTTP 500  place_2",
  ]);
  await s.go("list", "--json");
  expect(JSON.parse(s.out[1]!)).toMatchObject({ revision: 4, destinations: [{ id: "place_1" }, { id: "place_2" }] });
  const empty = server(view({ destinations: [], emailEnabled: false }));
  await empty.go("list", "--project", "desks");
  expect(empty.out[0]).toContain('They go nowhere yet. Add a destination with littledb alerts add slack <url> --channel "#channel".');
  expect(empty.out[0]).toContain("Email isn't set up on this server.");
  expect(empty.out[0]).toContain("waiting                     on       off");
});

test("adds a destination and prints a webhook's new signing secret once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-alerts-"));
  try {
    const [address, own] = [join(directory, "address"), join(directory, "secret")];
    await writeFile(address, "https://hooks.slack.com/services/SYNTHETIC/CHANNEL/example\n");
    await writeFile(own, "synthetic_fixture_signing_secret_only\n");
    const s = server();
    await s.go("add", "email", "--project", "desks");
    await s.go("add", "slack", `@${address}`, "--channel", "#sample-desk");
    await s.go("add", "webhook", "https://alerts.example.test/receive", "--secret", `@${own}`);
    await s.go("add", "webhook", "https://alerts.example.test/receive");
    await s.go("add", "webhook", "https://alerts.example.test/receive", "--json");
    const [first, second] = s.sent.slice(-2).map(({ body }) => body.secret as string);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(s.sent).toEqual([
      { project: "desks", body: { op: "add", kind: "email" } },
      { project: undefined, body: { op: "add", kind: "slack", address: "https://hooks.slack.com/services/SYNTHETIC/CHANNEL/example", channel: "#sample-desk" } },
      { project: undefined, body: { op: "add", kind: "webhook", address: "https://alerts.example.test/receive", secret: "synthetic_fixture_signing_secret_only" } },
      { project: undefined, body: { op: "add", kind: "webhook", address: "https://alerts.example.test/receive", secret: first } },
      { project: undefined, body: { op: "add", kind: "webhook", address: "https://alerts.example.test/receive", secret: second } },
    ]);
    expect(s.out).toEqual([
      "Alerts for this project now go to your email, too.",
      "Alerts for this project now go to #sample-desk.",
      "Alerts for this project now go to this webhook.",
      `Alerts for this project now go to this webhook.\nSigning secret: ${first}\nSave it now. LittleDB doesn't show it again.`,
      JSON.stringify({ ok: true, kind: "webhook", secret: second }, null, 2),
    ]);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("turns one alert on or off and keeps the rest, also alerts it doesn't know", async () => {
  const s = server();
  await s.go("set", "webhook", "rolled-back", "on");
  await s.go("set", "slack", "waiting", "off");
  await s.go("set", "slack", "rolled_back", "on");
  expect(s.sent.map(({ body }) => body)).toEqual([
    { op: "set", revision: 4, matrix: { ...matrix, webhook: ["errors_jumped", "added_later", "rolled_back"] } },
    { op: "set", revision: 4, matrix: { ...matrix, slack: ["rolled_back"] } },
  ]);
  expect(s.out).toEqual([
    'Webhook: "A version was rolled back" is on.', 'Slack: "A fix waits for you" is off.', 'Slack: "A version was rolled back" is on.',
  ]);
});

test("tests, resumes and removes a destination by its ID or its name", async () => {
  const s = server();
  await s.go("test", "#sample-desk");
  await s.go("retry", "place_2");
  await s.go("remove", "alerts.example.test", "--json");
  expect(s.sent.map(({ body }) => body)).toEqual([{ op: "test", id: "place_1" }, { op: "retry", id: "place_2" }, { op: "remove", id: "place_2" }]);
  expect(s.out).toEqual(["A test went to #sample-desk.", "Alerts go to alerts.example.test again.", JSON.stringify({ id: "place_2", ok: true }, null, 2)]);
  const failed = server(view(), { ok: false, failure: { status: 404 } });
  await expect(failed.go("test", "place_1")).rejects.toThrow("The test didn't reach #sample-desk: it answered HTTP 404.");
  await failed.go("test", "place_1", "--json");
  expect(process.exitCode).toBe(1);
  const twice = server(view({ destinations: [webhook, { ...webhook, id: "place_3" }] }));
  await expect(twice.go("remove", "alerts.example.test")).rejects.toThrow("More than one destination is called alerts.example.test. Use its ID from littledb alerts list.");
  await expect(twice.go("remove", "elsewhere")).rejects.toThrow("No destination is called elsewhere.");
  expect(twice.sent).toEqual([]);
});

test("asks for nothing it can't use, and sends no address to a LittleDB that can't keep it", async () => {
  const s = server();
  for (const argv of [["add"], ["add", "slack"], ["add", "email", "me@example.test"], ["add", "pager", "x"], ["set", "slack", "waiting"], ["set", "slack", "waiting", "maybe"],
    ["test"], ["pause", "place_1"], ["list", "more"], ["list", "--secret", "x"], ["test", "place_1", "--channel", "#x"], ["--project", ""]]) {
    await expect(s.go(...argv), argv.join(" ")).rejects.toThrow("Usage: littledb alerts [list]");
  }
  await expect(s.go("add", "slack", "https://hooks.slack.com/services/A/B/c")).rejects.toThrow("Name the channel");
  await expect(s.go("add", "webhook", "https://alerts.example.test/", "--secret", "typed")).rejects.toThrow("stays out of your shell history");
  await expect(s.go("set", "pager", "waiting", "on")).rejects.toThrow("Use email, slack, webhook.");
  await expect(s.go("set", "slack", "toString", "on")).rejects.toThrow("Use one of these alerts: waiting, rolled-back,");
  expect(s.request).not.toHaveBeenCalled();
  const old = server({ settings: {}, effectivePolicy: {} });
  await expect(old.go("add", "webhook", "https://alerts.example.test/")).rejects.toThrow("can't manage alerts from the terminal yet");
  expect(old.sent).toEqual([]);
  await expect(server(new ApiError(403, "LittleDB 403: This needs an admin.")).go()).rejects.toThrow("This needs an admin.");
});
