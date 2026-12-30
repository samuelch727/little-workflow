"use client";

import { Popover } from "@base-ui/react/popover";
import { CheckIcon, LoaderIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAssistant } from "@/components/assistant";
import { Button } from "@/components/ui/button";
import { assistant as name } from "@/lib/brand";
import { textOf } from "@/lib/entries";
import type { Guide } from "@/lib/guide";
import { putAway, refreshGuide, runGuide, tellGuide, useGuide } from "@/lib/guide-state";
import { askOwn, own } from "@/lib/places";

/** The model answers this one wrong at first, on purpose ("The mistake we planted" in the README). */
const question = "How many bikes did we sell last week?";
const page = "Make me a page that shows what to order";
/** An open conversation has an approved change at the latest after half a minute. */
const reachesChats = 35_000;

/**
 * This app's steps of the setup guide. LittleDB's pages have the others, and links between the two carry only the step.
 * A card stands at the part of the page it is about.
 */
export function SetupGuide() {
  const { guide, away } = useGuide();
  const path = usePathname();
  const next = guide?.next ?? null;
  useEffect(runGuide, []);
  useEffect(() => {
    const came = () => { if (document.visibilityState === "visible") void refreshGuide(); };
    document.addEventListener("visibilitychange", came);
    // LittleDB finds and tests the fix meanwhile.
    const timer = next === 10 ? setInterval(came, 15_000) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", came);
      clearInterval(timer);
    };
  }, [next]);
  // The step in the address did its work once the page is here.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("guide")) window.history.replaceState(null, "", path);
  }, [path]);
  if (!guide || next === null || away === next) return null;
  const Step = steps[next];
  return Step ? <Step key={next} guide={guide} /> : null;
}

type StepProps = { guide: Guide };
const steps: Record<number, (props: StepProps) => ReactNode> = {
  5: Ask, 6: Complain, 9: Colleagues, 10: Wait, 12: AskAgain,
  7: ({ guide }) => <Card guide={guide} title="Your chat, from the inside" action={<InLittleDB guide={guide} step={7}>Open it in LittleDB</InLittleDB>}>
    LittleDB has this chat with what you said about it, each step {name} took, and what it cost.
  </Card>,
  8: ({ guide }) => <Card guide={guide} title="Say what is right" action={<InLittleDB guide={guide} step={8}>Go on in LittleDB</InLittleDB>}>
    LittleDB tests a fix on questions with known answers. Confirm those that {name} brings.
  </Card>,
  11: ({ guide }) => <Card guide={guide} title="The first fix is ready" action={<InLittleDB guide={guide} step={11}>See the fix</InLittleDB>}>
    LittleDB wrote it from the complaints and tested it. You decide whether people get it.
  </Card>,
};

function Ask({ guide }: StepProps) {
  const { answers, working } = useOwnChat();
  const asked = answers.length > 0;
  useEffect(() => { if (asked && !working) void tellGuide({ done: [5] }); }, [asked, working]);
  if (asked || working) return null;
  return <Card guide={guide} title="Ask your first question" action={<Write text={question} />}>
    {name} works for a bike company, with sample data. Ask it: “{question}”
  </Card>;
}

function Complain({ guide }: StepProps) {
  const { answers } = useOwnChat();
  if (guide.trace) return <Card guide={guide} at="comment" title="Say what it should have done" action={<Button size="sm" variant="ghost" onClick={() => void tellGuide({ done: [6] })}>Go on without</Button>}>
    For example: “Leave out refunded orders.” LittleDB finds the cause faster with your words.
  </Card>;
  const planted = /\b25\b/u.test(answers.at(-1) ?? "");
  return <Card guide={guide} at="rate" title={`Your feedback improves ${name}`}
    action={planted ? undefined : <Button size="sm" variant="ghost" onClick={() => void tellGuide({ done: [6, 7] })}>It is right</Button>}>
    It gets better from what people say about its answers. {planted ? "This one counts two refunded bikes, so click thumbs down." : "If this one is wrong, click thumbs down."}
  </Card>;
}

function Colleagues({ guide }: StepProps) {
  return <Card guide={guide} title="Let six colleagues try it" action={<Start />}>
    They are made up. They ask {guide.practice.of} questions and rate the answers. With the review and the test, it takes about 10 minutes and uses about $0.70 of your credit.
  </Card>;
}

function Start({ again }: { again?: boolean }) {
  const [busy, setBusy] = useState(false);
  return <Button size="sm" disabled={busy} onClick={() => { setBusy(true); void tellGuide({ practice: "start", done: [9] }).then(() => setBusy(false)); }}>{again ? "Go on" : "Start"}</Button>;
}

function Wait({ guide: { practice, fix, question, home }, guide }: StepProps) {
  const asked = useOwnChat().asked.includes(page);
  const played = practice.finished >= practice.of;
  const stopped = !played && !practice.running;
  if (question) return <Card guide={guide} title="LittleDB has a question" action={<Button size="sm" nativeButton={false} render={<a href={`${home}/issues/${question.issue}`} />}>Answer it</Button>}>
    “{question.text}” It writes the fix with your answer.
  </Card>;
  if (fix?.status === "failed") return <Card guide={guide} title="The first fix didn't pass" action={<Button size="sm" nativeButton={false} render={<a href={`${home}/proposals/${fix.id}`} />}>See the test</Button>}>
    Its test says why, and you can test it again there.
  </Card>;
  return <Card guide={guide} title="LittleDB looks for the first fix" action={stopped ? <Start again />
    : asked ? <Button size="sm" variant="outline" nativeButton={false} render={<a href={`${home}/${played ? "self-driving/reviewer" : "traces"}`} target="_blank" rel="noreferrer" />}>Watch it in LittleDB</Button>
      : <Write text={page}>Ask for a page</Write>}>
    <ul className="grid gap-1.5 py-1">
      <Tick done={played} busy={practice.running}>{practice.of} chats played{!played && <span className="tabular-nums"> ({practice.finished} so far)</span>}</Tick>
      <Tick done={!!fix} busy={played}>The cause found, a fix written</Tick>
      <Tick done={!!fix?.waits} busy={!!fix}>The fix tested</Tick>
    </ul>
    {stopped ? <p>{practice.problem ?? "The chats stopped with the app."}</p> : !asked && <p>Meanwhile, get a page of what to order. It is up to date each time you open it.</p>}
  </Card>;
}

function Tick({ done, busy, children }: { done: boolean; busy: boolean; children: ReactNode }) {
  return <li className={done ? "flex items-center gap-2 text-foreground" : "flex items-center gap-2"}>
    {done ? <CheckIcon aria-label="Done:" className="size-3.5 text-assistant" /> : busy ? <LoaderIcon aria-label="Now:" className="size-3.5 animate-spin" /> : <span className="m-1 size-1.5 rounded-full bg-muted-foreground/40" />}
    <span>{children}</span>
  </li>;
}

function AskAgain({ guide }: StepProps) {
  const { fix, home } = guide;
  const { answers, working, loaded } = useOwnChat();
  // How many answers there were when this step began. The tab keeps it, for who looks at another page meanwhile.
  const [before, setBefore] = useState(() => Number(sessionStorage.getItem("guide.answers")) || undefined);
  useEffect(() => {
    if (before !== undefined || !loaded) return;
    setBefore(answers.length);
    sessionStorage.setItem("guide.answers", String(answers.length));
  }, [before, loaded, answers.length]);
  const approved = fix?.status === "approved";
  // The two computers' clocks may differ, so the wait never takes longer than it can.
  const [wait] = useState(() => Math.min(reachesChats, Math.max(0, fix?.decidedAt ? Date.parse(fix.decidedAt) + reachesChats - Date.now() : 0)));
  const [reached, setReached] = useState(wait === 0);
  useEffect(() => {
    const timer = setTimeout(() => setReached(true), wait);
    return () => clearTimeout(timer);
  }, [wait]);
  if (working) return null;
  if (approved && answers.length <= (before ?? answers.length)) return <Card guide={guide} title="Ask again"
    action={<Write text={question} disabled={!reached}>{reached ? "Write it for me" : <><LoaderIcon className="animate-spin" />On its way here</>}</Write>}>
    You approved the fix, and it reaches this chat too. Ask the same question: “{question}”
  </Card>;
  const link = "font-medium text-foreground underline underline-offset-4";
  return <Card guide={guide} title="That was the whole loop" over action={<Button size="sm" onClick={() => void tellGuide({ done: [12] })}>Done</Button>}>
    <p>{approved ? "It goes on like this by itself." : "This fix is not live. The next ones wait for you too."} What you can do now:</p>
    <ul className="grid list-disc gap-1 pt-1.5 pl-4">
      <li><Link href="/people" className={link}>Invite your team</Link></li>
      <li><a href={`${home}/self-driving`} target="_blank" rel="noreferrer" className={link}>Say which fixes may go live without you</a></li>
      <li>Give it your own data: “Make it yours” in <code className="font-mono text-[13px] text-foreground">README.md</code></li>
    </ul>
  </Card>;
}

/** The person's conversation with their own assistant: what each of them said, and whether it answers now. */
function useOwnChat() {
  const { state } = useAssistant();
  const id = state.open[own]?.chat;
  const messages = id ? state.opened[id]?.chat.messages : undefined;
  const said = (by: "user" | "assistant") => (messages ?? []).flatMap(message => message.role === by ? textOf(message) || [] : []);
  return {
    loaded: !!messages, working: !!id && state.working.includes(id),
    asked: said("user"), answers: said("assistant"),
  };
}

/** Writes a message for the person, who sends it. */
function Write({ text, disabled, children = "Write it for me" }: { text: string; disabled?: boolean; children?: ReactNode }) {
  const router = useRouter();
  const [written, setWritten] = useState(false);
  if (written) return <span className="px-2 text-sm font-medium">Now send it</span>;
  return <Button size="sm" disabled={disabled} onClick={event => {
    event.currentTarget.blur(); // The message box takes the cursor when nothing else has it.
    router.push(askOwn(text));
    setWritten(true);
  }}>{children}</Button>;
}

function InLittleDB({ guide, step, children }: StepProps & { step: number; children: ReactNode }) {
  return <Button size="sm" nativeButton={false} render={<a href={`${guide.home}/?guide=pebble.${step}`} />}>{children}</Button>;
}

type CardProps = StepProps & {
  title: string;
  /** What it stands at, the `data-guide` of a part of the page. Otherwise it is above the message box, or in the corner. */
  at?: string;
  action?: ReactNode;
  /** There is nothing left to skip. */
  over?: boolean;
  children: ReactNode;
};

function Card({ guide: { steps, next }, title, at, action, over, children }: CardProps) {
  const path = usePathname();
  const { problem } = useGuide();
  const part = usePart(at), foot = usePart("foot");
  // A soft ring around what the card is about.
  useEffect(() => {
    part?.setAttribute("data-guided", "");
    return () => part?.removeAttribute("data-guided");
  }, [part]);
  const body = <div className="grid gap-1 px-4 pt-3 pb-3.5">
    <div className="flex items-center justify-between text-xs text-muted-foreground">
      <span>Set up {name}</span>
      <span className="flex items-center gap-1"><span className="tabular-nums">{next} of {steps}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Put the guide away for now" title="Put the guide away for now" className="-mr-2" onClick={() => putAway(next)}><XIcon /></Button></span>
    </div>
    <h2 className="font-medium">{title}</h2>
    <div className="text-sm text-pretty text-muted-foreground">{children}</div>
    {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
  </div>;
  const buttons = <div className="flex items-center justify-between gap-2 border-t bg-muted/40 px-3 py-2">
    {over ? <span /> : <Button variant="ghost" size="sm" className="-ml-1 text-muted-foreground" onClick={() => void tellGuide({ ended: true })}>Skip guide</Button>}
    {action}
  </div>;
  const card = <><span className="block h-0.5 bg-muted"><span className="block h-full origin-left bg-assistant" style={{ transform: `scaleX(${next! / steps})` }} /></span>{body}{buttons}</>;
  const look = "arrive overflow-hidden rounded-2xl bg-popover text-popover-foreground outline-none";
  if (part) return <Popover.Root open modal={false}>
    <Popover.Portal>
      <Popover.Positioner anchor={part} side="bottom" align="start" sideOffset={12} collisionPadding={12} className="z-30">
        {/* The person goes on where they are. */}
        <Popover.Popup aria-label={title} initialFocus={false} finalFocus={false} className={`${look} w-80 max-w-[calc(100vw-1.5rem)] shadow-floating`}>{card}</Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
  if (foot) return createPortal(<section aria-label={title} className={`${look} shadow-raised`}>{card}</section>, foot);
  // A conversation that still loads, or a group chat, where it would be in the way.
  if (path === "/" || /^\/[acg]\//u.test(path)) return null;
  return <section aria-label={title} className={`${look} fixed right-3 bottom-3 z-30 w-80 max-w-[calc(100vw-1.5rem)] shadow-floating md:right-5 md:bottom-5`}>{card}</section>;
}

/** A part of the page by its `data-guide`, as soon as it is there. */
function usePart(name?: string) {
  const [part, setPart] = useState<Element | null>(null);
  useEffect(() => {
    const look = () => setPart(name ? document.querySelector(`[data-guide="${name}"]`) : null);
    look();
    if (!name) return;
    const watcher = new MutationObserver(look);
    watcher.observe(document.body, { childList: true, subtree: true });
    return () => watcher.disconnect();
  }, [name]);
  return part;
}
