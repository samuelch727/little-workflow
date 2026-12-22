import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { CliError, safeMessage } from "./auth.js";
import { ApiError } from "./service-api.js";

const versionId = z.string().regex(/^ver_[A-Za-z0-9_-]+$/);
const versionRow = z.object({
  id: versionId,
  number: z.int().positive(),
  status: z.enum(["draft", "trial", "approved", "retired", "rejected"]),
  origin: z.enum(["sdk", "agent", "reviewer", "human", "system"]),
  createdAt: z.iso.datetime(),
  summary: z.string().nullable(),
  decisionNote: z.string().nullable(),
});
const subjectVersions = z.object({
  versions: z.array(versionRow),
  releases: z.array(z.object({
    channel: z.string(),
    liveVersionId: versionId.nullable(),
    updatedAt: z.iso.datetime(),
    trialVersionId: versionId.nullable(),
    trialWeight: z.number().min(0).max(1),
  })),
});
type Version = z.infer<typeof versionRow>;
const missingSubject = Symbol();

const originLabel: Record<Version["origin"], string> = {
  sdk: "from code",
  agent: "made by an agent",
  reviewer: "made by LittleDB",
  human: "made by a person",
  system: "made by LittleDB",
};
const share = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const utcMinute = (timestamp: string) => `${timestamp.slice(0, 16).replace("T", " ")} UTC`;

function shortNote(version: Version, keys: readonly string[]): string {
  for (const note of [version.summary, version.decisionNote]) {
    const line = safeMessage(stripVTControlCharacters(note ?? ""), keys)
      .replace(/\b(?:(?:ver|sub|prj)_[A-Za-z0-9_-]+|[a-z]+_[0-9abcdefghjkmnpqrstvwxyz]{26})\b/g, "[redacted]")
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
    if (line) {
      const characters = Array.from(line);
      return ` — ${characters.length > 160 ? `${characters.slice(0, 159).join("")}…` : line}`;
    }
  }
  return "";
}

export async function showSubjectVersions(
  command: "status" | "versions",
  name: string,
  read: (path: string) => Promise<unknown>,
  keys: readonly string[],
  out: (line: string) => void,
) {
  const path = `/subjects/${encodeURIComponent(`harness:${name}`)}`;
  const response = await read(path).catch((error: unknown) => {
    // Project lookup can also return 404, and should keep its usual error message.
    if (error instanceof ApiError && error.status === 404 &&
        /^LittleDB 404: (?:Harness or workflow|Subject) not found\.?$/i.test(error.message)) return missingSubject;
    throw error;
  });
  const none = command === "status" ? "  prompt: none yet" : "  none yet";
  if (command === "versions") out("LittleDB versions");
  if (response === missingSubject) return out(none);
  const parsed = subjectVersions.safeParse(response);
  if (!parsed.success) throw new CliError("LittleDB returned invalid subject versions.");
  const { versions, releases } = parsed.data;
  const production = releases.find((release) => release.channel === "production");

  if (command === "versions") {
    if (versions.length === 0) return out(none);
    for (const version of versions.sort((a, b) => b.number - a.number)) {
      const live = version.id === production?.liveVersionId ? " [live]" : "";
      const trial = production && version.id === production.trialVersionId ? ` [trial ${share.format(production.trialWeight)}]` : "";
      out(`  v${version.number}  ${version.status}  ${originLabel[version.origin]}  ${utcMinute(version.createdAt)}${live}${trial}${shortNote(version, keys)}`);
    }
    return;
  }

  // The subject read caps its history, so a long-lived production version may be older.
  const getVersion = async (id: string) => {
    const recent = versions.find((version) => version.id === id);
    if (recent) return recent;
    const detail = z.object({ version: versionRow.safeExtend({ id: z.literal(id) }) })
      .safeParse(await read(`${path}/versions/${encodeURIComponent(id)}`));
    if (!detail.success) throw new CliError("LittleDB returned an invalid release version.");
    return detail.data.version;
  };
  if (production?.liveVersionId) {
    const live = await getVersion(production.liveVersionId);
    out(`  prompt: LittleDB v${live.number}, ${originLabel[live.origin]}, live since ${utcMinute(production.updatedAt)}${shortNote(live, keys)}`);
  } else {
    out(versions.length ? "  prompt: none live on production" : none);
  }
  if (production?.trialVersionId) {
    const trial = await getVersion(production.trialVersionId);
    out(`  trial: LittleDB v${trial.number}, ${share.format(production.trialWeight)} of traffic`);
  }
}
