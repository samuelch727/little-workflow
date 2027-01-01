"use client";

import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import { renderSVG } from "uqr";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldLegend, FieldSet } from "@/components/ui/field";
import { assistant as name } from "@/lib/brand";
import { drawings, iconColors, partsOf, type PageIcon } from "@/lib/page-icons";
import type { Page } from "@/lib/pages";
import { appPath } from "@/lib/places";
import { send, useWork } from "@/lib/send";
import { cn } from "@/lib/utils";

/** A page's icon, as it looks on a Home Screen. */
export function PageMark({ icon, className }: { icon: PageIcon; className?: string }) {
  const { background, path } = partsOf(icon)!;
  return <span aria-hidden className={cn("grid size-14 shrink-0 place-items-center rounded-[22%] text-white", className)} style={{ background }}>
    <svg viewBox="0 0 24 24" className="size-1/2" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
  </span>;
}

/** Brings a page to the device where the person wants it. The page itself then says how to install it there. */
export function Install({ page, alone, open, onOpenChange, onChanged }: { page: Page; /** Nobody but its owner can open it. */ alone: boolean; open: boolean; onOpenChange: (open: boolean) => void; onChanged: () => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-h-[calc(100%-2rem)] overflow-y-auto">{open && <Installing page={page} alone={alone} onChanged={onChanged} />}</DialogContent></Dialog>;
}

function Installing({ page, alone, onChanged }: { page: Page; alone: boolean; onChanged: () => void }) {
  const [icon, setIcon] = useState(page.icon);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useWork();
  const address = window.location.origin + appPath(page.id);
  const onlyHere = /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(window.location.hostname);
  const { drawing, color } = partsOf(icon)!;
  const pick = (icon: PageIcon) => {
    setIcon(icon);
    void run(async () => { await send("PATCH", `/api/pages/${page.id}`, { icon }); onChanged(); });
  };
  return <>
    <DialogHeader className="flex-row items-center gap-3 pr-8">
      <PageMark icon={icon} />
      <div className="grid min-w-0 gap-1"><DialogTitle className="truncate leading-snug">{page.title}</DialogTitle><DialogDescription>An app of its own on an iPad, a phone or a computer.</DialogDescription></div>
    </DialogHeader>
    {page.owner.me && <FieldSet className="gap-3">
      <FieldLegend variant="label" className="sr-only">Its icon</FieldLegend>
      <div className="grid grid-cols-6 gap-1">
        {Object.entries(drawings).map(([each, path]) => <button key={each} type="button" aria-label={each} aria-pressed={each === drawing} disabled={busy} onClick={() => pick(`${each}-${color}` as PageIcon)}
          className="grid h-10 place-items-center rounded-lg text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-pressed:bg-muted aria-pressed:text-foreground">
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
        </button>)}
      </div>
      <div className="flex gap-1">
        {iconColors.map((background, each) => <button key={background} type="button" aria-label={`Color ${each + 1}`} aria-pressed={each === color} disabled={busy} onClick={() => pick(`${drawing}-${each}`)}
          className="grid size-10 place-items-center rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"><span className="grid size-6 place-items-center rounded-full text-white" style={{ background }}>{each === color && <CheckIcon className="size-3.5" />}</span></button>)}
      </div>
      <FieldError>{error}</FieldError>
    </FieldSet>}
    {onlyHere ? <Field><p className="text-muted-foreground">Only this computer can open {name} now. For an iPad or a phone, give {name} an https address: the README says how, under "On an iPad or a phone".</p></Field>
      : <div className="flex items-center gap-4 max-md:hidden">
        {/* Always dark on white, or a camera can't read it. */}
        <div className="size-32 shrink-0 rounded-lg bg-white p-1" role="img" aria-label="A code with the address of this page" dangerouslySetInnerHTML={{ __html: renderSVG(address, { border: 1 }) }} />
        <p className="text-muted-foreground">Point the camera of the iPad or phone at this, and sign in there.{alone && " Others can do that once you share the page with them."}</p>
      </div>}
    <DialogFooter>
      <Button variant="outline" onClick={() => void navigator.clipboard.writeText(address).then(() => setCopied(true))}>{copied ? <CheckIcon /> : <CopyIcon />}{copied ? "Copied" : "Copy the address"}</Button>
      <Button nativeButton={false} render={<a href={appPath(page.id)} target="_blank" rel="noreferrer" />}><ExternalLinkIcon />Install on this device</Button>
    </DialogFooter>
  </>;
}
