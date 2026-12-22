import { createHash, randomUUID } from "node:crypto";
import { streamHarness } from "@little-stack/harness";
import { z } from "zod";
import { createDemoDesk } from "../../../world/demo";
import { sampleCustomer } from "../../../world/sample-customers";
import { localBrowserRequest } from "../../sample-auth";

export const runtime = "nodejs";

const body = z.object({
  id: z.string().uuid(),
  customer: z.string(),
  messages: z.array(z.object({
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  })).min(1),
});

let desk: ReturnType<typeof createDemoDesk> | undefined;

export async function POST(request: Request) {
  if (!localBrowserRequest(request)) return new Response(null, { status: 403 });
  let raw: unknown;
  try { raw = await request.json(); } catch { return new Response(null, { status: 400 }); }
  const data = body.safeParse(raw);
  const customer = data.success ? sampleCustomer(data.data.customer) : undefined;
  if (!data.success || !customer) return new Response(null, { status: 400 });

  const browser = /(?:^|;\s*)desk-browser=([\da-f-]{36})(?:;|$)/i.exec(request.headers.get("cookie") ?? "")?.[1] ?? randomUUID();
  const session = createHash("sha256").update(JSON.stringify([browser, data.data.id, customer.id])).digest("hex");
  desk ??= createDemoDesk();
  return streamHarness({
    harness: desk, session, messages: data.data.messages, abortSignal: request.signal,
    extraBody: { params: { customerId: customer.id } },
  }).toUIMessageStreamResponse({
    headers: { "set-cookie": `desk-browser=${browser}; Path=/; HttpOnly; SameSite=Strict` },
  });
}
