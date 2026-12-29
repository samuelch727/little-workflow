"use client";

import { MoreHorizontalIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FieldError } from "@/components/ui/field";
import { assistantPage } from "@/lib/places";
import { useWork } from "@/lib/send";

type Props = {
  name: string;
  /** Missing when this person can't change it. */
  onChange?: () => void;
  /** What happens when this person leaves it. Missing when they can't. */
  leave?: string;
  /** What happens when it is deleted. Missing when this person can't. */
  remove?: string;
  onEnd: (leave: boolean) => Promise<void>;
};

/** Changing something that people share, leaving it, and deleting it for everyone. */
export function ShareMenu({ name, onChange, leave, remove, onEnd }: Props) {
  const router = useRouter();
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  // Stays when the dialog closes, so its words are there until it has faded out.
  const [leaving, setLeaving] = useState(false);
  if (!onChange && !leave && !remove) return null;
  const ask = (leaving: boolean) => { setLeaving(leaving); setOpen(true); };
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Change it and more" className="max-md:size-10" />}><MoreHorizontalIcon /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {onChange && <DropdownMenuItem onClick={onChange}>Change</DropdownMenuItem>}
        {leave && <DropdownMenuItem onClick={() => ask(true)}>Leave</DropdownMenuItem>}
        {remove && <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onClick={() => ask(false)}>Delete for everyone</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{leaving ? `Leave ${name}?` : `Delete ${name} for everyone?`}</AlertDialogTitle>
          <AlertDialogDescription>{leaving ? leave : remove}</AlertDialogDescription>
        </AlertDialogHeader>
        <FieldError>{error}</FieldError>
        <AlertDialogFooter>
          <AlertDialogCancel>{leaving ? "Stay" : "Keep it"}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(async () => { await onEnd(leaving); router.push(assistantPage()); })}>{leaving ? "Leave" : "Delete"}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
