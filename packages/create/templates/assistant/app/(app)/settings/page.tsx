import type { Metadata } from "next";
import { passwordLength } from "@/lib/auth";
import { memberPage } from "@/lib/session";
import { Settings } from "./settings";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { name, email } = await memberPage();
  return <Settings name={name} email={email} passwordLength={passwordLength} />;
}
