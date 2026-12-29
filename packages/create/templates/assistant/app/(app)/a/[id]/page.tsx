import { memberPage } from "@/lib/session";
import { Current } from "../../conversation";

/** An assistant this person shares with others, with the conversation they were in last. */
export default async function SharedAssistantPage({ params }: { params: Promise<{ id: string }> }) {
  await memberPage();
  const { id } = await params;
  return <Current key={id} who={id} />;
}
