import type { Metadata } from "next";
import { lastSignIn } from "@/lib/built-apps/apps";
import { memberPage } from "@/lib/session";
import { Connected } from "./connected";

export const metadata: Metadata = { title: "Sign-in" };

type Props = { searchParams: Promise<{ app?: string | string[]; failed?: string | string[] }> };

/** Where the sign-in page of an app leads back to. The address only says which app it was. What went wrong comes from the app's log. */
export default async function Page({ searchParams }: Props) {
  const person = await memberPage();
  const { app, failed } = await searchParams;
  const last = typeof app === "string" ? lastSignIn(person, app) : undefined;
  return <Connected title={last?.title} problem={failed ? last?.problem ?? "This sign-in is too old, or somebody else began it." : undefined} />;
}
