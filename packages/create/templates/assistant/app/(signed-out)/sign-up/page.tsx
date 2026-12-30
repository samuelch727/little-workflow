import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { openSignUp, passwordLength } from "@/lib/auth";
import { hasAccounts } from "@/lib/people";
import { signedInPerson } from "@/lib/session";
import { SignUpForm } from "../forms";
import { GuideNote } from "../parts";

export const metadata: Metadata = { title: "Create account" };

export default async function SignUpPage({ searchParams }: { searchParams: Promise<{ guide?: string }> }) {
  if (await signedInPerson()) redirect("/");
  const first = !hasAccounts();
  if (!first && !openSignUp) redirect("/sign-in");
  return <>
    {first && (await searchParams).guide && <GuideNote />}
    <SignUpForm first={first} passwordLength={passwordLength} />
  </>;
}
