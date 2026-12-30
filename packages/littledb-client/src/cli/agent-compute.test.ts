import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const login = ["--key", "ldbak_test"];
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");

beforeEach(() => {
  vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://compute.local");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("compute credits CLI", () => {
  it("shows the project's recording mode and sends only the selected mode", async () => {
    fetch.mockResolvedValueOnce(Response.json({ settings: { computeBilling: "record" } }));
    await main(["credits", "compute", ...login]);
    expect(fetch).toHaveBeenLastCalledWith("http://compute.local/v1/settings", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain("Compute recording: record. Compute is not charged.");
    fetch.mockResolvedValueOnce(Response.json({ settings: { computeBilling: "off" } }));
    await main(["credits", "compute", "off", ...login]);
    expect(fetch).toHaveBeenLastCalledWith("http://compute.local/v1/settings", expect.objectContaining({ method: "PATCH", body: '{"computeBilling":"off"}' }));
  });

  it("reports the service's refusal to charge compute", async () => {
    fetch.mockResolvedValueOnce(Response.json({ error: "Compute isn't charged yet." }, { status: 400 }));
    await expect(main(["credits", "compute", "credits", ...login])).rejects.toThrow("Compute isn't charged yet");
    expect(fetch).toHaveBeenLastCalledWith("http://compute.local/v1/settings", expect.objectContaining({ method: "PATCH", body: '{"computeBilling":"credits"}' }));
  });

  it.each([["free"], ["record", "off"], ["--charge", "true"]])("refuses invalid recording commands before a request: %j", async (...args) => {
    await expect(main(["credits", "compute", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows recorded compute separately from the prepaid balance", async () => {
    fetch.mockResolvedValueOnce(Response.json({ credits: {
      account: "project:test", balanceUsd: 4, heldUsd: 0,
      caps: { projectMonthUsd: null, userDayUsd: 1, agentPerMinute: 120 }, autoTopUp: null, card: false, month: [], ledger: [],
      compute: { since: "2026-09-29T00:00:00Z", agents: [{ projectId: "test", agent: "patient", turns: 2, activeMs: 4_000, vcpuSeconds: 1, browserSeconds: 2.5, costUsd: 0.000073, charged: false }] },
      storage: { usdPerGbMonth: 0.04625, projects: [{ projectId: "test", bytes: 1_234_000_000, monthChargeUsd: 0.03 }] },
    } }));
    await main(["credits", ...login]);
    expect(output()).toContain("project:test: $4.00 left");
    expect(output()).toContain("stored files: 1234.0 MB now, $0.03 this month");
    expect(output()).toContain("Compute (not charged), last 30 days:");
    expect(output()).toContain("patient  2 turns, 1.000 active vCPU-seconds, 2.500 browser seconds, $0.000073 list-price estimate");
  });

  it("shows one listed user's scoped compute when present", async () => {
    fetch.mockResolvedValueOnce(Response.json({ users: [{ scope: "branch:dev", user: "anon:synthetic", firstSeen: "2026-10-29T00:00:00Z", lastSeen: "2026-10-29T01:00:00Z", turns: 2, compute: { turns: 1, activeMs: 3_000, vcpuSeconds: 0.75, browserSeconds: 0, costUsd: 0.000015, charged: false } }], cursor: null }));
    await main(["users", "list", "patient", "--branch", "dev", ...login]);
    expect(fetch).toHaveBeenLastCalledWith("http://compute.local/v1/agents/patient/users?scope=branch%3Adev", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain("compute, last 30 days: 0.750 active vCPU-seconds, 0.000 browser seconds, $0.000015 list-price estimate (not charged)");
  });
});
