"use client";

import type { AgentWorkflow } from "@little-stack/littledb/agents/client";
import { BotIcon, Building2Icon, LockIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { useAssistant } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { sharings, type Sharing } from "@/lib/roles";
import { send, useWork } from "@/lib/send";
import { otherAgents, sharingIn, workflowTitle } from "@/lib/workflows";

const choices = (team: string) => ({
  me: { label: "Only me", who: "Nobody else can run it.", icon: LockIcon },
  team: { label: team, who: "Everyone in your team.", icon: UsersIcon },
  all: { label: "Everyone", who: "The whole company.", icon: Building2Icon },
});

/** Who can run it, in words. */
export const whoCanRun = (workflow: Pick<AgentWorkflow, "shared" | "builtIn">, team: string) => choices(team)[sharingIn(workflow)];

export const share = ({ name }: Pick<AgentWorkflow, "name">, sharing: Sharing, agents: readonly string[]) =>
  send("PATCH", `/api/workflows/${encodeURIComponent(name)}`, { sharing, agents });

/** Says who can run the workflow, and lets the person who has it change that. */
export function Share({ workflow, onChanged }: { workflow: AgentWorkflow; onChanged: () => Promise<void> }) {
  const { me } = useAssistant();
  const { busy, error, run } = useWork();
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState<Sharing>("me");
  const [agents, setAgents] = useState<readonly string[]>([]);
  const { icon: Icon, label } = whoCanRun(workflow, me.team);
  return <>
    <Button variant="outline" aria-label={`Who can run it. Now: ${label}`} onClick={() => {
      setTo(sharingIn(workflow));
      setAgents(workflow.shared?.agents.filter(name => otherAgents.some(agent => agent.name === name)) ?? []);
      setOpen(true);
    }}><Icon /><span className="max-md:hidden">{label}</span></Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader><DialogTitle>Who can run "{workflowTitle(workflow.id)}"?</DialogTitle><DialogDescription>A run sees only what the person who starts it may see.</DialogDescription></DialogHeader>
      <RadioGroup aria-label="People" value={to} onValueChange={value => setTo(value as Sharing)}>
        {sharings.map(sharing => {
          const { label, who, icon: Icon } = choices(me.team)[sharing];
          return <FieldLabel key={sharing} htmlFor={`run-${sharing}`}><Field orientation="horizontal">
            <Icon className="size-4 self-center text-muted-foreground" />
            <FieldContent><FieldTitle>{label}</FieldTitle><FieldDescription>{who}</FieldDescription></FieldContent>
            <RadioGroupItem value={sharing} id={`run-${sharing}`} />
          </Field></FieldLabel>;
        })}
      </RadioGroup>
      {otherAgents.length > 0 && <div className="grid gap-1">
        <h3 className="text-sm font-medium">Other agents</h3>
        <ul className="divide-y">{otherAgents.map(({ name, label, does }) => <li key={name} className="flex items-center gap-3 py-2.5 text-sm">
          <BotIcon className="size-4 text-muted-foreground" /><span className="grid flex-1"><span>{label}</span><span className="text-muted-foreground">{does}</span></span>
          <Switch aria-label={label} checked={agents.includes(name)} onCheckedChange={on => setAgents(on ? [...agents, name] : agents.filter(each => each !== name))} />
        </li>)}</ul>
      </div>}
      <FieldError>{error}</FieldError>
      <DialogFooter><Button disabled={busy} onClick={() => void run(async () => {
        await share(workflow, to, agents);
        await onChanged();
        setOpen(false);
      })}>Save</Button></DialogFooter>
    </DialogContent></Dialog>
  </>;
}
