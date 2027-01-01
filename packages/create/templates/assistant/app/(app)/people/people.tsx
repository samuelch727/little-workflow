"use client";

import { CheckIcon, CopyIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { PersonAvatar } from "@/components/person";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { assistant } from "@/lib/brand";
import type { Person } from "@/lib/people";
import type { Role } from "@/lib/roles";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

const roles: Record<Role, string> = { admin: "Admin", member: "Member" };
const roleOf = ({ role, builds }: Person) => role !== "admin" && builds ? `${roles[role]}, builds apps` : roles[role];
const states: Record<Person["state"], string | null> = { active: null, invited: "Invited", blocked: "Blocked", removing: "Not removed yet" };

type Open = { kind: "invite" } | { kind: "link"; email: string; link: string; sent: boolean } | { kind: "edit" | "remove"; person: Person };

export function People({ people, me }: { people: Person[]; me: string }) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  // Stays when a dialog closes, so its words are there until it has faded out.
  const [dialog, setDialog] = useState<Open>();
  const show = (next: Open) => { setDialog(next); setOpen(true); };
  const isOpen = (kind: Open["kind"]) => ({ open: open && dialog?.kind === kind, onOpenChange: setOpen });

  const invite = async ({ email, role, team }: { [field: string]: string } | Person) => {
    const made = await send<{ link: string; sent: boolean }>("POST", "/api/people", { email, role, team });
    show({ kind: "link", email: email!, ...made });
    router.refresh();
  };
  const change = async (person: Person, changes: { role?: string; team?: string; blocked?: boolean; builds?: boolean }) => {
    // Blocking can succeed while pausing the person's triggers does not, so the list is read again either way.
    await send("PATCH", `/api/people/${person.id}`, changes).finally(() => router.refresh());
    setOpen(false);
  };

  return <>
    <PageHeader title="People" actions={<Button onClick={() => show({ kind: "invite" })}><PlusIcon />Invite</Button>} />
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-4 py-2">
        <FieldError className="py-2">{error}</FieldError>
        <Table>
          <TableHeader className="max-sm:sr-only"><TableRow><TableHead>Name</TableHead><TableHead>Role</TableHead><TableHead>Team</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>
            {people.map(person => <TableRow key={person.id}>
              <TableCell className="py-3">
                <div className={cn("flex items-center gap-3", (person.state === "blocked" || person.state === "removing") && "opacity-50")}>
                  <PersonAvatar name={person.name} />
                  <div className="grid min-w-0 gap-0.5">
                    <span className="flex items-center gap-2 font-medium">{person.name}{person.id === me && <span className="font-normal text-muted-foreground">you</span>}{states[person.state] && <Badge variant="outline">{states[person.state]}</Badge>}</span>
                    <span className="truncate text-muted-foreground max-sm:hidden">{person.email}</span>
                    <span className="text-muted-foreground sm:hidden">{person.team}, {roleOf(person).toLowerCase()}</span>
                  </div>
                </div>
              </TableCell>
              <TableCell className="max-sm:hidden">{roleOf(person)}</TableCell>
              <TableCell className="max-sm:hidden">{person.team}</TableCell>
              <TableCell className="w-10 text-right">
                {person.id !== me && <DropdownMenu>
                  <DropdownMenuTrigger render={<Button variant="ghost" size="icon" disabled={busy} aria-label={`Actions for ${person.name}`} />}><MoreHorizontalIcon /></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    {person.state === "invited" && <DropdownMenuItem onClick={() => void run(() => invite(person))}>Invite again</DropdownMenuItem>}
                    {person.state !== "removing" && <DropdownMenuItem onClick={() => show({ kind: "edit", person })}>Change role or team</DropdownMenuItem>}
                    {/* An admin always can. */}
                    {person.role !== "admin" && (person.state === "active" || person.state === "blocked") && <DropdownMenuCheckboxItem closeOnClick checked={person.builds} onCheckedChange={builds => void run(() => change(person, { builds }))}>Can build apps</DropdownMenuCheckboxItem>}
                    {person.state === "active" && <DropdownMenuItem onClick={() => void run(() => change(person, { blocked: true }))}>Block sign-in</DropdownMenuItem>}
                    {person.state === "blocked" && <DropdownMenuItem onClick={() => void run(() => change(person, { blocked: false }))}>Allow sign-in</DropdownMenuItem>}
                    {person.state !== "removing" && <DropdownMenuSeparator />}
                    <DropdownMenuItem variant="destructive" onClick={() => show({ kind: "remove", person })}>Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>}
              </TableCell>
            </TableRow>)}
          </TableBody>
        </Table>
      </div>
    </div>

    <Dialog {...isOpen("invite")}>
      <DialogContent>
        <DialogForm title="Invite a person" button="Make a link" onSave={invite}>
          <Field><FieldLabel htmlFor="email">Email</FieldLabel><Input id="email" name="email" type="email" required placeholder="name@example.com" /></Field>
          <RoleAndTeam role="member" />
        </DialogForm>
      </DialogContent>
    </Dialog>

    <Dialog {...isOpen("link")}>
      <DialogContent>
        {dialog?.kind === "link" && <>
          <DialogHeader>
            <DialogTitle>{dialog.sent ? "Invitation sent" : "Send this link"}</DialogTitle>
            <DialogDescription>{dialog.sent ? `${dialog.email} has an email with this link. It works once.` : `It works once, for ${dialog.email}.`}</DialogDescription>
          </DialogHeader>
          <CopyLink link={dialog.link} />
          <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>Done</Button></DialogFooter>
        </>}
      </DialogContent>
    </Dialog>

    <Dialog {...isOpen("edit")}>
      <DialogContent>
        {dialog?.kind === "edit" && <DialogForm title={dialog.person.name} button="Save" onSave={({ role, team }) => change(dialog.person, { role, team })}>
          <RoleAndTeam role={dialog.person.role} team={dialog.person.team} />
        </DialogForm>}
      </DialogContent>
    </Dialog>

    <AlertDialog {...isOpen("remove")}>
      <AlertDialogContent>
        {dialog?.kind === "remove" && <RemovePerson person={dialog.person} onChange={() => router.refresh()} onDone={() => setOpen(false)} />}
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

function DialogForm({ title, button, children, onSave }: { title: string; button: string; children: ReactNode; onSave: (fields: Record<string, string>) => Promise<void> }) {
  const { busy, error, run } = useWork();
  return <form className="contents" onSubmit={event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    void run(() => onSave(fields));
  }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
    <FieldGroup>{children}</FieldGroup>
    <FieldError>{error}</FieldError>
    <DialogFooter><Button type="submit" disabled={busy}>{button}</Button></DialogFooter>
  </form>;
}

function RoleAndTeam({ role, team }: { role: Role; team?: string }) {
  return <div className="grid grid-cols-2 gap-4">
    <Field><FieldLabel htmlFor="role">Role</FieldLabel>
      <Select name="role" defaultValue={role} items={roles}>
        <SelectTrigger id="role" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(roles).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
    <Field><FieldLabel htmlFor="team">Team</FieldLabel><Input id="team" name="team" required maxLength={200} defaultValue={team} placeholder="Sales" /></Field>
  </div>;
}

function CopyLink({ link }: { link: string }) {
  const [copied, setCopied] = useState(false);
  return <InputGroup>
    <InputGroupInput aria-label="Invitation link" readOnly value={link} className="text-ellipsis" onFocus={event => event.target.select()} />
    <InputGroupAddon align="inline-end">
      {/* A browser only lets a page copy on localhost or https. The link can always be selected. */}
      <InputGroupButton size="sm" variant="secondary" onClick={() => void navigator.clipboard?.writeText(link).then(() => setCopied(true), () => {})}>{copied ? <CheckIcon /> : <CopyIcon />}{copied ? "Copied" : "Copy"}</InputGroupButton>
    </InputGroupAddon>
  </InputGroup>;
}

/** LittleDB can answer that it has not deleted everything yet. The person then stays in the list, and an admin tries again. */
function RemovePerson({ person, onChange, onDone }: { person: Person; onChange: () => void; onDone: () => void }) {
  const { busy, error, run } = useWork();
  const [unfinished, setUnfinished] = useState(person.state === "removing");
  return <>
    <AlertDialogHeader>
      <AlertDialogTitle>{unfinished ? `${person.name} is not removed yet` : `Remove ${person.name}?`}</AlertDialogTitle>
      <AlertDialogDescription>
        {unfinished
          ? "They can't sign in any more, but LittleDB has not deleted everything about them. Try again in a minute."
          : person.state === "invited"
            ? "Their invitation link stops working."
            : `Their account, chats and what ${assistant} remembers about them are deleted. This can't be undone.`}
      </AlertDialogDescription>
      <FieldError>{error}</FieldError>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogCancel>{unfinished ? "Close" : "Keep"}</AlertDialogCancel>
      <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(async () => {
        const { removed } = await send<{ removed: boolean }>("DELETE", `/api/people/${person.id}`);
        onChange();
        if (removed) onDone();
        else setUnfinished(true);
      })}>{unfinished ? "Try again" : "Remove"}</AlertDialogAction>
    </AlertDialogFooter>
  </>;
}
