import { notFound, redirect } from "next/navigation";
import { chatId } from "@/lib/chats";
import { chatsOf } from "@/lib/people";
import { memberPage } from "@/lib/session";
import { Conversation } from "../../conversation";

/** A topic, or an earlier main conversation. */
export default async function TopicPage({ params }: { params: Promise<{ chat: string }> }) {
  const { main } = chatsOf(await memberPage());
  const { chat } = await params;
  if (!chatId.safeParse(chat).success) notFound();
  if (chat === main.at(-1)) redirect("/");
  return <Conversation key={chat} id={chat} />;
}
