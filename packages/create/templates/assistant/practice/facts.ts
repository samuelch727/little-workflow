const month = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
const notAnAnswer = [
  /\bPB-\d+/giu, /\b(?:City 2|Trail 5|Cargo 1|Kids 20)\b/giu, /\b\d{4}-\d{2}-\d{2}\b/gu,
  new RegExp(`\\b\\d{1,2}(?:\\s*(?:–|-|to|through|and)\\s*\\d{1,2})?\\s+${month}(?:\\s+\\d{4})?`, "giu"),
  new RegExp(`${month}\\s+\\d{1,2}(?:\\s*(?:–|-|to|through|and)\\s*\\d{1,2})?(?:,?\\s+\\d{4})?\\b`, "giu"),
];

/** The numbers a reply gives, such as 23 and 32230. Dates, order numbers and the names of bikes are left out. */
export function numbersIn(reply: string) {
  const text = notAnAnswer.reduce((rest, pattern) => rest.replace(pattern, " "), reply.replaceAll("*", ""));
  return [...text.matchAll(/\d{1,3}(?:[,.\u00a0\u202f]\d{3})+(?!\d)|\d+/gu)].map(([number]) => Number(number.replace(/\D/gu, "")));
}
