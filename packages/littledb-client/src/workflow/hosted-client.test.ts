import { expect, expectTypeOf, test } from "vitest";
import { createLittleDB } from "../index.js";
import type { HostedWorkflowOutput } from "./hosted-client.js";

declare module "./hosted-client.js" {
  interface HostedWorkflowOutputs {
    "fixture-workflow": { readonly summary: string };
  }
}

test("hosted workflows use the run routes and preserve the event stream", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const encoder = new TextEncoder();
  const db = createLittleDB({
    url: "https://workflow.invalid",
    apiKey: "synthetic",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/events")) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("data: {}\n\n"));
            controller.close();
          },
        }));
      }
      if (String(url).endsWith("/cancel")) return Response.json({ status: "cancelled" });
      if (init?.method === "POST") return Response.json({ runId: "run_fixture" }, { status: 202 });
      return Response.json({ runId: "run_fixture", status: "completed", output: { summary: "fixture" } });
    },
  });
  expect(await db.workflows.run("fixture-workflow", null, {
    wait: 30,
    idempotencyKey: "request-fixture",
    branch: "test",
  })).toEqual({ runId: "run_fixture", status: "running" });
  const result = await db.workflows.get("fixture-workflow", "run_fixture");
  if (result.status !== "completed") throw new Error("Expected a completed result.");
  expectTypeOf(result.output).toEqualTypeOf<{ readonly summary: string }>();
  expectTypeOf<HostedWorkflowOutput<"new-workflow">>().toBeUnknown();
  expect(result.output.summary).toBe("fixture");
  const events = await db.workflows.events("fixture-workflow", "run_fixture");
  expect(await new Response(events).text()).toBe("data: {}\n\n");
  expect(await db.workflows.cancel("fixture-workflow", "run_fixture")).toEqual({ status: "cancelled" });
  expect(calls.map(({ init }) => init?.method ?? "GET")).toEqual(["POST", "GET", "GET", "POST"]);
  expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
    "/v1/workflows/fixture-workflow/runs",
    "/v1/workflows/fixture-workflow/runs/run_fixture",
    "/v1/workflows/fixture-workflow/runs/run_fixture/events",
    "/v1/workflows/fixture-workflow/runs/run_fixture/cancel",
  ]);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    input: null, wait: 30, idempotencyKey: "request-fixture", branch: "test",
  });
  expect(new Headers(calls[2]?.init?.headers).get("accept")).toBe("text/event-stream");
  await db.shutdown();
});
