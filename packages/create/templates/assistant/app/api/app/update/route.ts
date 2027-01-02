import { newestApp } from "../../../../lib/app-update.ts";

/** The version of the phone app that fits this Pebble. */
export const GET = (request: Request) => newestApp(request);
