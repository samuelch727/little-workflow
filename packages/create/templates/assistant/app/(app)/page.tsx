import { own } from "@/lib/places";
import { memberPage } from "@/lib/session";
import { Current } from "./conversation";

/** The person's own assistant, with the conversation they were in last, on any device. */
export default async function AssistantPage() {
  await memberPage();
  return <Current who={own} />;
}
