import { z } from "zod";

const traced = z.object({ littledb: z.object({ traceId: z.string() }) });

/** The trace LittleDB has of this reply. An answer on this computer has none. */
export const traceOf = (reply?: { metadata?: unknown }) => traced.safeParse(reply?.metadata).data?.littledb.traceId;
