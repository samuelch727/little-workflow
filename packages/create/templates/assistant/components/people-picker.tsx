"use client";

import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { useAssistant } from "@/components/assistant";
import { PersonAvatar } from "@/components/person";
import {
  Combobox, ComboboxChip, ComboboxChips, ComboboxChipsInput, ComboboxContent, ComboboxEmpty, ComboboxItem, ComboboxList, useComboboxAnchor,
} from "@/components/ui/combobox";
import type { Colleague } from "@/lib/assistants";
import { cn } from "@/lib/utils";

/** What a person can pick: a colleague, everyone who is in a team now, or their own team with whoever joins it later. */
type Choice = { id: string; name: string } & ({ kind: "person"; team: string } | { kind: "team"; people: string[] } | { kind: "whole" });
export type Picked = { people: string[]; whole: boolean };

/** The list holds this many. The person finds the others by name. */
const most = 100;

type Props = Picked & {
  /** Everyone there is to pick from. */
  from: Colleague[];
  /** Is always in it. */
  first?: { id: string; name: string };
  /** The team that can be picked as a whole. */
  team?: string;
  label: string;
  onPick: (picked: Picked) => void;
};

/** Finds people by name or team, however many work here. */
export function PeoplePicker({ from, people, whole, first, team, label, onPick }: Props) {
  const { me } = useAssistant();
  const box = useComboboxAnchor();
  const [words, setWords] = useState("");
  const colleagues = from.filter(({ id }) => id !== first?.id).map(({ id, name, team }): Choice & { kind: "person" } => ({ kind: "person", id, name, team }))
    .sort((a, b) => Number(b.team === me.team) - Number(a.team === me.team) || a.name.localeCompare(b.name));
  const ownTeam: Choice[] = team ? [{ kind: "whole", id: "whole team", name: `Everyone in ${team}` }] : [];
  const teams = [...Map.groupBy(colleagues, ({ team }) => team)].flatMap(([name, those]): Choice[] =>
    name !== team && those.length > 1 ? [{ kind: "team", id: `team ${name}`, name, people: those.map(({ id }) => id) }] : []);

  const looked = words.trim().toLowerCase();
  const has = (...names: string[]) => names.join(" ").toLowerCase().includes(looked);
  // A name that begins with what the person typed comes before one that only has it somewhere.
  const begins = (name: string) => ` ${name.toLowerCase()}`.includes(` ${looked}`);
  const found = [...ownTeam.filter(({ name }) => has(name)), ...looked ? teams.filter(({ name }) => has(name)) : [],
    ...colleagues.filter(({ name, team }) => has(name, team)).sort((a, b) => Number(begins(b.name)) - Number(begins(a.name)))];
  const picked = whole ? ownTeam : colleagues.filter(({ id }) => people.includes(id));
  /** So many that they scroll. The field stays in sight below them. */
  const many = picked.length > 6;

  function pick(choices: Choice[]) {
    setWords("");
    if (!whole && choices.some(({ kind }) => kind === "whole")) return onPick({ people, whole: true });
    const ids = choices.flatMap(choice => choice.kind === "person" ? choice.id : choice.kind === "team" ? choice.people : []);
    onPick({ whole: false, people: [...new Set(whole ? [...people, ...ids] : ids)] });
  }

  return <Combobox multiple autoHighlight items={found} filter={null} value={picked} inputValue={words} onInputValueChange={setWords}
    // Escape would take everybody out. It closes the form instead, as it does elsewhere in it.
    onValueChange={(choices, { reason, allowPropagation }) => reason === "escape-key" ? allowPropagation() : pick(choices)}
    itemToStringLabel={({ name }) => name} isItemEqualToValue={(a, b) => a.id === b.id}>
    <ComboboxChips ref={box} className={cn("max-h-32 min-h-10 gap-1.5 overflow-y-auto px-1.5! py-1.5", many && "dark:bg-popover")}>
      {first && <span className={chip}><PersonAvatar name={first.name} className={face} />{first.id === me.id ? "You" : first.name}</span>}
      {picked.map(({ id, name, kind }) => <ComboboxChip key={id} className={chip}>{kind === "person" ? <PersonAvatar name={name} className={face} /> : <UsersIcon className="mx-0.5 size-3.5" />}{name}</ComboboxChip>)}
      <ComboboxChipsInput aria-label={label} placeholder="Add people or a team" className={cn("h-7 min-w-36 bg-transparent px-1 text-base placeholder:text-muted-foreground md:text-sm", many && "sticky -bottom-1.5 z-1 h-8 basis-full bg-popover")} />
    </ComboboxChips>
    <ComboboxContent anchor={box}>
      <ComboboxEmpty>{from.length > 1 ? "Nobody with this name" : "Nobody else yet"}</ComboboxEmpty>
      <ComboboxList className="max-h-64">
        {found.slice(0, most).map(choice => <ComboboxItem key={choice.id} value={choice} className="min-h-9 max-md:min-h-11">
          {choice.kind === "person" ? <PersonAvatar name={choice.name} size="sm" /> : <span className="grid size-6 place-items-center"><UsersIcon className="size-4" /></span>}
          <span className="truncate">{choice.name}</span>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{choice.kind === "person" ? choice.team : choice.kind === "team" ? `${choice.people.length} people` : ""}</span>
        </ComboboxItem>)}
        {found.length > most && <p className="p-2 text-xs text-muted-foreground">{found.length - most} more. Type a name to find them.</p>}
      </ComboboxList>
    </ComboboxContent>
  </Combobox>;
}

const chip = "flex h-7 items-center gap-1.5 rounded-md bg-muted pr-2 pl-1 text-[13px] font-medium whitespace-nowrap";
const face = "size-5 *:text-[9px]";
