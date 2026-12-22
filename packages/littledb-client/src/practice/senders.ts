import type { GenerateHarnessOptions } from "@little-stack/harness";
import { littleAgent, type LittleChat } from "../agents/client/index.js";
import { signUserToken } from "../agents/server/index.js";
import { practiceTracer, type HarnessTracer } from "../harness/tracer.js";
import { isRecord } from "../util.js";
import type { PracticeScenario, PracticeSender } from "./index.js";
import { retryRateLimit } from "./retry.js";

export type ManagedAgentSenderOptions = {
  url: string;
  userSecret: string;
  /** The connection URL explicitly authorized for this practice run. Use a dedicated test project. */
  authorizedTestUrl: string;
  fetch?: typeof fetch;
  facts?: (chat: Pick<LittleChat, "id" | "messages">, scenario: PracticeScenario) => Record<string, unknown> | Promise<Record<string, unknown>>;
};

/** Play a normal signed-user chat in the authorized test setup. */
export function managedAgentSender({ url, authorizedTestUrl, userSecret, facts, fetch = globalThis.fetch }: ManagedAgentSenderOptions): PracticeSender {
  let authorized: URL;
  let target: URL;
  try {
    authorized = new URL(authorizedTestUrl);
    target = new URL(url);
  } catch {
    throw new Error("Practice requires an authorized managed test connection URL.");
  }
  const base = target.href.replace(/\/$/u, "");
  const connection = /\/c\/([\w-]{1,100})\/?$/u.exec(target.pathname)?.[1];
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (base !== authorized.href.replace(/\/$/u, "") || connection === undefined ||
      !(target.protocol === "https:" || (target.protocol === "http:" && local)) ||
      target.username || target.password || /[?#]/u.test(target.href)) {
    throw new Error("Practice requires an authorized managed test connection URL.");
  }

  const pinnedFetch: typeof globalThis.fetch = async (input, init) => {
    if (String(input) !== `${base}/chat`) throw new Error("Unexpected managed practice request.");
    const response = await fetch(input, { ...init, redirect: "error" });
    if (response.redirected || (response.url && response.url !== String(input))) {
      throw new Error("Managed practice request changed destination.");
    }
    return response;
  };
  return async (scenario, { sessionId }) => {
    if (!scenario.user.startsWith("practice-")) throw new Error("Managed practice requires a practice user.");
    // A fresh token on each attempt lets a valid server retry window outlast the previous token.
    const user = () => signUserToken(userSecret, {
      user: scenario.user, connection, ...(scenario.params === undefined ? {} : { params: scenario.params }),
    });
    const chat = littleAgent(base, { user, fetch: pinnedFetch }).chat({ id: sessionId, context: { practice: true } });
    const messages: LittleChat["messages"][number][] = [];
    for (const turn of scenario.turns) {
      await retryRateLimit(async () => {
        await chat.send(turn);
        if (chat.errorDetails !== undefined) throw chat.errorDetails;
      });
      if (chat.messages.at(-1)?.role !== "assistant") throw new Error("Managed practice received no assistant reply.");
      // The client retains optimistic user messages for refused requests. Keep
      // only accepted turns when exposing the transcript to the facts hook.
      messages.push(...chat.messages.slice(-2));
    }
    const last = messages.at(-1);
    const reply = last?.parts.flatMap(part => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") ?? "";
    const metadata = last?.metadata;
    const traceId = isRecord(metadata) && isRecord(metadata.littledb) && typeof metadata.littledb.traceId === "string"
      ? metadata.littledb.traceId : undefined;
    return {
      sessionId: chat.id, reply, ...(traceId === undefined ? {} : { traceId }),
      ...(facts ? { facts: await facts({ id: chat.id, messages }, scenario) } : {}),
    };
  };
}

export type HarnessSenderOptions<TExtraBody = unknown> = {
  harness: GenerateHarnessOptions<unknown, TExtraBody>["harness"];
  tracer: HarnessTracer;
  facts?: (sessionId: string, scenario: PracticeScenario) => Record<string, unknown> | Promise<Record<string, unknown>>;
};

/** Play scripted turns in process. The harness supplies the model and host. */
export function harnessSender<TExtraBody>({ harness, tracer, facts }: HarnessSenderOptions<TExtraBody>): PracticeSender {
  return async (scenario, { sessionId }) => {
    const { generateHarness } = await import("@little-stack/harness");
    const scoped = tracer[practiceTracer]?.(scenario.user) ?? tracer;
    // An application can pass its existing tracer. Route it through the practice
    // hook once, while preserving unrelated callbacks attached to the harness.
    const practiceHarness = harness.config.onEvent === tracer.onEvent
      ? { ...harness, config: { ...harness.config, onEvent: scoped.onEvent } }
      : harness;
    const onEvent = practiceHarness.config.onEvent === scoped.onEvent ? {} : { onEvent: scoped.onEvent };
    let reply = "";
    let output: unknown;
    for (const prompt of scenario.turns) {
      const result = await generateHarness({
        harness: practiceHarness, session: sessionId, prompt, ...onEvent,
        // The synthetic sender supplies only the params envelope. The harness
        // owns the interpretation of its application-specific extraBody.
        ...(scenario.params === undefined ? {} : { extraBody: { params: scenario.params } as TExtraBody }),
      });
      if (result.status !== "completed") throw new Error("A practice turn did not complete.");
      reply = result.text;
      output = result.output;
    }
    await scoped.flush();
    const traceId = scoped.traceIdFor(sessionId);
    return { sessionId, reply, output, ...(traceId === undefined ? {} : { traceId }), ...(facts ? { facts: await facts(sessionId, scenario) } : {}) };
  };
}
