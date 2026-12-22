import { littleDBFromEnv, redactStrings } from "@little-stack/littledb";

export const redact = redactStrings(text => text
  .replace(/[\w.+-]+@pebble-bikes\.example\b/gi, "[staff email]")
  .replace(/\bstaff-\d{4}\b/gi, "[staff ID]"));

export const createDB = () => littleDBFromEnv({ redact });
