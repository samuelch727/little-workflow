import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHarness, loadHarness, localDir, localHost, projectDir, type HarnessEventHandler, type HarnessMemoryBackend,
} from "@little-stack/harness";
import { virtualWorld, type World } from "@little-stack/workflow";
import { wrapLanguageModel, type LanguageModelMiddleware, type ToolExecutionOptions, type ToolSet } from "ai";
import { ReadWriteFs } from "just-bash";
import { calendarTool } from "./calendar.ts";
import { helperTool, type HelperAccess } from "./helpers.ts";
import { clockOf, helperInstructions, instructions } from "./instructions.ts";
import { workflows } from "./made-workflows.ts";

export const agentFolder = fileURLToPath(new URL(".", import.meta.url));

/** What the assistant wrote on its own, in the chat where the trigger was set. */
export type TriggerAnswer = { session: string; trigger: string; label?: string; text: string };

type Options = {
  dataDir: string;
  /** A stand-in, or a model of your own. */
  model: Parameters<typeof wrapLanguageModel>[0]["model"];
  /** The name of the notes this person's team reads. */
  teamNotes: (person: string) => string | undefined;
  /** Lets the assistant begin conversations with helpers for this person. Without it, the assistant does everything itself. */
  helpers?: (person: string) => HelperAccess;
  /** Waits for the open page to answer a tool that has no code, such as `add_order_note`. */
  askPage: (toolCallId: string, signal?: AbortSignal) => Promise<unknown>;
  /** Called when a trigger made the assistant write while nobody was asking. */
  onAnswer: (answer: TriggerAnswer) => void;
};

/** On a laptop the person is in the session's name: `<person>.main` is their main conversation. */
export function personIn(session: string) {
  return /^([\w-]+)\.[\w-]+$/u.exec(session)?.[1];
}

/**
 * The assistant on your computer, with no LittleDB and no keys. It has the same tools, skills and
 * instructions as `agent.ts`. Its memory is three folders of files instead of LittleDB's three layers.
 */
export async function localAssistant({ dataDir, model, teamNotes, helpers, askPage, onAnswer }: Options) {
  const agent = await loadHarness(agentFolder);
  const found: ToolSet = agent.config.tools;
  const forThePage = Object.keys(found).filter(name => !found[name]!.execute);
  const tools: ToolSet = {
    ...found,
    company_calendar: calendarTool(call => personIn(call.sessionId)),
    ask_helper: helperTool(({ session }) => {
      const person = personIn(session.id);
      return person ? helpers?.(person) : undefined;
    }),
  };
  for (const name of forThePage) {
    tools[name] = { ...found[name], execute: (_input: unknown, { toolCallId, abortSignal }: ToolExecutionOptions<unknown>) => askPage(toolCallId, abortSignal) } as ToolSet[string];
  }
  const personal = (session: string) => folderFor("person", personIn(session));
  const team = (session: string) => folderFor("team", teamNotes(personIn(session) ?? ""));
  return createHarness({
    host: localHost({ dataDir }),
    model: wrapLanguageModel({ model, middleware: withoutPage(forThePage) }),
    // Here the person and the assistant share one computer, so also one clock.
    system: `${instructions}\n\n${clockOf(Intl.DateTimeFormat().resolvedOptions().timeZone)}`,
    tools,
    skills: agent.config.skills,
    triggers: true,
    dynamicWorkflows: workflows(run => runsIn(join(dataDir, personal(run.sessionId) ?? "nobody", "workflow-runs"))),
    memory: [
      { harnessDir: "/persistent/memory/personal", description: "What this person told you about themselves and how they like to work.", backend: files("memory", personal) },
      { harnessDir: "/persistent/memory/team", description: "What this person's team shares.", backend: files("memory", team) },
      { harnessDir: "/persistent/memory/company", description: "What everyone at Pebble Bikes shares.", sourceDir: projectDir("world/company"), commit: "read-only" },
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

/** Nobody has a page open when a trigger or the assistant starts a turn, so the tools a page answers are left out, as on LittleDB. */
function withoutPage(names: string[]): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      const asked = params.prompt.findLast(({ role }) => role === "user")?.content.at(-1);
      const byTrigger = typeof asked === "object" && asked.type === "text" && /\n```json\n\{[\s\S]*"trigger":[\s\S]*\}\n```$/u.test(asked.text);
      const byAssistant = typeof asked === "object" && asked.type === "text" && asked.text.startsWith(helperInstructions);
      return byTrigger || byAssistant ? { ...params, tools: params.tools?.filter(({ name }) => !names.includes(name)) } : params;
    },
  };
}

/** Passes on the last thing the assistant wrote in a turn that a trigger started. */
function triggerAnswers(onAnswer: Options["onAnswer"]): HarnessEventHandler {
  const turns = new Map<string, TriggerAnswer>();
  return ({ type, turnId = "", sessionId, metadata }) => {
    const data = metadata as { triggerKind?: string; triggerSource?: string; triggerLabel?: string; text?: { preview?: string } };
    if (type === "harness.session.started" && data.triggerKind === "trigger") {
      turns.set(turnId, { session: sessionId, trigger: data.triggerSource ?? "", ...data.triggerLabel && { label: data.triggerLabel }, text: "" });
    }
    const answer = turns.get(turnId);
    if (!answer) return;
    if (type === "harness.model.responded") answer.text = data.text?.preview || answer.text;
    if (type === "harness.session.completed" || type === "harness.session.failed") {
      turns.delete(turnId);
      if (answer.text) onAnswer(answer);
    }
  };
}
