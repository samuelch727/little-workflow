import { BikeIcon, ChevronRightIcon } from "lucide-react";
import { cookies } from "next/headers";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { demoStaff } from "../agents/data-assistant/access";
import { db } from "../src/app-state";
import { demoCookie, demoPerson } from "../src/demo-session";
import { Chat } from "./chat";
import { StaffPicker } from "./staff-picker";

const roles: Record<string, { name: string; reads: string; ask: string[] }> = {
  hr: {
    name: "HR", reads: "Headcount, directory, leave and pay totals",
    ask: ["How many people work here?", "Show the staff directory.", "What is the total annual pay for the office team?"],
  },
  manager: {
    name: "Manager", reads: "Their own team and region",
    ask: ["Show monthly bikes sold in 2026.", "How much leave has my team taken?", "What was revenue in Q1 2026?"],
  },
  sales: {
    name: "Sales", reads: "Sales for every region",
    ask: ["Compare north and south revenue in Q1 2026.", "Show monthly bikes sold in 2026.", "How many city bikes sold in Q2 2026?"],
  },
  staff: { name: "Staff", reads: "Headcount only", ask: ["How many people work here?", "How many people are in the office team?"] },
};

export default async function Page() {
  const person = demoPerson((await cookies()).get(demoCookie)?.value);
  return <div className="flex h-dvh flex-col">
    <header className="flex h-14 shrink-0 items-center gap-2.5 border-b px-4">
      <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground"><BikeIcon className="size-4.5" /></span>
      <h1 className="font-medium">Pebble Bikes <span className="font-normal text-muted-foreground max-sm:hidden">Company data</span></h1>
      {person && <StaffPicker current={person.alias} staff={demoStaff.map(({ alias, name }) => ({ alias, name }))} />}
    </header>
    {person
      ? <Chat chatId={crypto.randomUUID()} name={person.name.split(" ")[0]} suggestions={roles[person.role].ask} offline={db.offline} />
      : <main className="m-auto grid w-full max-w-md gap-4 p-4">
          <div className="grid gap-1 text-center">
            <h2 className="text-xl font-medium tracking-tight">Who are you today?</h2>
            <p className="text-sm text-muted-foreground">Each role reads different data. Everyone here is made up.</p>
          </div>
          <form action="/api/demo-session" method="post" className="grid gap-2">
            {demoStaff.map(staff => <Item key={staff.alias} variant="outline" className="cursor-pointer hover:bg-muted" render={<button name="person" value={staff.alias} />}>
              <ItemMedia><Avatar><AvatarFallback>{staff.name.split(" ").map(word => word[0]).join("")}</AvatarFallback></Avatar></ItemMedia>
              <ItemContent>
                <ItemTitle>{staff.name} <Badge variant="secondary">{roles[staff.role].name}</Badge></ItemTitle>
                <ItemDescription>{roles[staff.role].reads}</ItemDescription>
              </ItemContent>
              <ItemActions><ChevronRightIcon className="size-4 text-muted-foreground" /></ItemActions>
            </Item>)}
          </form>
        </main>}
  </div>;
}
