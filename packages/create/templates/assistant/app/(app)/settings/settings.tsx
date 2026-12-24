"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { send, signOut, useWork } from "@/lib/send";

export function Settings({ name, email, passwordLength }: { name: string; email: string; passwordLength: number }) {
  const router = useRouter();
  const leaving = useWork();
  return <>
    <PageHeader title="Settings" />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-xl gap-8 px-4 py-8">
        <SaveForm button="Save name" onSave={async form => {
          await send("POST", "/api/auth/update-user", { name: String(new FormData(form).get("name")).trim() });
          router.refresh();
        }}>
          <Field><FieldLabel htmlFor="name">Name</FieldLabel><Input id="name" name="name" autoComplete="name" required maxLength={200} pattern=".*\S.*" defaultValue={name} /></Field>
          <Field data-disabled><FieldLabel htmlFor="email">Email</FieldLabel><Input id="email" disabled defaultValue={email} /></Field>
        </SaveForm>
        <Separator />
        <SaveForm button="Change password" onSave={async form => {
          await send("POST", "/api/auth/change-password", { ...Object.fromEntries(new FormData(form)), revokeOtherSessions: true });
          form.reset();
        }}>
          <Field><FieldLabel htmlFor="current">Current password</FieldLabel><Input id="current" name="currentPassword" type="password" autoComplete="current-password" required /></Field>
          <Field>
            <FieldLabel htmlFor="next">New password</FieldLabel>
            <Input id="next" name="newPassword" type="password" autoComplete="new-password" required minLength={passwordLength} />
            <FieldDescription>At least {passwordLength} characters.</FieldDescription>
          </Field>
        </SaveForm>
        <Separator />
        <FieldSet>
          <FieldLegend variant="label">Sign out</FieldLegend>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={leaving.busy} onClick={() => void leaving.run(signOut)}>On this device</Button>
            <Button variant="outline" disabled={leaving.busy} onClick={() => void leaving.run(async () => {
              await send("POST", "/api/auth/revoke-sessions");
              await signOut();
            })}>Everywhere</Button>
          </div>
          <FieldError>{leaving.error}</FieldError>
        </FieldSet>
      </div>
    </div>
  </>;
}

function SaveForm({ button, children, onSave }: { button: string; children: ReactNode; onSave: (form: HTMLFormElement) => Promise<void> }) {
  const { busy, error, run } = useWork();
  const [saved, setSaved] = useState(false);
  return <form className="grid gap-5" onChange={() => setSaved(false)} onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    void run(async () => {
      await onSave(form);
      setSaved(true);
    });
  }}>
    <FieldGroup>{children}</FieldGroup>
    <FieldError>{error}</FieldError>
    <div className="flex items-center gap-3"><Button type="submit" disabled={busy}>{button}</Button><span role="status" className="text-sm text-muted-foreground">{saved && "Saved"}</span></div>
  </form>;
}
