import { notFound } from "next/navigation";
import { chatId } from "@/lib/chats";
import { memberPage } from "@/lib/session";
import { Conversation } from "../../conversation";

/** One conversation, with whichever assistant it is. LittleDB opens it for nobody but this person. */
export default async function ConversationPage({ params }: { params: Promise<{ chat: string }> }) {
  await memberPage();
  const { chat } = await params;
  if (!chatId.safeParse(chat).success) notFound();
  return <Conversation key={chat} id={chat} />;
}
