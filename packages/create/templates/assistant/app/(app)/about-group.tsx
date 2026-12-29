"use client";

import { useState } from "react";
import { AssistantMark } from "@/components/assistant-mark";
import { GroupForm } from "@/components/group-form";
import { ShareMenu } from "@/components/share-menu";
import { SidePanel } from "@/components/side-panel";
import type { Group } from "@/lib/groups";
import { send } from "@/lib/send";
import { People, Section } from "./about";

/** Who is in a group chat, and what its assistants see. */
export function AboutGroup({ group }: { group: Group }) {
  const { id, name, people, assistants, may } = group;
  const [changing, setChanging] = useState(false);
  return <>
    <SidePanel narrow title={`About ${name}`} actions={<ShareMenu name={name} onChange={() => setChanging(true)}
      leave={people.length > 1 ? "The others keep it, and what you wrote stays there. Somebody in it can add you again." : undefined}
      remove={may.delete ? "Everything that was written in it is deleted. This can't be undone." : undefined}
      onEnd={async leave => { await send("DELETE", `/api/groups/${id}`, { leave }); }} />}>
      <div className="grid grid-cols-1 gap-7 p-4 text-sm">
        {assistants.length > 0 && <Section title="Assistants"><ul className="grid grid-cols-1 gap-2">
          {assistants.map(({ id, name, stone }) => <li key={id} className="flex items-center gap-2.5">
            <AssistantMark stone={stone} className="size-6" /><span className="truncate">{name}</span><span className="ml-auto shrink-0 text-xs text-muted-foreground">Answers when tagged</span>
          </li>)}
        </ul></Section>}
        <Section title={`${people.length} ${people.length === 1 ? "person" : "people"}`}><People people={people} /></Section>
        {assistants.length > 0 && <Section title="What an assistant sees here"><p>This chat and its own memory. Never anyone's private conversations or personal memory.</p></Section>}
      </div>
    </SidePanel>
    <GroupForm group={group} open={changing} onOpenChange={setChanging} />
  </>;
}
