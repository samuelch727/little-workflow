import { requestApproval, unchangedModels } from "./approvals.js";
import { CliError, savedApiConnection, type ServiceConfig } from "./auth.js";
import type { ModelSetting } from "./context-settings.js";
import { ApiError } from "./service-api.js";

export const modelApprovalFlags = "[--reason <text>] [--no-wait]";

type Flags = Record<string, string>;
/** The list as PATCH /settings takes it. A limit is null when the command clears it. */
export type AgentModels = {
  default?: string | null;
  newModelCheck?: boolean;
  models: (Omit<ModelSetting, "contextTokens" | "outputTokens"> & { contextTokens?: number | null; outputTokens?: number | null })[];
};

export type SaveAgentModels = (flags: Flags, agentModels: AgentModels) => Promise<boolean>;

/**
 * Save the model list. A terminal sign-in may not, so there a person approves the change in the
 * browser. False when the command doesn't wait for that, so the list may still be the old one.
 */
export async function saveAgentModels(
  flags: Flags, agentModels: AgentModels, patch: () => Promise<unknown>, used: () => Promise<ServiceConfig>, out: (line: string) => void,
): Promise<boolean> {
  const { reason, "no-wait": noWait } = flags;
  try {
    await patch();
    return true;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
    const connection = await used();
    const terminal = await savedApiConnection(connection.project, { approval: true }).catch(() => undefined);
    // An organization or project key without the right to write stays refused.
    if (!terminal || terminal.key !== connection.key || terminal.url !== connection.url.replace(/\/+$/, "")) throw error;
    const { default: chosen, models } = agentModels;
    // The browser shows the list and its default. LittleDB keeps every other part as it is.
    const body = { agentModels: { ...(chosen ? { default: chosen } : {}), models } };
    let saved = false;
    await requestApproval({ project: terminal.project, noWait: noWait === "true", write: out, receipt: () => { saved = true; } },
      [{ method: "PATCH", path: "/v1/settings", body }], reason, terminal).catch((refusal: unknown) => {
        if (!(refusal instanceof CliError) || !refusal.message.endsWith(unchangedModels)) throw refusal;
        saved = true;
      });
    return saved;
  }
}
