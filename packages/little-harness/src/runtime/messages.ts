import type { ModelMessage, UIMessage } from "ai";
import { convertToModelMessages } from "ai";
import { buildMemorySystemContext } from "../memory/memory.js";
import { MEMORY_SKILL_NAME } from "../memory/skill.js";
import { LOAD_SKILL_TOOL_NAME } from "../skills/load-skill-tool.js";
import { resolveSkillsWithWarnings } from "../skills/skill.js";
import { isAttachmentReference } from "./attachments.js";
import { showToolContent, type ToolFileView } from "../tool-content.js";
import type {
  FileWriter,
  Harness,
  HarnessSession,
  HarnessWarning,
  ResolvedHarnessConfig,
  ResolvedSkill,
} from "../types.js";

export type BuildModelMessagesOptions<TExtraBody = unknown> = {
  harness: Harness<any, TExtraBody>;
  config: ResolvedHarnessConfig<any, TExtraBody>;
  session: HarnessSession;
  files?: FileWriter;
  persistentDirIndex?: ((harnessDir: string) => readonly string[] | undefined) | undefined;
  messages?: UIMessage[];
  type?: string;
  input?: unknown;
  extraBody?: TExtraBody | undefined;
  stagingNotices?: string[];
  stripStagedFileParts?: boolean;
  resolvedSkills?: ResolvedSkill[];
  /** The turn's tool files: earlier tool results that kept a file show it again. */
  toolFiles?: ToolFileView | undefined;
};

export type BuildModelMessagesResult = {
  system: string;
  messages: ModelMessage[];
  warnings: HarnessWarning[];
  output?: unknown;
};

export async function buildModelMessages<TExtraBody>(
  options: BuildModelMessagesOptions<TExtraBody>,
): Promise<BuildModelMessagesResult> {
  const warnings: HarnessWarning[] = [];
  const systemParts: string[] = [];

  appendSystem(options.config.system, systemParts);

  const skills = options.resolvedSkills ?? [];
  if (options.resolvedSkills === undefined) {
    const resolved = await resolveSkillsWithWarnings(options.config.skills, {
      skillMaxRisk: options.config.skillMaxRisk,
      skillOidcToken: options.config.skillOidcToken,
    });
    skills.push(...resolved.skills);
    warnings.push(...resolved.warnings);
  }
  if (skills.length > 0) {
    // Without bash the agent opens skills with load_skill (assembleTurnTools adds it).
    const bash = options.config.runtime?.bash !== false;
    systemParts.push(
      `Available skills:\n${skills
        .map((skill) =>
          bash
            ? `- ${skill.name}: ${skill.description}. Read details at /${skill.harnessDir.replace(/^\/+/, "")}/SKILL.md`
            : `- ${skill.name}: ${skill.description}. Open it with ${LOAD_SKILL_TOOL_NAME}.`,
        )
        .join("\n")}`,
    );
  }

  if (options.files && options.config.memory.length > 0) {
    const memory = await buildMemorySystemContext(options.config.memory, options.files, {
      readOnlyDirs: options.session.getReadOnlyPersistentDirs(),
      hasMemorySkill: skills.some((skill) => skill.name === MEMORY_SKILL_NAME),
      indexFor: options.persistentDirIndex,
    });
    warnings.push(...memory.warnings);
    if (memory.text) {
      systemParts.push(memory.text);
    }
  }

  if (options.messages) {
    const messages = await buildChatModelMessages(options.messages, options);
    return { system: systemParts.join("\n\n"), messages, warnings };
  }

  if (!options.type) {
    throw new Error("Either messages or type + input is required");
  }

  const definition = options.config.inputTypes?.[options.type];
  if (!definition) {
    warnings.push({
      code: "undefined_input_type",
      message: `Input Type '${options.type}' has no definition.`,
      metadata: { type: options.type },
    });
    return {
      system: systemParts.join("\n\n"),
      messages: [
        {
          role: "user",
          content: `Input Type: ${options.type}\n\nPayload:\n${JSON.stringify(options.input, null, 2)}`,
        },
      ],
      warnings,
    };
  }

  const parsed = definition.inputSchema ? definition.inputSchema.parse(options.input) : options.input;
  if (definition.instructions) {
    systemParts.push(definition.instructions);
  }
  if (definition.description) {
    systemParts.push(`Input Type '${options.type}': ${definition.description}`);
  }

  const messages = definition.toMessages
    ? await definition.toMessages({
        input: parsed,
        extraBody: options.extraBody,
        session: options.session,
        files: options.files ?? options.session.files,
      })
    : ([{ role: "user", content: JSON.stringify(parsed, null, 2) }] satisfies ModelMessage[]);

  const result: BuildModelMessagesResult = {
    system: systemParts.join("\n\n"),
    messages,
    warnings,
  };
  if (definition.output !== undefined) {
    result.output = definition.output;
  }

  return result;
}

/** The chat-message portion of the request builder, also used with an already mounted turn. */
export async function buildChatModelMessages(messages: UIMessage[], staging: {
  stripStagedFileParts?: boolean;
  stagingNotices?: readonly string[];
  toolFiles?: ToolFileView | undefined;
}): Promise<ModelMessage[]> {
  const converted = await convertToModelMessages(staging.stripStagedFileParts ? stripFileParts(messages) : messages);
  // Converted without the tools, so a tool's own toModelOutput applies only in its own turn, as
  // before. The harness's own small JSON is shown as its text and files on every turn.
  await showToolContent(converted, staging.toolFiles);
  for (const message of converted) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "file" || !part.data || typeof part.data !== "object" ||
          !("type" in part.data) || part.data.type !== "url" || !isAttachmentReference(part.data.url.href)) continue;
      // AI SDK accepts the URL as a string, which also keeps checkpoint and trace
      // representations serializable. The filename stays in the original UI message.
      part.data = part.data.url.href;
      delete part.filename;
      delete part.providerOptions;
    }
  }
  if (staging.stagingNotices?.length) {
    converted.push({
      role: "user",
      content: `Files staged into the harness filesystem:\n${staging.stagingNotices.join("\n")}`,
    });
  }
  return converted;
}

function stripFileParts(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.parts)) return message;
    const parts = message.parts.filter(part => {
      if (part?.type !== "file") return true;
      const { url, data, file, content } = part as typeof part & { data?: unknown; file?: unknown; content?: unknown };
      // A separate staged file must not remove an opaque URL-only attachment.
      return data === undefined && file === undefined && content === undefined &&
        typeof url === "string" && /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(data|https?):/i.test(url);
    });
    return { ...message, parts };
  });
}

function appendSystem(
  system: ResolvedHarnessConfig<any, any>["system"],
  systemParts: string[],
): void {
  if (typeof system === "string") {
    systemParts.push(system);
    return;
  }

  if (Array.isArray(system)) {
    for (const message of system) {
      if (message.role === "system" && typeof message.content === "string") {
        systemParts.push(message.content);
      }
    }
    return;
  }

  if (system?.role === "system" && typeof system.content === "string") {
    systemParts.push(system.content);
  }
}
