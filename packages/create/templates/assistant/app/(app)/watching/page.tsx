import { memberPage } from "@/lib/session";
import { Watching } from "./watching";

/** What the assistant watches for this person. The browser asks the assistant itself, as this person. */
export default async function WatchingPage() {
  await memberPage();
  return <Watching />;
}
