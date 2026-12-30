"use client";

import { InfoIcon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { Fragment, useCallback, useEffect, useState } from "react";
import { PageHeader } from "@/components/app-shell";
import { useAssistant } from "@/components/assistant";
import { useGroups } from "@/components/groups";
import { PersonAvatar } from "@/components/person";
import { closeBeside, showBeside, useBeside } from "@/components/side-panel";
import { AvatarGroup, AvatarGroupCount } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { FieldError } from "@/components/ui/field";
import { Marker, MarkerContent } from "@/components/ui/marker";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport, useMessageScroller,
} from "@/components/ui/message-scroller";
import { dayWords } from "@/lib/dates";
import type { OpenGroup, Shown } from "@/lib/group-store";
import type { Group } from "@/lib/groups";
import { namesOf } from "@/lib/names";
import { assistantPage } from "@/lib/places";
import { AboutGroup } from "./about-group";
import { Loading, Problem } from "./conversation";
import { GroupComposer, wordsOf } from "./group-composer";
import { Line, lineId, OnItsWay, useNames } from "./group-line";
import { PagePanel } from "./page-panel";

/** A chat of several people. */
export function GroupChat({ id }: { id: string }) {
  const { store, state } = useGroups();
  const [failed, setFailed] = useState(false);
  const group = state.groups.find(each => each.id === id);
  const opened = state.opened[id];
  const gone = !group;
  useEffect(() => {
    if (failed || gone) return;
    const look = () => store.look(document.visibilityState === "visible" ? id : undefined);
    look();
    store.open(id).catch(() => setFailed(true));
    document.addEventListener("visibilitychange", look);
    return () => {
      document.removeEventListener("visibilitychange", look);
      store.look();
    };
  }, [store, id, failed, gone]);
  const beside = useBeside();
  if (!group) return <Gone />;
  return <div className="flex min-h-0 flex-1">
    <div className="dialog-area flex min-w-0 flex-1 flex-col">
      <Header group={group} />
      {opened ? <Talk group={group} opened={opened} />
        : failed ? <Problem onAgain={() => setFailed(false)}>The group chat could not be loaded.</Problem>
          : <Loading />}
    </div>
    {beside?.kind === "about" && <AboutGroup group={group} />}
    {beside?.kind === "page" && <PagePanel address={beside.id} />}
  </div>;
}

function Header({ group }: { group: Group }) {
  const { me } = useAssistant();
  const nameOf = useNames(group);
  const open = useBeside()?.kind === "about";
  const others = group.people.filter(({ id }) => id !== me.id);
  const names = [me, ...others].map(person => ({ name: nameOf(person) }));
  return <PageHeader title={group.name} note={namesOf(names, 3, group.assistants)} actions={<>
    <Faces people={group.people} />
    <Button variant="ghost" size="icon" aria-label={`About ${group.name}`} title={`About ${group.name}`} aria-pressed={open} className="aria-pressed:bg-muted max-md:size-10"
      onClick={() => open ? closeBeside() : showBeside("about", group.id)}><InfoIcon /></Button>
  </>} />;
}

function Faces({ people }: { people: Group["people"] }) {
  const few = people.length > 5 ? 4 : 5;
  return <AvatarGroup aria-hidden className="-space-x-1 max-md:hidden">
    {people.slice(0, few).map(({ id, name }) => <PersonAvatar key={id} name={name} size="sm" />)}
    {people.length > few && <AvatarGroupCount className="text-[10px]">+{people.length - few}</AvatarGroupCount>}
  </AvatarGroup>;
}

function Talk({ group, opened }: { group: Group; opened: OpenGroup }) {
  const { store, state } = useGroups();
  const { id } = group;
  const [about, setAbout] = useState<Shown>();
  const [unsent, setUnsent] = useState<{ text: string; why: string }>();
  const say = useCallback((text: string, about?: Shown) => {
    setUnsent(undefined);
    setAbout(undefined);
    const to = about && { id: about.id, text: wordsOf(about), ...about.kind === "person" ? { who: about.person?.name ?? "", person: about.person?.id } : { who: about.assistant?.name ?? "" } };
    store.say(id, text, to).catch((problem: Error) => setUnsent({ text, why: problem.message }));
  }, [store, id]);
  const empty = opened.messages.length === 0 && opened.sending.length === 0;
  return <MessageScrollerProvider autoScroll defaultScrollPosition={opened.fresh ? "last-anchor" : "end"}>
    {empty ? <Hello group={group} /> : <Messages group={group} opened={opened} onReply={setAbout} onSay={say} />}
    <div className="mx-auto grid w-full max-w-3xl shrink-0 grid-cols-1 gap-2.5 px-4 pb-4">
      <FieldError>{unsent?.why}</FieldError>
      <GroupComposer group={group} about={about} onAbout={setAbout} unsent={unsent} onSay={say} />
      <p role="status" className="text-center text-xs text-muted-foreground">{state.connected
        ? <><UsersIcon className="mr-1 inline size-3 align-[-1.5px]" />Everyone here reads this.</> : "No connection. New messages come when it is back."}</p>
    </div>
  </MessageScrollerProvider>;
}

type MessagesProps = { group: Group; opened: OpenGroup; onReply: (message: Shown) => void; onSay: (text: string) => void };

function Messages({ group, opened: { messages, more, sending, fresh }, onReply, onSay }: MessagesProps) {
  const { store } = useGroups();
  const { scrollToEnd } = useMessageScroller();
  // What was there when the page opened is simply there. What comes after it moves in.
  const [there] = useState(() => messages.at(-1)?.id ?? 0);
  const older = () => { if (more) void store.older(group.id).catch(() => {}); };
  const mine = sending.length;
  useEffect(() => { if (mine) scrollToEnd({ behavior: "smooth" }); }, [mine, scrollToEnd]);
  return <MessageScroller className="flex-1">
    <MessageScrollerViewport className="scrollbar-gutter-both" onScroll={event => { if (event.currentTarget.scrollTop < 600) older(); }}>
      <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-4 px-4 py-6">
        {messages.map((message, at) => {
          const previous = messages[at - 1], day = dayWords(message.at);
          const newDay = !previous || dayWords(previous.at) !== day;
          return <Fragment key={message.id}>
            {previous && message.id === fresh && <MessageScrollerItem messageId="fresh" scrollAnchor>
              <Marker variant="separator" className="text-foreground"><MarkerContent className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full bg-signal" />New</MarkerContent></Marker>
            </MessageScrollerItem>}
            {/* All that stands above a message is in its item. The page stays in place while earlier ones come in, as long as the first item is still there after it. */}
            <MessageScrollerItem messageId={String(message.id)} className="[content-visibility:visible]">
              {!previous && more && <Button variant="ghost" size="sm" className="mx-auto mb-4 flex text-muted-foreground" onClick={older}>Earlier messages</Button>}
              {newDay && <Marker variant="separator" className="mb-4 text-xs"><MarkerContent>{day}</MarkerContent></Marker>}
              <div id={lineId(message.id)} className="rounded-lg">
                <Line group={group} message={message} previous={previous} apart={newDay || message.id === fresh} last={at === messages.length - 1} live={message.id > there}
                  question={message.kind === "answer" && message.state === "failed" ? messages.flatMap(each => each.id === message.about?.id && each.kind === "person" ? each.text : [])[0] : undefined}
                  first={message.kind === "answer" && message.state === "answering" ? messages.slice(0, at).flatMap(each => each.kind === "answer" && each.state === "answering" && each.assistant?.id === message.assistant?.id ? each.asker ?? [] : [])[0] : undefined}
                  onReply={onReply} onSay={onSay} />
              </div>
            </MessageScrollerItem>
          </Fragment>;
        })}
        {sending.map(message => <MessageScrollerItem key={message.key} messageId={`sending-${message.key}`}><OnItsWay group={group} message={message} /></MessageScrollerItem>)}
      </MessageScrollerContent>
    </MessageScrollerViewport>
    <MessageScrollerButton className="rounded-full border-transparent shadow-floating" />
  </MessageScroller>;
}

/** Nobody wrote anything yet. */
function Hello({ group: { name, people, assistants } }: { group: Group }) {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia className="enter"><AvatarGroup>{people.slice(0, 5).map(({ id, name }) => <PersonAvatar key={id} name={name} size="lg" />)}</AvatarGroup></EmptyMedia>
      <EmptyTitle className="enter text-lg [--i:1]">{name}</EmptyTitle>
      <EmptyDescription className="enter text-[15px] text-balance [--i:2]">{assistants[0] ? `Say something, or write @${assistants[0].name} to ask it.` : "Say something."}</EmptyDescription>
    </EmptyHeader>
  </Empty>;
}

/** Somebody took the person out of it, or deleted it. */
function Gone() {
  return <>
    <PageHeader title="Group chat" />
    {/* Whoever leaves it is on another page before this shows. */}
    <Empty className="enter [--i:6]">
      <EmptyHeader><EmptyTitle className="text-2xl">You aren't in this group chat any more</EmptyTitle></EmptyHeader>
      <EmptyContent><Button variant="outline" nativeButton={false} render={<Link href={assistantPage()} />}>Go to your assistant</Button></EmptyContent>
    </Empty>
  </>;
}
