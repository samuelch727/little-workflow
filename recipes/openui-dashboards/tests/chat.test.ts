import assert from "node:assert/strict";
import { test } from "node:test";
import { POST as chat } from "../app/api/chat/route.ts";
import { POST as signIn } from "../app/api/viewer/route.ts";
import { localRequest as request } from "./fixtures.ts";

test("a follow-up reaches the model with the chat so far", async t => {
  process.env.DEEPSEEK_API_KEY = "not-a-key";
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(String(init.body));
    return Response.json({ error: { message: "Stop here." } }, { status: 400 });
  });
  const cookies = (await signIn(request("/api/viewer", { id: "mei" }))).headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");
  const say = (id: string, role: string, ...text: string[]) => ({ id, role, parts: text.map(text => ({ type: "text", text })) });
  const send = (...messages: unknown[]) => chat(request("/api/chat", { id: "chat", messages }, cookies));

  const response = await send(
    say("1", "user", "Attrition by department"), say("2", "assistant", "Here it is."), say("3", "assistant"),
    say("4", "user", "Include dismissals too"),
  );
  await response.text();
  const { messages } = JSON.parse(sent[0]!) as { messages: { role: string; content: string }[] };
  assert.deepEqual(messages.slice(1).map(({ role, content }) => [role, content]), [
    ["user", "Attrition by department"], ["assistant", "Here it is."], ["user", "Include dismissals too"],
  ]);
  assert.equal((await send(say("1", "user", "Hello"), say("2", "assistant", "Hi."))).status, 400);
  assert.equal((await send()).status, 400);
});
