import { memberPage } from "@/lib/session";
import { GroupChat } from "../../group";

/** A chat with several people in it. */
export default async function GroupPage({ params }: { params: Promise<{ id: string }> }) {
  await memberPage();
  const { id } = await params;
  return <GroupChat key={id} id={id} />;
}
