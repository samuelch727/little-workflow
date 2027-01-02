"use client";

import { useChat, type Chat } from "@ai-sdk/react";
import type { FileUIPart, UIMessage } from "ai";
import { BookmarkIcon, InfoIcon, LockIcon, SearchIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAppTags } from "@/components/app-tags";
import { useAssistant, useWho, Whose } from "@/components/assistant";
import { AssistantMark } from "@/components/assistant-mark";
import { firstName } from "@/components/person";
import { closeBeside, showBeside, useBeside } from "@/components/side-panel";
import { useWriters } from "@/components/writers";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { chatsWith, cutOff, isClosed, presenceOf, whoIs, whoseChat, type Held } from "@/lib/assistant";
import { assistant as ownName } from "@/lib/brand";
import { sample, starters } from "@/lib/company";
import { documentsIn, withDocuments } from "@/lib/document-links";
import { entriesOf, lastDocument, textOf } from "@/lib/entries";
import { filesOf, whyNot } from "@/lib/files";
import { assistantPage, chatPage } from "@/lib/places";
import { useAddedFiles } from "./add-files";
import { Again } from "./again";
import { Beside } from "./beside";
import { useAbout, useDocument } from "./document-panel";
import { useDraft } from "./draft";
import { News } from "./entry";
import { AboutDocument, DropFiles } from "./files";
import { Messages } from "./messages";
import { TagBox } from "./tag-box";

/** The person's conversation with an assistant. It stays on the screen when another one takes its place, until they go on there. */
export function Current({ who }: { who: string }) {
  const { state } = useAssistant();
  const open = state.open[who]?.chat;
  const [chat, setChat] = useState(open);
  if (!chat && open) setChat(open);
  return chat ? <Conversation id={chat} /> : <Gone />;
}

/** One conversation with an assistant. */
export function Conversation({ id }: { id: string }) {
  const { assistant, state, place } = useAssistant();
  const [failed, setFailed] = useState(false);
  const opened = state.opened[id];
  const who = whoIs(state, whoseChat(id));
  const off = place.kind === "none", gone = !who;

  useEffect(() => {
    if (off || failed || gone) return;
    assistant.open(id).then(() => assistant.look(id), () => setFailed(true));
    assistant.look(id);
    return () => assistant.look();
  }, [assistant, id, off, failed, gone]);

  if (!who) return <Gone />;
  const { name, shared } = who;
  return <Whose who={who} className="flex min-h-0 flex-1">
    <div data-beside className="dialog-area relative flex min-w-0 flex-1 flex-col">
      <PageHeader title={name} note={!shared ? "Your own assistant" : shared.people.length > 1 ? `Shared by ${shared.people.length}` : "Only you so far"} mark={presenceOf(state, who.id)} actions={shared && <AboutButton />} />
      {off ? <NotConnected />
        : opened ? <Talk chat={opened.chat} away={opened.away} />
          : failed ? <Problem onAgain={() => setFailed(false)}>The conversation could not be loaded.</Problem>
            : <Loading />}
    </div>
    <Beside chat={id} opened={opened?.chat} />
  </Whose>;
}

/** What a shared assistant knows and who has it, beside the conversation. */
function AboutButton() {
  const { id, name } = useWho();
  const open = useBeside()?.kind === "about";
  return <Button variant="ghost" size="icon" aria-label={`About ${name}`} title={`About ${name}`} aria-pressed={open} className="aria-pressed:bg-muted max-md:size-10"
    onClick={() => open ? closeBeside() : showBeside("about", id)}><InfoIcon /></Button>;
}

/** Goes to the conversation that took the place of this one. `say` starts a message there. */
function useGoOn() {
  const { assistant } = useAssistant();
  const { id } = useWho();
  const router = useRouter();
  return async (say?: string) => {
    await assistant.refresh();
    router.push(chatPage(assistant.read().open[id]!.chat, say));
  };
}

function Talk({ chat, away }: { chat: Chat<UIMessage>; away?: string }) {
  const { assistant, state } = useAssistant();
  const { id: who, name } = useWho();
  const goOn = useGoOn();
  const { messages, regenerate, status, error, setMessages } = useChat({ chat });
  const { id } = chat;
  const closed = isClosed(state, id);
  const busy = state.working.includes(id);
  const held = state.held[id];
  const entries = entriesOf(messages, { chat: id, away, news: state.news[who], asked: call => state.questions[call]?.asks ?? call in state.questions, working: busy, held, ended: helper => closed || state.ended.includes(helper) });
  const last = entries.at(-1);
  const asking = (last?.kind === "ask" || last?.kind === "change") && last.answer === "waiting";
  // A question that ran out of time says so itself, and offers to ask again.
  const expired = (last?.kind === "ask" || last?.kind === "change") && last.answer === "none";

  const send = (text: string, files: FileUIPart[] = []) => { if (text.trim() || files.length) void assistant.tell(id, text.trim(), files); };

  // LittleDB took no message here. The words go to the conversation that took its place, so nothing is lost.
  const refused = closed && messages.at(-1)?.role === "user" && status === "error" ? messages.at(-1) : undefined;

  const empty = messages.length === 0 && !busy && !error;
  return <>
    {empty ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {state.news[who] && <div className="mx-auto w-full max-w-3xl px-4 pt-6"><News notes={state.news[who].notes} /></div>}
      {chatsWith(state, who).length ? <Restart /> : <Hello onSend={send} />}
    </div> : <Messages id={id} messages={messages} entries={entries} busy={busy} closed={closed} away={away}
      onSend={text => { if (closed) void goOn(text); else send(text); }} />}
    <div className="mx-auto grid w-full max-w-3xl shrink-0 gap-2.5 px-4 pb-4">
      <div data-guide="foot" className="empty:hidden" />
      {!closed && !busy && !empty && !expired && (error
        ? <Again onAgain={() => void regenerate()} serious>{whyNot(error, name) ?? `${name} couldn't answer. Your message is still here.`}</Again>
        : cutOff(messages) && !asking && <Again onAgain={() => void regenerate()}>The answer was cut off.</Again>)}
      <Foot chat={id} known={(held && documentsIn(held.text).documents.at(-1)?.id) ?? lastDocument(messages)} closed={closed} unsent={refused} busy={busy} onSend={send} onStop={() => assistant.stop(id)} onLeave={() => { if (refused) setMessages(messages.slice(0, -1)); }} />
    </div>
  </>;
}

type FootProps = { chat: string; /** The document they spoke of last. */ known?: string; closed: boolean; unsent?: UIMessage; busy: boolean; onSend: (text: string, files: FileUIPart[]) => void; onStop: () => Held | undefined; onLeave: () => void };

/** The message box, or why there is none. What the person types is kept here, so typing does not draw the conversation again. */
function Foot({ chat, known, closed, unsent, busy, onSend, onStop, onLeave }: FootProps) {
  const { place, state: { drafts } } = useAssistant();
  const { name, shared } = useWho();
  const writers = useWriters(shared?.writers);
  const [draft, setDraft] = useDraft();
  const apps = useAppTags({ assistant: shared?.id }, draft !== "");
  const added = useAddedFiles(chat);
  const [waits, setWaits] = useState(false);
  const { about, leave, sent } = useAbout();
  // The assistant knows what it writes itself.
  const { document } = useDocument(about === known || Object.values(drafts).includes(about!) ? undefined : about);
  if (closed) return <Closed say={unsent ? textOf(unsent) : draft} files={!!(unsent ? filesOf(unsent) : added.files).length} onLeave={onLeave} />;

  async function submit() {
    if (added.files.length) setWaits(true);
    const files = await added.all();
    setWaits(false);
    if (!files) return;
    onSend(withDocuments([...document ? [document] : [], ...files.documents], draft.trim()), files.parts);
    sent();
    setDraft("");
    added.clear();
  }

  /** What the assistant has not read yet is the person's again. */
  function stop() {
    const held = onStop();
    if (!held) return;
    const { documents, words } = documentsIn(held.text);
    setDraft(words);
    // The one beside the conversation is above the words again by itself.
    void added.putBack(held.files, documents.filter(({ id }) => id !== about));
  }

  return <>
    <DropFiles onAdd={added.add} />
    <TagBox id={messageBox} tags={apps} to={name} value={draft} onChange={setDraft} added={added} waits={waits} busy={busy} onSend={() => void submit()} onStop={stop}>{document && <AboutDocument document={document} onRemove={leave} />}</TagBox>
    {shared && <p className="text-center text-xs text-balance text-muted-foreground"><LockIcon className="mr-1 inline size-3 align-[-1.5px]" />Only you see this conversation. {
      shared.may.update ? `${shared.people.length > 2 ? `All ${shared.people.length} of you` : "You all"} share its memory.` : `${writers} can update its memory.`}</p>}
    {place.kind === "local" && <p className="text-center text-xs text-muted-foreground">The assistant runs on this computer{sample && ", with sample data"}.</p>}
  </>;
}

const messageBox = "message";

/** Stands where the message box was, in an earlier conversation. */
function Closed({ say, files, onLeave }: { say: string; files: boolean; onLeave: () => void }) {
  const goOn = useGoOn();
  return <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-muted/50 py-2.5 pr-2.5 pl-4 text-sm">
    <p className="text-muted-foreground">This is an earlier conversation. You can only read it.{files && " Add your files again in the new one."}</p>
    <Button size="sm" onClick={() => { onLeave(); void goOn(say); }}>Go on in the new one</Button>
  </div>;
}

/** The person's team has other memory now, so LittleDB began another conversation. See `talkWith` in `lib/chats.ts`. */
function Restart() {
  const { state } = useAssistant();
  const { id, name, stone } = useWho();
  const [before] = chatsWith(state, id);
  return <Empty>
    <EmptyHeader>
      <EmptyMedia className="enter"><AssistantMark stone={stone} className="size-14" /></EmptyMedia>
      <EmptyTitle className="enter text-lg [--i:1]">A new start with {name}</EmptyTitle>
      <EmptyDescription className="enter text-[15px] text-balance [--i:2]">Your team's memory changed. <Link href={chatPage(before!.id)}>Read what you wrote before</Link></EmptyDescription>
    </EmptyHeader>
  </Empty>;
}

/** The first time a person comes to an assistant. */
function Hello({ onSend }: { onSend: (text: string) => void }) {
  const { me } = useAssistant();
  const { id, name, stone, shared } = useWho();
  return <Empty>
    <EmptyHeader>
      <EmptyMedia className="enter"><AssistantMark stone={stone} presence="watching" className="size-20" /></EmptyMedia>
      <EmptyTitle className="enter text-2xl [--i:1]">Hi {firstName(me.name)}, I'm {name}</EmptyTitle>
      <EmptyDescription className="enter text-base text-balance [--i:2]">{shared ? shared.does || "Everyone here can ask me, and I remember for all of you." : "Ask me something, or ask me to keep an eye on it."}</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {(shared ? [{ icon: SearchIcon, text: "What do you know so far?" }] : starters.filter(({ admin }) => !admin || me.role === "admin")).map(({ icon: Icon, text }, index) => <Starter key={text} index={index}>
        <Button variant="secondary" className={starter} onClick={() => onSend(text)}><Icon className="text-muted-foreground" />{text}</Button>
      </Starter>)}
      {shared?.may.update && <Starter index={1}><Button variant="secondary" className={starter} nativeButton={false} render={<Link href={assistantPage(id, "Remember that ")} />}><BookmarkIcon className="text-muted-foreground" />Teach me something</Button></Starter>}
    </EmptyContent>
  </Empty>;
}

const starter = "h-auto min-h-11 gap-2.5 rounded-full px-4 py-2 text-left text-[15px] whitespace-normal active:scale-98";

function Starter({ index, children }: { index: number; children: ReactNode }) {
  return <div className="enter" style={{ "--i": index + 3 } as CSSProperties}>{children}</div>;
}

/** Somebody took the person off its list, or deleted it. */
function Gone() {
  return <>
    <PageHeader title="Assistant" />
    <Empty>
      <EmptyHeader><EmptyTitle className="text-2xl">You don't have this assistant any more</EmptyTitle></EmptyHeader>
      <EmptyContent><Button variant="outline" nativeButton={false} render={<Link href={assistantPage()} />}>Go to {ownName}</Button></EmptyContent>
    </Empty>
  </>;
}

export function Loading() {
  return <div role="status" aria-label="Loading" className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-5 px-4 pb-24">
    <Skeleton className="h-10 w-1/2 self-end rounded-2xl rounded-br-md" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-3/5" />
  </div>;
}

export function Problem({ onAgain, children }: { onAgain: () => void; children: ReactNode }) {
  return <Empty><EmptyHeader><EmptyDescription className="text-base">{children}</EmptyDescription></EmptyHeader><EmptyContent><Button variant="outline" onClick={onAgain}>Try again</Button></EmptyContent></Empty>;
}

/** Only a developer sees this: the app runs on its own, with no assistant beside it and none in LittleDB. */
function NotConnected() {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia><AssistantMark className="size-20 text-muted-foreground/40" /></EmptyMedia>
      <EmptyTitle className="text-2xl">{ownName} isn't connected yet</EmptyTitle>
      <EmptyDescription className="text-base">Run this in the app's folder. It puts {ownName} on LittleDB and writes its address and secret to <code className="font-mono text-sm text-foreground">.env.local</code>. Then build and start the app again.</EmptyDescription>
    </EmptyHeader>
    <EmptyContent className="max-w-md">
      <pre className="w-full overflow-x-auto rounded-lg border bg-muted/50 p-4 text-left font-mono text-sm leading-relaxed">npm run connect</pre>
    </EmptyContent>
  </Empty>;
}
