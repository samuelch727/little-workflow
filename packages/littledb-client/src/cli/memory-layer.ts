import { z } from "zod";
import { apiUrl, requestApi } from "./api.js";
import { CliError, type memoryApiConnection } from "./auth.js";

const layerId = /^msp_[A-Za-z0-9_-]+$/;
// The server's rule for a name that an app's code gives a layer. Names made in LittleDB fit it too.
const layerSlug = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const catalog = z.object({
  error: z.null().optional(),
  partial: z.literal(false).optional(),
  layers: z.array(z.object({ id: z.string().regex(layerId), slug: z.string().min(1) }))
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
});

export function checkLayer(value: string): string {
  if (layerId.test(value) || layerSlug.test(value)) return value;
  throw new CliError("Supply a layer's ID or name. Run littledb memory layers to see them.");
}

export async function resolveLayer(connection: Awaited<ReturnType<typeof memoryApiConnection>>, value: string): Promise<string> {
  if (layerId.test(value)) return value;
  const json = await requestApi(connection, "GET", apiUrl(connection.url, "/v1/memory/layers"));
  const result = catalog.safeParse(json && JSON.parse(json));
  if (!result.success) throw new CliError("LittleDB did not return a valid memory layer list.");
  const matches = result.data.layers.filter(layer => layer.slug === value);
  if (!matches.length) throw new CliError("No memory layer has that name. Run littledb memory layers to see them.");
  if (matches.length !== 1) throw new CliError("More than one memory layer has that name. Use a layer ID.");
  return matches[0]!.id;
}
