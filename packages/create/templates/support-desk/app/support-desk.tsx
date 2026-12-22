"use client";

import { BikeIcon, SquarePenIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Conversation } from "./conversation";
import { OrderCard, type Order } from "./order-card";

export type Customer = { id: string; name: string; order: Order };

export function SupportDesk({ customers, today, agentUrl, feedback }: {
  customers: Customer[]; today: string; agentUrl?: string; feedback: boolean;
}) {
  const [customerId, setCustomerId] = useState(customers[0].id);
  const [code, setCode] = useState("");
  const [signedIn, setSignedIn] = useState(!agentUrl);
  const [chat, setChat] = useState(0);
  const customer = customers.find(entry => entry.id === customerId)!;

  return <div className="flex h-dvh flex-col bg-muted/50 dark:bg-background">
    <header className="flex h-14 shrink-0 items-center gap-2.5 border-b bg-background px-4">
      <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground"><BikeIcon className="size-4.5" /></span>
      <h1 className="font-medium">Pebble Bikes <span className="font-normal text-muted-foreground max-sm:hidden">Help desk</span></h1>
      <label className="ml-auto flex items-center gap-2 text-sm text-muted-foreground">
        <span className="max-sm:sr-only">Signed in as</span>
        <NativeSelect className="text-foreground" value={customerId} onChange={event => setCustomerId(event.target.value)}>
          {customers.map(entry => <NativeSelectOption key={entry.id} value={entry.id}>{entry.name}</NativeSelectOption>)}
        </NativeSelect>
      </label>
      <Button variant="outline" size="icon" aria-label="New chat" onClick={() => setChat(chat + 1)}><SquarePenIcon /></Button>
    </header>
    <main className="mx-auto grid min-h-0 w-full max-w-5xl flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[minmax(0,1fr)_17rem] md:grid-rows-1 md:gap-4 md:p-4">
      <aside className="md:order-last"><OrderCard order={customer.order} today={today} /></aside>
      <Card className="gap-0 py-0 max-md:rounded-none max-md:ring-0">
        {signedIn
          ? <Conversation key={`${customerId}:${chat}`} customer={customer} code={code} agentUrl={agentUrl} feedback={feedback} />
          : <form className="m-auto grid w-full max-w-sm gap-4 p-6" onSubmit={event => { event.preventDefault(); setSignedIn(true); }}>
              <Field>
                <FieldLabel htmlFor="code">Sample access code</FieldLabel>
                <Input id="code" type="password" value={code} onChange={event => setCode(event.target.value)} required autoComplete="off" />
                <FieldDescription>Your <code>DESK_SAMPLE_ACCESS_CODE</code> from <code>.env.local</code>.</FieldDescription>
              </Field>
              <Button type="submit">Start chat</Button>
            </form>}
      </Card>
    </main>
  </div>;
}
