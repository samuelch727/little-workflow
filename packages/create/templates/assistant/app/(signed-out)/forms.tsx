"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { assistant } from "@/lib/brand";
import { gather } from "@/lib/gather";
import { send, useWork } from "@/lib/send";
import { BackToSignIn, Heading } from "./parts";

type Fields = Record<string, string>;

/** Loads the app anew, so nothing of the person before stays in the browser's memory. */
async function openApp(at = "/") {
  const picture = document.querySelector<HTMLCanvasElement>(".ripples");
  if (picture) await gather(picture);
  window.location.assign(at);
}

/** `to` is what opens after that. Without it, that is the assistant. */
export function SignInForm({ to }: { to?: string }) {
  return <Form title="Sign in" button="Sign in" onSend={async fields => {
    await send("POST", "/api/auth/sign-in/email", fields);
    await openApp(to);
  }}>
    {error => <>
      <EmailField />
      <PasswordField label="Password" error={error}>
        <Link href="/forgot-password" className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">Forgot it?</Link>
      </PasswordField>
    </>}
  </Form>;
}

export function SignUpForm({ company, first, passwordLength }: { company: string; first: boolean; passwordLength: number }) {
  return <Form
    title={first ? `Set up ${company}` : `Join ${company}`}
    lead={first && "The first account is the admin. You invite everyone else."}
    button="Create account"
    onSend={async fields => {
      await send("POST", "/api/sign-up", fields);
      await openApp();
    }}
  >
    {error => <><NameField /><EmailField /><NewPasswordField label="Password" length={passwordLength} error={error} /></>}
  </Form>;
}

export function JoinForm({ company, invitation, email, invitedBy, passwordLength }: { company: string; invitation: string; email: string; invitedBy: string; passwordLength: number }) {
  return <Form title={`Join ${company}`} lead={`${invitedBy} invited you to work with ${assistant}.`} button="Join" onSend={async fields => {
    await send("POST", "/api/join", { ...fields, invitation });
    await openApp();
  }}>
    {error => <><EmailField fixed={email} /><NameField /><NewPasswordField label="Password" length={passwordLength} error={error} /></>}
  </Form>;
}

export function ForgotPasswordForm({ mailIsOn }: { mailIsOn: boolean }) {
  const [sent, setSent] = useState(false);
  if (sent) return <div className="grid gap-6">
    <Heading title="Check your email">If there is an account for that address, the link is on its way.</Heading>
    {!mailIsOn && <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">Developer: email is off, so the link is in the terminal. Turn it on with <code className="font-mono text-foreground">MAIL_URL</code>.</p>}
    <BackToSignIn />
  </div>;
  return <Form title="Reset your password" button="Send me a link" back onSend={async fields => {
    await send("POST", "/api/auth/request-password-reset", fields);
    setSent(true);
  }}>
    {error => <EmailField error={error} />}
  </Form>;
}

export function ResetPasswordForm({ token, email, passwordLength }: { token: string; email: string; passwordLength: number }) {
  return <Form title="Choose a new password" button="Save and sign in" back onSend={async ({ password }) => {
    await send("POST", "/api/auth/reset-password", { token, newPassword: password });
    await send("POST", "/api/auth/sign-in/email", { email, password });
    await openApp();
  }}>
    {error => <NewPasswordField label="New password" length={passwordLength} error={error} />}
  </Form>;
}

/** The fields get the last error, and the last field shows it. */
function Form({ title, lead, button, back, children, onSend }: {
  title: string; lead?: ReactNode; button: string; back?: boolean;
  children: (error?: string) => ReactNode; onSend: (fields: Fields) => Promise<void>;
}) {
  const { busy, error, run } = useWork();
  return <form className="grid gap-6" onSubmit={event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget)) as Fields;
    void run(() => onSend(fields));
  }}>
    <Heading title={title}>{lead}</Heading>
    <FieldGroup>{children(error)}</FieldGroup>
    <Button type="submit" size="lg" className="h-10 w-full" disabled={busy}>{button}</Button>
    {back && <BackToSignIn />}
  </form>;
}

function NameField() {
  return <Field>
    <FieldLabel htmlFor="name">Name</FieldLabel>
    <Input id="name" name="name" className="h-10" autoComplete="name" required maxLength={200} />
  </Field>;
}

function EmailField({ fixed, error }: { fixed?: string; error?: string }) {
  return <Field data-disabled={!!fixed || undefined}>
    <FieldLabel htmlFor="email">Email</FieldLabel>
    <Input id="email" name="email" className="h-10" type="email" autoComplete="email" required disabled={!!fixed} defaultValue={fixed} />
    <FieldError>{error}</FieldError>
  </Field>;
}

function PasswordField({ label, error, children }: { label: string; error?: string; children?: ReactNode }) {
  return <Field data-invalid={!!error || undefined} className="relative">
    <FieldLabel htmlFor="password">{label}</FieldLabel>
    <Input id="password" name="password" className="h-10" type="password" autoComplete="current-password" required aria-invalid={!!error || undefined} />
    <FieldError>{error}</FieldError>
    {/* After the input, so Tab goes from the email to the password. */}
    <span className="absolute top-0 right-0 flex h-5 w-auto! items-center">{children}</span>
  </Field>;
}

function NewPasswordField({ label, length, error }: { label: string; length: number; error?: string }) {
  return <Field>
    <FieldLabel htmlFor="password">{label}</FieldLabel>
    <Input id="password" name="password" className="h-10" type="password" autoComplete="new-password" required minLength={length} />
    <FieldDescription>At least {length} characters.</FieldDescription>
    <FieldError>{error}</FieldError>
  </Field>;
}
