import { chatsOf } from "@/lib/people";
import { memberPage } from "@/lib/session";
import { Conversation } from "./conversation";

/** The main conversation. It never ends, and it is the same one on every device. */
export default async function AssistantPage() {
  const { main } = chatsOf(await memberPage());
  return <Conversation key={main.at(-1)} id={main.at(-1)!} />;
}
