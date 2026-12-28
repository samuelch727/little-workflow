import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";
import { DEFAULT_AGENT_LIMITS } from "../agents/protocol.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const login = ["--key", "ldbak_test"];

beforeEach(() => {
  vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://limits.local");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
  fetch.mockResolvedValue(Response.json({ agent: { limits: DEFAULT_AGENT_LIMITS } }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("limits CLI", () => {
  it("reads effective limits without changing settings", async () => {
    await main(["limits", "patient", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://limits.local/v1/agents/patient", expect.objectContaining({ method: "GET" }));
    const output = vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
    for (const [field, value] of Object.entries(DEFAULT_AGENT_LIMITS)) expect(output).toContain(`${field.padEnd(30)} ${value}`);
  });

  it("sets every kebab-case flag in one partial settings patch", async () => {
    await main(["limits", "patient", ...login,
      "--turns-per-user-per-minute", "5", "--turns-per-user-per-day", "400",
      "--new-users-per-address-per-hour", "30", "--turns-per-connection-per-minute", "150",
      "--max-turn-seconds", "240", "--compute-seconds-per-user-per-day", "900",
    ]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://limits.local/v1/agents/patient/settings", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ limits: {
        turnsPerUserPerMinute: 5, turnsPerUserPerDay: 400, newUsersPerAddressPerHour: 30,
        turnsPerConnectionPerMinute: 150, maxTurnSeconds: 240, computeSecondsPerUserPerDay: 900,
      } }),
    }));
  });

  it("sends only the limit named in the command", async () => {
    await main(["limits", "patient", "--turns-per-user-per-day=1", ...login]);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: '{"limits":{"turnsPerUserPerDay":1}}' }));
  });

  // The live version may hold a step limit of its own, which only LittleDB can clear.
  it("names the command that sets the steps", async () => {
    await expect(main(["limits", "patient", "--max-steps", "101", ...login])).rejects.toThrow(/agents settings patient --max-steps 101\.$/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("can keep an agent on the folder tier with zero compute seconds", async () => {
    await main(["limits", "patient", "--compute-seconds-per-user-per-day", "0", ...login]);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: '{"limits":{"computeSecondsPerUserPerDay":0}}' }));
  });

  it.each([
    ["--max-step", "1"], ["--max-steps"], ["--max-steps", "0"],
    ["--max-turn-seconds", "901"], ["--turns-per-user-per-day", "1.5"], ["--turns-per-user-per-minute", "NaN"],
    ["--compute-seconds-per-user-per-day", "-1"], ["--compute-seconds-per-user-per-day", "Infinity"],
  ])("refuses unknown flags or invalid numbers before making a request: %j", async (...args) => {
    await expect(main(["limits", "patient", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
