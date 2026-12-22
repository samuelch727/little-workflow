"use client";

import { SquarePenIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

export function StaffPicker({ current, staff }: { current: string; staff: { alias: string; name: string }[] }) {
  return <form action="/api/demo-session" method="post" className="ml-auto flex items-center gap-2 text-sm">
    <label htmlFor="person" className="text-muted-foreground max-sm:sr-only">Signed in as</label>
    <NativeSelect id="person" name="person" defaultValue={current} onChange={event => event.currentTarget.form?.requestSubmit()}>
      {staff.map(({ alias, name }) => <NativeSelectOption key={alias} value={alias}>{name}</NativeSelectOption>)}
    </NativeSelect>
    <Button type="submit" variant="outline" size="icon" aria-label="New chat"><SquarePenIcon /></Button>
  </form>;
}
