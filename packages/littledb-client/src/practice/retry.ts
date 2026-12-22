import { setTimeout } from "node:timers/promises";
import { LittleAgentError } from "../agents/client/index.js";
import { LittleDBError } from "../http.js";

export async function retryRateLimit<T>(operation: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof LittleDBError || error instanceof LittleAgentError) || error.status !== 429 ||
          error.retryAfterSeconds === undefined) throw error;
      let remaining = Math.ceil(error.retryAfterSeconds * 1000);
      if (!Number.isSafeInteger(remaining) || remaining < 0) throw error;
      while (remaining > 0) {
        const delay = Math.min(remaining, 2_147_483_647);
        await setTimeout(delay);
        remaining -= delay;
      }
    }
  }
}
