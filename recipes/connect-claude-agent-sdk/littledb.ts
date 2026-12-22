import { littleDBFromEnv } from "@little-stack/littledb";

export const supportSubject = { kind: "harness", slug: "connect-claude-agent-sdk-support" } as const;

export function supportDB(env: Readonly<Record<string, string | undefined>> = process.env) {
  const setting = env.LITTLEDB_CAPTURE_CONTENT;
  const captureContent = setting === undefined ? undefined : setting === "true";
  return littleDBFromEnv({ captureContent }, env);
}
