"use client";

import { AlignCenterIcon, AlignJustifyIcon, AlignLeftIcon, AlignRightIcon, BoldIcon, CaseSensitiveIcon, IndentDecreaseIcon, IndentIncreaseIcon, ItalicIcon, ListIcon, ListOrderedIcon, Redo2Icon, UnderlineIcon, Undo2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { DropdownMenuCheckboxItem, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { IconRow, keys, Tool, ToolGap, ToolMenu } from "./toolbar";

/** The tools for text that the Word and the slides editor share. Both say in this way what a tool can do right now. */
export type Slot = { execute: () => unknown; isActive: boolean; isEnabled: boolean };
/** A line of a menu that runs one of them. */
export function SlotItem({ slot, children }: { slot: Slot; children: ReactNode }) {
  return slot.isActive ? <DropdownMenuCheckboxItem closeOnClick checked disabled={!slot.isEnabled} onClick={() => slot.execute()}>{children}</DropdownMenuCheckboxItem> : <DropdownMenuItem disabled={!slot.isEnabled} onClick={() => slot.execute()}>{children}</DropdownMenuItem>;
}

export function Steps({ undo, redo }: { undo: Slot; redo: Slot }) {
  return <>
    <Tool label="Undo" keys={keys("Mod+Z")} disabled={!undo.isEnabled} onClick={() => undo.execute()}><Undo2Icon /></Tool>
    <Tool label="Redo" keys={keys("Mod+Shift+Z")} disabled={!redo.isEnabled} onClick={() => redo.execute()}><Redo2Icon /></Tool>
    <ToolGap />
  </>;
}

export function Marks({ bold, italic, underline }: Record<"bold" | "italic" | "underline", Slot>) {
  return <>
    <Tool label="Bold" keys={keys("Mod+B")} on={bold.isActive} disabled={!bold.isEnabled} onClick={() => bold.execute()}><BoldIcon /></Tool>
    <Tool label="Italic" keys={keys("Mod+I")} on={italic.isActive} disabled={!italic.isEnabled} onClick={() => italic.execute()}><ItalicIcon /></Tool>
    <Tool label="Underline" keys={keys("Mod+U")} on={underline.isActive} disabled={!underline.isEnabled} onClick={() => underline.execute()}><UnderlineIcon /></Tool>
  </>;
}

/** What people need less often. */
export function MoreText({ strike, superscript, subscript, copy, clear, children }: Record<"strike" | "superscript" | "subscript" | "copy" | "clear", Slot> & { children?: ReactNode }) {
  return <ToolMenu label="More for text" on={strike.isActive || superscript.isActive || subscript.isActive || copy.isActive} disabled={!strike.isEnabled && !clear.isEnabled} shown={<CaseSensitiveIcon className="size-5!" />}>
    <SlotItem slot={strike}><span className="line-through">Strikethrough</span></SlotItem>
    <SlotItem slot={superscript}><span>Superscript<sup className="text-[0.65em]"> 2</sup></span></SlotItem>
    <SlotItem slot={subscript}><span>Subscript<sub className="text-[0.65em]"> 2</sub></span></SlotItem>
    {children && <DropdownMenuSeparator />}{children}
    <DropdownMenuSeparator />
    <SlotItem slot={copy}>Copy the look to other text</SlotItem>
    <SlotItem slot={clear}>Clear the look</SlotItem>
  </ToolMenu>;
}

export type Side = "left" | "center" | "right" | "justify";
const sides = [["left", "Left", AlignLeftIcon], ["center", "Center", AlignCenterIcon], ["right", "Right", AlignRightIcon], ["justify", "Justify", AlignJustifyIcon]] as const;
type AlignProps = { side: Side; onSide: (side: Side) => void; disabled?: boolean; justify?: boolean; spacing?: { value?: number | null; onPick: (lines: number) => void }; children?: ReactNode };
/** How the lines stand. */
export function AlignMenu({ side, onSide, disabled, justify = true, spacing, children }: AlignProps) {
  const Now = sides.find(([each]) => each === side)![2];
  return <ToolMenu label="Align" disabled={disabled} shown={<Now />}>
    <IconRow label="Align" choices={sides.slice(0, justify ? 4 : 3).map(([each, label, Icon]) => ({ label, icon: <Icon />, on: each === side, run: () => onSide(each) }))} />
    {spacing && <><DropdownMenuSeparator /><DropdownMenuGroup><DropdownMenuLabel>Between lines</DropdownMenuLabel>
      {[1, 1.15, 1.5, 2, 3].map(lines => <DropdownMenuCheckboxItem closeOnClick key={lines} checked={Math.abs((spacing.value ?? 0) - lines) < 0.01} onClick={() => spacing.onPick(lines)}>{lines}</DropdownMenuCheckboxItem>)}</DropdownMenuGroup></>}
    {children && <DropdownMenuSeparator />}{children}
  </ToolMenu>;
}

export function Lists({ bullets, numbers, less, more }: Record<"bullets" | "numbers" | "less" | "more", Slot>) {
  return <>
    <Tool label="List" on={bullets.isActive} disabled={!bullets.isEnabled} onClick={() => bullets.execute()}><ListIcon /></Tool>
    <Tool label="Numbered list" on={numbers.isActive} disabled={!numbers.isEnabled} onClick={() => numbers.execute()}><ListOrderedIcon /></Tool>
    {(bullets.isActive || numbers.isActive) && <><Tool label="Less indent" disabled={!less.isEnabled} onClick={() => less.execute()}><IndentDecreaseIcon /></Tool><Tool label="More indent" disabled={!more.isEnabled} onClick={() => more.execute()}><IndentIncreaseIcon /></Tool></>}
  </>;
}
