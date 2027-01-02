import type { Viewport } from "next";
import { memberPage } from "@/lib/session";
import { ViewAlone } from "./view-alone";

export const viewport: Viewport = { viewportFit: "cover", maximumScale: 1 };

/** The place for one live view of a conversation in an app outside the browser. The app has the conversation, and hands the view over. */
export default async function ViewAppPage() {
  await memberPage();
  return <ViewAlone />;
}
