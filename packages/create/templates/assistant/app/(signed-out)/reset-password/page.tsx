import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { passwordLength } from "@/lib/auth";
import { ResetPasswordForm } from "../forms";

// The address has a secret in it, so it is not passed on to other websites.
export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer" };

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string | string[]; email?: string | string[] }> }) {
  const { token, email } = await searchParams;
  if (typeof token !== "string" || typeof email !== "string") redirect("/forgot-password");
  return <ResetPasswordForm token={token} email={email} passwordLength={passwordLength} />;
}
