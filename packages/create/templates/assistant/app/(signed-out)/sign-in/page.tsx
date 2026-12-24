import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { hasAccounts } from "@/lib/people";
import { signedInPerson } from "@/lib/session";
import { SignInForm } from "../forms";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage() {
  if (await signedInPerson()) redirect("/");
  if (!hasAccounts()) redirect("/sign-up");
  return <SignInForm />;
}
