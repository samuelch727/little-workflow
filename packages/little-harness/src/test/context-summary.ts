/** A scripted response with the required sections. */
export function structuredSummary(fact: string) {
  return [
    "## Goal", "- Continue the synthetic task.", "## Facts given", `- ${fact}`,
    "## Decisions and promises", "(none)", "## Progress", "(none)",
    "## Open questions", "(none)", "## Next steps", "(none)", "## Other context", "(none)",
  ].join("\n");
}
