"use client";

import { CheckIcon, CopyIcon, LockIcon } from "lucide-react";
import { useId, useState } from "react";
import type { Exchange, Sends, SignIn, Way } from "@/agents/assistant/built-apps";
import { useAssistant } from "@/components/assistant";
import { addressOfApp, openWindow, signInOnPage, signsIn, ways } from "@/components/built-app";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { assistant as pebble } from "@/lib/brand";
import type { Whole } from "@/lib/built-apps/apps";
import { send, useWork } from "@/lib/send";

const box = "h-10 text-base md:h-9 md:text-sm";

type TextProps = { label: string; value?: string; onChange: (value: string) => void; address?: boolean; optional?: boolean; hint?: string; placeholder?: string };
function Text({ label, value = "", onChange, address, optional, hint, placeholder }: TextProps) {
  const id = useId();
  return <Field className="gap-1.5"><FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input id={id} type="text" inputMode={address ? "url" : undefined} required={!optional} value={value} placeholder={placeholder ?? (address ? "https://" : undefined)} onChange={event => onChange(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className={box} />
    {hint && <FieldDescription>{hint}</FieldDescription>}</Field>;
}

/** What is typed here goes to the app's server and nowhere else. The conversation, and so the model, only hears that it is there. */
function Secret({ label, value, saved, basic, beside, onChange }: { label: string; value: string; saved: boolean; basic: boolean; beside?: boolean; onChange: (value: string) => void }) {
  const id = useId();
  return <Field className="gap-1.5"><FieldLabel htmlFor={id}>{label}</FieldLabel>
    <div className="relative"><LockIcon className="absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input id={id} type="password" autoComplete="off" required={!saved} value={value} placeholder={saved ? "Saved. Paste another one to change it" : basic ? "name:password" : "Paste it here"} onChange={event => onChange(event.target.value)} className={`${box} pl-8.5`} /></div>
    <FieldDescription>{pebble} can't read this, and nobody can open it again.</FieldDescription>
    {beside && <FieldDescription className="text-destructive">Set BETTER_AUTH_SECRET on the server first. Without it, a copy of the data folder gives this away.</FieldDescription>}</Field>;
}

export function Copied({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const id = useId();
  const [done, setDone] = useState(false);
  return <Field className="gap-1.5"><FieldLabel htmlFor={id}>{label}</FieldLabel><div className="flex gap-2">
    <Input id={id} readOnly value={value} className={`${box} bg-muted/50 text-muted-foreground`} />
    <Button type="button" variant="outline" className="h-10 md:h-9" onClick={() => void navigator.clipboard.writeText(value).then(() => setDone(true), () => {})}>{done ? <CheckIcon /> : <CopyIcon />}{done ? "Copied" : "Copy"}</Button>
  </div>{hint && <FieldDescription>{hint}</FieldDescription>}</Field>;
}

function Pick<Id extends string>({ label, value, options, onChange, hint }: { label: string; value: Id; options: Record<Id, string>; onChange: (value: Id) => void; hint?: string }) {
  return <Field className="gap-1.5"><FieldLabel>{label}</FieldLabel>
    <Select value={value} onValueChange={next => onChange(next as Id)} items={options}>
      <SelectTrigger aria-label={label} className="h-10! w-full text-base md:h-9! md:text-sm"><SelectValue /></SelectTrigger>
      <SelectContent>{Object.entries<string>(options).map(([id, text]) => <SelectItem key={id} value={id}>{text}</SelectItem>)}</SelectContent>
    </Select>{hint && <FieldDescription>{hint}</FieldDescription>}</Field>;
}

const bearer: Sends = { headers: { Authorization: "Bearer {token}" } };
/** What a form for each way begins with, when the person chooses another one than the assistant did. */
const empty: Record<Way, SignIn> = {
  page: { way: "page", url: "", gives: { in: "form", name: "token" }, sends: bearer },
  oauth: { way: "oauth", authorize: "", token: "", sends: bearer },
  password: { way: "password", login: { url: "", body: { name: "{name}", password: "{password}" }, token: "token" }, sends: bearer },
  "key-each": { way: "key-each", sends: { headers: { "X-Api-Key": "{token}" } } },
  "key-all": { way: "key-all", sends: { headers: { "X-Api-Key": "{secret}" } } },
  signed: { way: "signed" },
  none: { way: "none" },
};
const newCall = (name: "code" | "refresh"): Exchange => ({ url: "", body: { [name]: `{${name}}` }, token: "token" });

const backs = { form: "The token, in a form", code: "A one-time code", address: "The token, in the address" };
const ends = { ask: "Ask the person to sign in again", renew: "Renew it by itself" };

/** What goes with each call, with the secrets left out. */
const shownSends = ({ headers = {}, query = {} }: Sends) => [
  ...Object.entries(headers).map(([name, value]) => `${name}: ${value.replace(/\{\w+\}/gu, "••••")}`), ...Object.entries(query).map(([name, value]) => `?${name}=${value.replace(/\{\w+\}/gu, "••••")}`),
].join("\n");

/** One header is the most common, so its name can be changed here. Anything else is for the assistant to change. */
function Goes({ sends, onChange }: { sends: Sends; onChange: (sends: Sends) => void }) {
  const [header, ...more] = Object.entries(sends.headers ?? {});
  if (!header || more.length || sends.query) return <div className="grid gap-1.5 text-sm"><p className="font-medium">Goes with each call</p><p className="rounded-lg bg-muted/50 px-3 py-2 font-mono text-[13px] wrap-anywhere whitespace-pre-wrap text-muted-foreground">{shownSends(sends)}</p></div>;
  const [name, value] = header, before = value.replace(/\{\w+\}.*$/u, "").trim();
  return <Text label="Header that goes with each call" value={name} onChange={name => onChange({ headers: { [name]: value } })} hint={before ? `After the word ${before}` : undefined} />;
}

type FieldsProps<Each extends SignIn = SignIn> = { value: Each; back: string; keys: string; onChange: (value: SignIn) => void };

function Ends({ value, onChange }: FieldsProps<Extract<SignIn, { way: "page" | "password" }>>) {
  const { renew } = value;
  return <>
    <Pick label="When the token ends" value={renew ? "renew" : "ask"} options={ends} onChange={end => onChange({ ...value, renew: end === "renew" ? renew ?? newCall("refresh") : undefined })} />
    {renew && <><Text address label="Renew it at" value={renew.url} onChange={url => onChange({ ...value, renew: { ...renew, url } })} />
      <Text label="The new token is in" value={renew.token} onChange={token => onChange({ ...value, renew: { ...renew, token } })} /></>}
  </>;
}

function Fields({ value, back, keys, onChange }: FieldsProps) {
  switch (value.way) {
    case "page": {
      const { url, gives, swap } = value;
      const gets = (way: typeof gives.in) => onChange({ ...value, gives: { ...gives, in: way, ...way !== gives.in && { name: way === "code" ? "code" : "token" } }, swap: way === "code" ? swap ?? newCall("code") : undefined });
      return <>
        <Text address label="Sign-in page" value={url} onChange={url => onChange({ ...value, url })} />
        <Pick label="It calls back with" value={gives.in} options={backs} onChange={gets} hint={gives.in === "address" ? "An address stays in the browser's history. The other two are safer." : undefined} />
        <Text label={gives.in === "form" ? "Name of the field" : "Name in the address"} value={gives.name} onChange={name => onChange({ ...value, gives: { ...gives, name } })} />
        {swap && <><Text address label="Swap the code at" value={swap.url} onChange={url => onChange({ ...value, swap: { ...swap, url } })} />
          <Text label="The token is in" value={swap.token} onChange={token => onChange({ ...value, swap: { ...swap, token } })} /></>}
        <Copied label="Let it call back to" value={back} hint={url.includes("{state}") ? undefined : "Each time with one more part at the end."} />
        <Ends value={value} back={back} keys={keys} onChange={onChange} />
      </>;
    }
    case "oauth": return <>
      <Copied label="Let it call back to" value={back} hint="Enter this at the other side first." />
      <Text label="Client ID" value={value.client} onChange={client => onChange({ ...value, client })} />
      <Text address label="Sign-in page" value={value.authorize} onChange={authorize => onChange({ ...value, authorize })} />
      <Text address label="Token address" value={value.token} onChange={token => onChange({ ...value, token })} />
      <Text optional label="What to ask for" placeholder="Scopes, if it has any" value={value.scope} onChange={scope => onChange({ ...value, scope: scope || undefined })} />
    </>;
    case "password": {
      const { login } = value;
      return <>
        <Text address label="Sign-in call" value={login.url} onChange={url => onChange({ ...value, login: { ...login, url } })} />
        <Text label="The token is in" value={login.token} onChange={token => onChange({ ...value, login: { ...login, token } })} />
        <Ends value={value} back={back} keys={keys} onChange={onChange} />
      </>;
    }
    case "key-each": return <Text optional label="Where people find theirs" value={value.find} onChange={find => onChange({ ...value, find: find || undefined })} />;
    case "signed": return <Copied label="Your API checks the signature with" value={keys} hint="Each call says who asks: their email, team and role. It counts for one minute." />;
    default: return null;
  }
}

/** How people sign in to an app, for whoever builds it. It is filled in with what the assistant heard. */
export function AppSignInForm({ app, onSaved }: { app: Whole; onSaved: (signIn: SignIn) => void }) {
  const { assistant } = useAssistant();
  const { id, title, back, keys } = app;
  const [value, setValue] = useState<SignIn>(app.wanted ?? app.signIn ?? empty.page);
  const [secret, setSecret] = useState("");
  const { busy, error, run } = useWork();
  // OAuth also knows clients without a secret, so there it can stay empty.
  const needs = value.way === "key-all" || JSON.stringify(value).includes("{secret}"), may = needs || value.way === "oauth";
  const same = JSON.stringify(value) === JSON.stringify(app.signIn), saved = app.secret && same;
  const onPage = value.way === "page" || value.way === "oauth";
  return <form onSubmit={event => {
    event.preventDefault();
    const opened = onPage ? openWindow() : null;
    void run(async () => {
      try {
        await send("PATCH", addressOfApp(id), { signIn: value, ...secret && { secret } });
      } catch (error) {
        opened?.close();
        throw error;
      }
      setSecret("");
      onSaved(value);
      assistant.appsChanged();
      if (onPage) await signInOnPage(id, opened);
    });
  }}>
    <FieldGroup className="gap-4 p-4">
      <Field className="gap-1.5"><FieldLabel>How people sign in</FieldLabel>
        <Select value={value.way} onValueChange={way => setValue(app.wanted?.way === way ? app.wanted : app.signIn?.way === way ? app.signIn : empty[way as Way])} items={Object.fromEntries(Object.entries(ways).map(([id, { label }]) => [id, label]))}>
          <SelectTrigger aria-label="How people sign in" className="h-10! w-full text-base md:h-9! md:text-sm"><SelectValue /></SelectTrigger>
          <SelectContent className="min-w-76">{Object.entries(ways).map(([id, { label, who, icon: Icon }]) => <SelectItem key={id} value={id} className="py-2"><Icon className="self-start text-muted-foreground" /><span className="grid"><span>{label}</span><span className="text-[13px] whitespace-normal text-muted-foreground">{who}</span></span></SelectItem>)}</SelectContent>
        </Select>
        <FieldDescription>{ways[value.way].who}</FieldDescription>
      </Field>
      <Fields value={value} back={back} keys={keys} onChange={setValue} />
      {value.way !== "none" && value.way !== "signed" && <Goes sends={value.sends} onChange={sends => setValue({ ...value, sends })} />}
      {may && <Secret label={value.way === "oauth" ? "Client secret" : value.way === "key-all" ? "Key" : `${title}'s key for ${pebble}`} value={secret} basic={JSON.stringify(value).includes("{basic}")} beside={app.beside} saved={saved || !needs} onChange={setSecret} />}
      <FieldError>{error}</FieldError>
    </FieldGroup>
    <div className="flex justify-end border-t bg-muted/40 px-2.5 py-2 max-md:*:h-11 max-md:*:flex-1"><Button type="submit" disabled={busy}>{signsIn(value) ? "Save and sign in" : "Save"}</Button></div>
  </form>;
}
