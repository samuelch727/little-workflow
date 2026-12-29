import type { ChatSummary, LittleAgent } from "@little-stack/littledb/agents/client";

// LittleDB gives a list in pages. These read all of them.

export async function everyChat(agent: LittleAgent) {
  const chats: ChatSummary[] = [];
  for (let cursor: string | null | undefined; cursor !== null;) {
    const page = await agent.chats({ cursor, limit: 100 });
    chats.push(...page.chats);
    cursor = page.cursor;
  }
  return chats;
}

export async function everyWatch(agent: LittleAgent) {
  const { enabled, triggers, nextCursor } = await agent.triggers.list();
  const all = [...triggers];
  for (let cursor = nextCursor; cursor;) {
    const page = await agent.triggers.list({ cursor });
    all.push(...page.triggers);
    cursor = page.nextCursor;
  }
  return { enabled, triggers: all };
}
