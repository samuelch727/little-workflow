import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const login = ["--key", "ldbak_test"];
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
beforeEach(() => { vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://inbound.local"); vi.spyOn(process.stdout, "write").mockImplementation(() => true); fetch.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("email CLI", () => {
  it("shows disabled email and an empty sender list", async () => {
    fetch.mockResolvedValue(Response.json({ agent: { email: { enabled: false, allowFrom: [] } } }));
    await main(["email", "patient", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://inbound.local/v1/agents/patient", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain("Email: disabled\nAllowed senders: nobody");
  });
  it("enables email with canonical CSV sender rules", async () => {
    fetch.mockResolvedValue(Response.json({ agent: { email: { enabled: true, allowFrom: ["example.edu", "person@example.org"] } } }));
    await main(["email", "patient", "--enable", "--allow", "Example.EDU, Person@Example.ORG", ...login]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://inbound.local/v1/agents/patient/settings", expect.objectContaining({ method: "PATCH", body: '{"email":{"enabled":true,"allowFrom":["example.edu","person@example.org"]}}' }));
  });
  it("disables email without clearing sender rules, and accepts an explicit empty list", async () => {
    fetch.mockImplementation(async () => Response.json({ agent: { email: { enabled: false, allowFrom: ["example.edu"] } } }));
    await main(["email", "patient", "--disable", ...login]);
    expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: '{"email":{"enabled":false}}' }));
    await main(["email", "patient", "--allow", "", ...login]);
    expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: '{"email":{"allowFrom":[]}}' }));
  });
  it.each([[], ["patient", "extra"], ["patient", "--enable", "--disable"], ["patient", "--enable=false"], ["patient", "--allow", "*.example.edu"], ["patient", "--allow"], ["patient", "--typo", "yes"]])("rejects invalid email arguments locally: %j", async (...args) => {
    await expect(main(["email", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("webhooks CLI", () => {
  function responses(own: { name: string; branch: string | null }[] = [], inherited: { name: string }[] = []) {
    fetch.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      return Response.json(path === "/v1/secrets" ? { secrets: inherited } : path.endsWith("/secrets") ? { secrets: own } : { agent: { productionUrl: "https://agents.local/c/production", productionBranch: "main", webhookCallbackHosts: ["callbacks.example.com"] } });
    });
  }
  it("prints the production HTTP URL and only masked secret-presence data, including inherited secrets", async () => {
    responses([{ name: "WEBHOOK_SECRET", branch: "dev" }], [{ name: "WEBHOOK_SECRET" }]);
    await main(["webhooks", "patient", ...login]);
    expect(output()).toContain("HTTP webhook: https://agents.local/c/production/webhooks/http");
    expect(output()).toContain("WEBHOOK_SECRET: set");
    expect(output()).toContain("Callback hosts: callbacks.example.com");
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname).sort()).toEqual(["/v1/agents/patient", "/v1/agents/patient/secrets", "/v1/secrets"]);
  });
  it("does not call a preview-only secret configured on production", async () => {
    responses([{ name: "WEBHOOK_SECRET", branch: "dev" }]);
    await main(["webhooks", "patient", ...login]);
    expect(output()).toContain("WEBHOOK_SECRET: not set");
  });
  it("sets canonical callback hosts, and can remove them all", async () => {
    responses();
    await main(["webhooks", "patient", "--callback-hosts", "Callbacks.Example.COM:8443,127.0.0.1:18080", ...login]);
    expect(fetch).toHaveBeenNthCalledWith(1, "http://inbound.local/v1/agents/patient/settings", expect.objectContaining({ method: "PATCH", body: '{"webhookCallbackHosts":["callbacks.example.com:8443","127.0.0.1:18080"]}' }));
    await main(["webhooks", "patient", "--no-callbacks", ...login]);
    expect(fetch).toHaveBeenCalledWith("http://inbound.local/v1/agents/patient/settings", expect.objectContaining({ method: "PATCH", body: '{"webhookCallbackHosts":[]}' }));
  });
  it.each([[], ["patient", "extra"], ["patient", "--callback-hosts", "https://example.com"], ["patient", "--callback-hosts", "example.com", "--no-callbacks"], ["patient", "--no-callbacks=false"], ["patient", "--secret", "never-a-flag"]])("rejects invalid webhook arguments locally: %j", async (...args) => {
    await expect(main(["webhooks", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
