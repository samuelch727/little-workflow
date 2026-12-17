import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { CliError } from "./auth.js";

export const reviewUsage = [
  "review proposal <id> [--project <slug>]",
  "review propose <file.json> [--run <reviewRunId>] [--project <slug>]",
];

type Request = <T>(flags: Record<string, string>, method: string, path: string, body?: unknown) => Promise<T>;
type Proposal = {
  id: string;
  title?: string;
  status: string;
  brief?: { problem?: string; counts?: { label: string; failing: number; of: number }[]; risk?: string };
  review?: { summary: string; risks?: string[]; riskTitles?: string[] } | null;
  gateReport?: { verdict: string } | null;
};

function printProposal(proposal: Proposal, out: (line: string) => void) {
  const { id, title, status, brief, review, gateReport } = proposal;
  out([id, title, status].filter(Boolean).join(" · "));
  if (brief?.problem) out(`Problem: ${brief.problem}`);
  for (const { label, failing, of: total } of brief?.counts ?? []) out(`${label} ${failing} of ${total}`);
  if (brief?.risk) out(`Risk: ${brief.risk}`);
  if (gateReport) out(`Gates: ${gateReport.verdict}`);
  if (!review) return;
  out(`Review: ${review.summary}`);
  const { risks = [], riskTitles } = review;
  const titles = riskTitles?.length === risks.length ? riskTitles : undefined;
  risks.forEach((risk, i) => out(titles?.[i] ? `- ${titles[i]}: ${risk}` : `- ${risk}`));
}

async function proposalFile(path: string, run?: string) {
  let input;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new CliError("Could not read the proposal file as JSON.");
  }
  if (typeof input?.subject !== "string" || typeof input.title !== "string") {
    throw new CliError("The proposal file needs a subject and title.");
  }
  if (run && input.reviewRunId !== undefined && run !== input.reviewRunId) {
    throw new CliError("--run must match the proposal file's reviewRunId.");
  }
  return run ? { ...input, reviewRunId: run } : input;
}

export async function runReview(argv: string[], request: Request, out: (line: string) => void) {
  const usage = reviewUsage.map(line => `Usage: littledb ${line}`).join("\n");
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        project: { type: "string", multiple: true }, run: { type: "string", multiple: true },
        help: { type: "boolean" }, verbose: { type: "boolean" },
      },
    });
  } catch {
    throw new CliError(usage);
  }
  const { positionals, values } = parsed;
  if (values.help) return out(usage);
  const [action, value] = positionals;
  if (!value || positionals.length !== 2 || (action !== "proposal" && action !== "propose") ||
      (values.run && (action !== "propose" || values.run.length !== 1 || !values.run[0])) ||
      (values.project && (values.project.length !== 1 || !values.project[0]))) throw new CliError(usage);
  const flags: Record<string, string> = {};
  if (values.project?.[0]) flags.project = values.project[0];
  if (action === "proposal" && !/^[a-zA-Z0-9_-]+$/.test(value)) throw new CliError("Invalid proposal id.");
  const { proposal } = action === "proposal"
    ? await request<{ proposal: Proposal }>(flags, "GET", `/proposals/${value}`)
    : await request<{ proposal: Proposal }>(flags, "POST", "/review/proposals", await proposalFile(value, values.run?.[0]));
  printProposal(proposal, out);
}
