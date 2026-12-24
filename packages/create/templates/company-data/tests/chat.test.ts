import assert from "node:assert/strict";
import { test } from "node:test";

// The app reads these once, when the route first loads.
Object.assign(process.env, {
  LITTLEDB_URL: "http://littledb.test", LITTLEDB_API_KEY: "not-a-key",
  COMPANY_DATA_GATEWAY_URL: "http://gateway.test/v1/gateway", COMPANY_DATA_GATEWAY_KEY: "not-a-key",
});

test("a follow-up reaches the model with the chat so far", async t => {
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).startsWith("http://gateway.test")) sent.push(String(init?.body));
    return Response.json({ error: { message: "Stop here." } }, { status: 400 });
  });
  const { POST } = await import("../app/api/chat/route");
  const say = (id: string, role: string, ...text: string[]) => ({ id, role, parts: text.map(text => ({ type: "text", text })) });
  const send = (...messages: unknown[]) => POST(new Request("http://127.0.0.1:3000/api/chat", {
    method: "POST", headers: { cookie: "pebble-demo-staff=mina" },
    body: JSON.stringify({ id: "3f0e7f6e-52a1-4a38-9d0b-0d6f3f6f5b11", messages }),
  }));

  await (await send(
    say("1", "user", "Show 2026 revenue"), say("2", "assistant", "Here it is."), say("3", "assistant"),
    say("4", "user", "Only the north"),
  )).text();
  const { input, store } = JSON.parse(sent[0]) as { store?: boolean; input: { role: string; content: string | { text: string }[] }[] };
  assert.equal(store, false);
  const said = input.filter(message => message.role === "user" || message.role === "assistant");
  assert.deepEqual(said.map(({ role, content }) => [role, typeof content === "string" ? content : content.map(part => part.text).join("")]), [
    ["user", "Show 2026 revenue"], ["assistant", "Here it is."], ["user", "Only the north"],
  ]);
  assert.equal((await send(say("1", "user", "Hello"), say("2", "assistant", "Hi."))).status, 400);
  assert.equal((await send()).status, 400);
});
