import type { Metadata } from "next";
import { passwordLength } from "@/lib/auth";
import { company } from "@/lib/brand";
import { findInvitation } from "@/lib/people";
import { JoinForm } from "../../forms";
import { BackToSignIn, Heading } from "../../parts";

// The address is the secret, so it is not passed on to other websites.
export const metadata: Metadata = { title: "Join", referrer: "no-referrer" };

export default async function JoinPage({ params }: { params: Promise<{ invitation: string }> }) {
  const { invitation: id } = await params;
  const invitation = findInvitation(id);
  if (!invitation) return <div className="grid gap-6">
    <Heading title="This invitation has ended">It was used, or it is too old. Ask for a new one.</Heading>
    <BackToSignIn />
  </div>;
  return <JoinForm company={company} invitation={id} email={invitation.email} invitedBy={invitation.invitedBy} passwordLength={passwordLength} />;
}
