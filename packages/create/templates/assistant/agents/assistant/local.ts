import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHarness, harnessToolContext, loadHarness, localDir, localHost, projectDir, toolContent, withEffect, type HarnessEventHandler, type HarnessMemoryBackend, type HarnessMemoryOptions,
} from "@little-stack/harness";
import { virtualWorld, type World } from "@little-stack/workflow";
import { tool, wrapLanguageModel, type LanguageModelMiddleware, type ToolExecutionOptions, type ToolSet } from "ai";
import { ReadWriteFs } from "just-bash";
import { z } from "zod";
import { appTools } from "./app-tools.ts";
import { watchTool } from "./app-words.ts";
import { appInstructions, builtAppTools, hasApps, watchCall, type YourApps } from "./built-apps.ts";
import { isGroup, notInGroups } from "./group.ts";
import { isHelper, notForHelpers } from "./helper-chat.ts";
import { helperTool, notHelpers, type HelperAccess } from "./helpers.ts";
import { clockOf, instructions, workplace } from "./instructions.ts";
import { isTriggerPrompt, isWokenPrompt } from "./live.ts";
import { workflows } from "./made-workflows.ts";
import { addresses, addressInstructions, network } from "./network.ts";
import { readOnlyInstructions, sharedInstructions, type SharedRole } from "./shared.ts";
import { whoInstructions, type Who } from "./who.ts";

export const agentFolder = fileURLToPath(new URL(".", import.meta.url));

/** What the app says about a conversation on this computer. For a deployed assistant, all of it is in the user token. */
export type Here = {
  /** The shared notes it reads, by name. */
  notes?: string;
  shared?: SharedRole;
  /** Who can update the shared notes, when this person can't. */
  writers?: string;
  /** Who talks, when that isn't the person in the conversation's name: a group chat has several. */
  by?: string;
  /** The person in the conversation. A group chat has several, so it has none. */
  who?: Who;
  /** The apps that they can use. */
  apps?: YourApps;
};

/** What the assistant wrote on its own, in the chat where the trigger was set. */
export type TriggerAnswer = {
  session: string; trigger: string; label?: string; text: string;
  /** The app that the person has to sign in to first. The conversation shows a button for it. */
  signIn?: { call: string; input: object; output: object };
};

type Options = {
  dataDir: string;
  /** Where the people work. */
  company?: string;
  /** A stand-in, or a model of your own. */
  model: Parameters<typeof wrapLanguageModel>[0]["model"];
  answers: (person: string, chat: string) => Here;
  /** Called with the shared notes that the assistant wrote in this person's conversation. */
  onTaught?: (notes: string, files: string[], person: string) => void;
  /** Lets the assistant begin conversations with helpers for this person. Without it, the assistant does everything itself. */
  helpers?: (person: string) => HelperAccess;
  /** Asks an app that somebody built, for this person and while they may be away. */
  watchApp?: (person: string, asked: WatchInput) => Promise<unknown>;
  /** Waits for the open page to answer a tool that has no code: `asksFirst` in `company.ts`, and the ones for pages. */
  askPage: (toolCallId: string, signal?: AbortSignal) => Promise<unknown>;
  /** Called when a trigger made the assistant write while nobody was asking. */
  onAnswer: (answer: TriggerAnswer) => void;
};

const watchInput = z.object(watchCall.input);
type WatchInput = z.infer<typeof watchInput>;

/** On a laptop the person is in the session's name: `<person>.main` is their main conversation. */
export function personIn(session: string) {
  return /^([\w-]+)\.[\w-]+$/u.exec(session)?.[1];
}
const chatIn = (session: string) => session.slice(session.indexOf(".") + 1);

/**
 * The assistant on your computer, with no LittleDB and no keys. It has the same tools, skills and
 * instructions as `agent.ts`. Its memory is three folders of files instead of LittleDB's three layers.
 */
export async function localAssistant({ dataDir, company, model, answers, onTaught, helpers, watchApp, askPage, onAnswer }: Options) {
  const agent = await loadHarness(agentFolder);
  const found: ToolSet = agent.config.tools;
  const forThePage = Object.keys(found).filter(name => !found[name]!.execute);
  const tools: ToolSet = {
    ...found,
    ...appTools(call => personIn(call.sessionId)),
    ask_helper: helperTool(({ session }) => {
      const person = personIn(session.id);
      return person ? helpers?.(person) : undefined;
    }),
    ...watchApp && { [watchTool]: withEffect(tool({
      description: watchCall.description, inputSchema: watchInput,
      execute: (asked, options) => watchApp(personIn(harnessToolContext(options).session.id) ?? "", asked),
    }), "read") },
  };
  for (const name of forThePage) {
    tools[name] = { ...found[name], execute: async (_input: unknown, options: ToolExecutionOptions<unknown>) =>
      notHelpers.includes(name) && isHelper(harnessToolContext(options).session.id) ? notForHelpers : seen(await askPage(options.toolCallId, options.abortSignal)) } as ToolSet[string];
  }
  const personal = (session: string) => folderFor("person", personIn(session));
  /** The notes that are shared in this conversation. In one with a shared assistant they also say which one it is. */
  const team = ({ session: { id } }: { session: { id: string } }): HarnessMemoryOptions[] => {
    const person = personIn(id);
    const { notes, shared, writers, by = person, who, apps } = answers(person ?? "", chatIn(id));
    const { load, store } = files("memory", () => folderFor("team", notes));
    return [{
      harnessDir: "/persistent/memory/team", description: "What this person's team shares.",
      instructions: [...who ? [whoInstructions(who)] : [], ...shared ? [sharedInstructions(shared, writers)] : writers ? [readOnlyInstructions(writers)] : [], ...apps ? [appInstructions(apps)] : []].join("\n\n"),
      ...(!notes || writers) && { commit: "read-only" },
      backend: { load, store: async options => {
        await store?.(options);
        if (by && notes) onTaught?.(notes, Object.keys({ ...options.changes.created, ...options.changes.updated }), by);
      } },
    }];
  };
  return createHarness({
    host: localHost({ dataDir }),
    model: wrapLanguageModel({ model, middleware: [offered(forThePage), today] }),
    system: [instructions, ...company ? [workplace(company)] : [], addressInstructions()].join("\n\n"),
    ...addresses.length > 0 && { runtime: { network: network() } },
    tools,
    skills: agent.config.skills,
    triggers: true,
    dynamicWorkflows: workflows(run => runsIn(join(dataDir, personal(run.sessionId) ?? "nobody", "workflow-runs"))),
    memory: [
      { harnessDir: "/persistent/memory/personal", description: "What this person told you about themselves and how they like to work.", backend: files("memory", personal) },
      { forTurn: team },
      { harnessDir: "/persistent/memory/company", description: "What everyone at the company shares.", sourceDir: projectDir("company"), commit: "read-only" },
    ],
    persistentDirs: [
      // The checks the assistant writes for its triggers.
      { harnessDir: "/persistent/checks", commit: "after-turn", ...files("checks", personal) },
      // The workflows it makes.
      { harnessDir: "/persistent/dynamic-plans", commit: "after-turn", ...files("workflows", personal) },
    ],
    trace: { content: { previewBytes: 1_000_000 } },
    onEvent: triggerAnswers(onAnswer),
  });
}

type Answered = { content?: ({ type: "text"; text: string } | { type: "file"; mediaType: string; data: string })[] } | null | undefined;
/** The pictures in a page's answer, for the model to see. Any other answer stays as it is. */
function seen(answer: unknown) {
  const { content } = (answer as Answered) ?? {};
  return Array.isArray(content) ? toolContent(content.map(part => part.type === "text" ? part : { ...part, data: Buffer.from(part.data, "base64") })) : answer;
}

const runs = new Map<string, World>();
/** Keeps workflow runs as plain files. `localWorld` keeps them in SQLite and needs a native build for it, which this app does without. */
function runsIn(folder: string) {
  const known = runs.get(folder);
  if (known) return known;
  mkdirSync(folder, { recursive: true });
  const world = virtualWorld({ fs: new ReadWriteFs({ root: folder }) });
  runs.set(folder, world);
  return world;
}

/** A name of its own for each person and team, safe to use as a folder. */
function folderFor(kind: "person" | "team", name: string | undefined) {
  return name ? `${kind}-${encodeURIComponent(name)}` : undefined;
}

/** One folder for each person or team. A session that belongs to nobody gets an empty one, and nothing is kept. */
function files(name: string, folder: (session: string) => string | undefined): HarnessMemoryBackend {
  const dir = (session: string) => {
    const owner = folder(session);
    return owner ? localDir({ harnessDir: "/persistent", sourceDir: `${owner}/${name}` }) : undefined;
  };
  return {
    load: options => dir(options.session.id)?.load?.(options) ?? {},
    store: async options => { await dir(options.session.id)?.store?.(options); },
  };
}

/**
 * Leaves tools out where they can't work, as on LittleDB. Nobody has a page open when a trigger or a page starts a turn,
 * so then it is the tools a page answers. A group chat has its own. Who has no apps and can't build one needs none for them.
 */
function offered(forThePage: string[]): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      const asked = params.prompt.findLast(({ role }) => role === "user")?.content.at(-1);
      const alone = typeof asked === "object" && asked.type === "text" && (isTriggerPrompt(asked.text) || isWokenPrompt(asked.text));
      const group = params.prompt.some(({ role, content }) => role === "system" && isGroup(content));
      const apps = params.prompt.some(({ role, content }) => role === "system" && hasApps(content));
      const out = [...alone ? forThePage : [], ...group ? notInGroups : [], ...apps ? [] : [...Object.keys(builtAppTools), watchTool]];
      return out.length ? { ...params, tools: params.tools?.filter(({ name }) => !out.includes(name)) } : params;
    },
  };
}

/** Says what day it is. `system` can't, because it stays the same until the app starts again. Here the person and the assistant share one computer, so also one clock. */
const today: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const clock = { role: "system" as const, content: clockOf(Intl.DateTimeFormat().resolvedOptions().timeZone) };
    return { ...params, prompt: params.prompt.toSpliced(params.prompt.findIndex(({ role }) => role !== "system"), 0, clock) };
  },
};

/** Passes on the last thing the assistant wrote in a turn that a trigger started. */
function triggerAnswers(onAnswer: Options["onAnswer"]): HarnessEventHandler {
  const turns = new Map<string, TriggerAnswer>();
  return ({ type, turnId = "", sessionId, metadata }) => {
    const data = metadata as { triggerKind?: string; triggerSource?: string; triggerLabel?: string; text?: { preview?: string }; toolName?: string; toolCallId?: string; input?: { preview?: string }; output?: { preview?: string } };
    if (type === "harness.session.started" && data.triggerKind === "trigger") {
      turns.set(turnId, { session: sessionId, trigger: data.triggerSource ?? "", ...data.triggerLabel && { label: data.triggerLabel }, text: "" });
    }
    const answer = turns.get(turnId);
    if (!answer) return;
    if (type === "harness.tool_call.succeeded" && data.toolName === watchTool) {
      const output = JSON.parse(data.output?.preview ?? "{}") as { signIn?: string };
      if (output.signIn) answer.signIn = { call: data.toolCallId!, input: JSON.parse(data.input?.preview ?? "{}") as object, output };
    }
    if (type === "harness.model.responded") answer.text = data.text?.preview || answer.text;
    if (type === "harness.session.completed" || type === "harness.session.failed") {
      turns.delete(turnId);
      if (answer.text) onAnswer(answer);
    }
  };
}
