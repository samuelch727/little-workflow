import assert from "node:assert/strict";
import test from "node:test";
import { call, cookieOf, member } from "./app.ts";

test("the calendar tool shows a person their own team's dates, and refuses a call without a proof", async t => {
  process.env.APP_TOOL_SECRET = "a secret for tests only";
  t.after(() => { delete process.env.APP_TOOL_SECRET; });
  const admin = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  const eve = await member(admin, "Eve", { team: "Field" });
  const { appTools, signPerson } = await import("../agents/assistant/app-tools.ts");
  const { POST } = await import("../app/api/tools/route.ts");
  let proof: (request: Request) => Request = request => request;
  t.mock.method(globalThis, "fetch", (request: Request) => POST(proof(request)));
  const ask = (person?: string) => appTools(() => person).company_calendar!.execute!({ from: "2027-01-01" }, { toolCallId: "test", messages: [], context: {} } as never) as unknown as Promise<{ events: { title: string }[] }>;

  assert.deepEqual((await ask(eve.id)).events.map(({ title }) => title), ["Closed", "Dealer round, north and south", "Bike fair"]);
  await assert.rejects(ask(), /401/u);
  await assert.rejects(ask("somebody"), /401/u);
  for (const wrong of [await signPerson("another secret", eve.id), await signPerson("a secret for tests only", eve.id, Date.now() - 3_600_000)]) {
    proof = request => new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-person": wrong } });
    await assert.rejects(ask(eve.id), /401/u);
  }
});

