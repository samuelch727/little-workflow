import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";
import type { ScheduleStatus } from "../agents/protocol.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const login = ["--key", "ldbak_test"];
const schedule: ScheduleStatus = {
  id: "daily", cron: "0 9 * * *", timezone: "Asia/Hong_Kong", session: "briefing", catchUp: true,
  kind: "prompt", runnable: true, paused: false, handledThrough: "2026-10-29T01:00:00.000Z",
  nextAt: "2026-10-30T01:00:00.000Z", lastRunAt: "2026-10-29T01:00:00.000Z", lastResult: "ok",
};
const typed = { id: "typed-daily", kind: "type", runnable: false, reason: "Its handler does not run on the hosted service." } satisfies Partial<ScheduleStatus>;

beforeEach(() => {
  vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://schedules.local");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");

describe("schedules CLI", () => {
  it("lists production timing, status and results, and marks unknown specs as not runnable", async () => {
    fetch.mockResolvedValue(Response.json({ schedules: [schedule, { ...schedule, ...typed }] }));
    await main(["schedules", "patient", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://schedules.local/v1/agents/patient/schedules", expect.objectContaining({ method: "GET" }));
    for (const text of ["daily  active", "0 9 * * * (Asia/Hong_Kong)", "session briefing", "catch-up on", schedule.nextAt!, "result: ok", "typed-daily  not runnable", typed.reason]) expect(output()).toContain(text);
  });

  it("shows an empty production list", async () => {
    fetch.mockResolvedValue(Response.json({ schedules: [] }));
    await main(["schedules", "patient", ...login]);
    expect(output()).toBe("No schedules on production.\n");
  });

  it("queues a manual run and shows its chat", async () => {
    fetch.mockResolvedValue(Response.json({ queued: true, chatId: "daily-20261029T010000Z" }));
    await main(["schedules", "run", "patient", "daily", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://schedules.local/v1/agents/patient/schedules/daily/run", expect.objectContaining({ method: "POST" }));
    expect(output()).toContain("Queued daily in chat daily-20261029T010000Z.");
  });

  it("shows why a run was not queued", async () => {
    fetch.mockResolvedValue(Response.json({ queued: false, chatId: "briefing", reason: "already queued" }));
    await main(["schedules", "run", "patient", "daily", ...login]);
    expect(output()).toContain("daily was not queued: already queued");
  });

  it.each(["pause", "resume"] as const)("%ss a schedule", async (action) => {
    fetch.mockResolvedValue(Response.json({ schedule: { ...schedule, paused: action === "pause" } }));
    await main(["schedules", action, "patient", "daily", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`http://schedules.local/v1/agents/patient/schedules/daily/${action}`, expect.objectContaining({ method: "POST" }));
    expect(output()).toContain(action === "pause" ? "Paused daily." : `Resumed daily; next run ${schedule.nextAt}.`);
  });

  it("status reads only the production manifest without another request", async () => {
    fetch.mockResolvedValue(Response.json({ agent: {
      name: "patient", productionBranch: "main", production: { id: "production", number: 1 }, productionUrl: "https://agents.local/c/production",
      users: "anonymous", allowedOrigins: ["*"], branches: [], deployments: [
        { id: "preview", number: 2, branch: "dev", createdAt: "2026-10-29T01:00:00Z", manifest: { schedules: [{ ...schedule, id: "preview-only" }] } },
        { id: "production", number: 1, branch: "main", createdAt: "2026-10-28T01:00:00Z", manifest: { schedules: [{ id: "new-daily", cron: "0 9 * * *", timezone: "UTC", session: "new", catchUp: false, kind: "prompt" }] } },
      ],
    } }));
    await main(["status", "patient", ...login]);
    expect(output()).toContain("new-daily: 0 9 * * * (UTC), session new, catch-up off");
    expect(output()).not.toContain("preview-only");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("status falls back to authoritative schedules when production is outside the recent deployments", async () => {
    fetch.mockResolvedValueOnce(Response.json({ agent: {
      name: "patient", productionBranch: "main", production: { id: "older-production", number: 1 }, productionUrl: "https://agents.local/c/production",
      users: "anonymous", allowedOrigins: ["*"], branches: [], deployments: Array.from({ length: 100 }, (_, index) => ({
        id: `preview-${index}`, number: index + 2, branch: "dev", createdAt: "2026-10-29T01:00:00Z", manifest: { schedules: [{ ...schedule, id: "preview-only" }] },
      })),
    } })).mockResolvedValueOnce(Response.json({ schedules: [{ ...schedule, ...typed }, schedule] }));
    await main(["status", "patient", ...login]);
    expect(fetch).toHaveBeenNthCalledWith(2, "http://schedules.local/v1/agents/patient/schedules", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain(`typed-daily: not runnable. ${typed.reason}`);
    expect(output()).toContain("daily: 0 9 * * * (Asia/Hong_Kong), session briefing, catch-up on");
    expect(output()).not.toContain("preview-only");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [], ["run"], ["run", "patient"], ["pause", "patient"], ["resume", "patient"],
    ["patient", "extra"], ["run", "patient", "daily", "extra"], ["patient", "--branch", "dev"], ["patient", "--typo", "1"],
  ])("refuses invalid commands before making a request: %j", async (...args) => {
    await expect(main(["schedules", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
