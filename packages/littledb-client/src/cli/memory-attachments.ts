import { z } from "zod";
import { apiUrl, requestApi } from "./api.js";
import { CliError, type memoryApiConnection } from "./auth.js";

const attached = z.object({ layers: z.array(z.string()), ignoredByLive: z.boolean().optional() });

export type LayerAttachmentCommand = { agent: string; id: string; attach: boolean };

export function attachmentsPath(agent: string): string {
  return `/v1/memory/attachments?${new URLSearchParams({ subject: `harness:${agent}` })}`;
}

function readAttachments(json: string | undefined) {
  const parsed = attached.safeParse(json === undefined ? undefined : JSON.parse(json));
  if (!parsed.success) throw new CliError("LittleDB did not return the layers this agent uses.");
  return parsed.data;
}

/** PUT replaces the whole ordered list, so keep every other layer in its place. */
export async function changeLayerAttachment(
  connection: Awaited<ReturnType<typeof memoryApiConnection>>,
  { agent, id, attach }: LayerAttachmentCommand,
  notice: (line: string) => void,
): Promise<string> {
  const current = await requestApi(connection, "GET", apiUrl(connection.url, attachmentsPath(agent)));
  const { layers } = readAttachments(current);
  let result = current!;
  if (layers.includes(id) !== attach) {
    const wanted = attach ? [...layers, id] : layers.filter(layer => layer !== id);
    const updated = await requestApi(connection, "PUT", apiUrl(connection.url, "/v1/memory/attachments"),
      JSON.stringify({ subject: `harness:${agent}`, layers: wanted }));
    const saved = readAttachments(updated).layers;
    if (saved.length !== wanted.length || saved.some((layer, index) => layer !== wanted[index])) {
      throw new CliError("LittleDB did not confirm the layers this agent uses.");
    }
    result = updated!;
  }
  if (attach) {
    const layer = JSON.parse(await requestApi(connection, "GET", apiUrl(connection.url, `/v1/memory/layers/${id}`)) ?? "null");
    if (layer?.layer?.state === "draft") {
      notice(`This layer is a draft, so chats skip it. Run littledb memory layer publish ${id}.`);
    }
    if (readAttachments(result).ignoredByLive) {
      notice("The live version doesn't use memory layers yet. It runs the whole agent from the code you deployed.");
    }
  }
  return result;
}
