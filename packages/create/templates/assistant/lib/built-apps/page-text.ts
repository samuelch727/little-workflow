/** What a person would read on a page, without its layout. Good enough for a documentation. */
export function convert(html: string) {
  const text = html.replace(/<(script|style|svg|noscript|template|head)\b[\s\S]*?<\/\1\s*>/giu, " ").replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/giu, (_, code: string) => `\n\`\`\`\n${code.replace(/<[^>]*>/gu, "")}\n\`\`\`\n`)
    .replace(/<h([1-6])\b[^>]*>/giu, (_, level: string) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<li\b[^>]*>/giu, "\n- ").replace(/<\/(?:p|div|section|article|tr|ul|ol|table|h[1-6])>|<br\b[^>]*>/giu, "\n").replace(/<\/t[dh]>/giu, " | ").replace(/<[^>]*>/gu, "");
  return decode(text).replace(/[ \t]+/gu, " ").replace(/ ?\n ?/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rarr: "→" };
const decode = (text: string) => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/giu, (whole, number?: string, hex?: string, name?: string) => {
  const code = number ? Number(number) : hex ? parseInt(hex, 16) : undefined;
  return code !== undefined ? code <= 0x10ffff ? String.fromCodePoint(code) : "" : named[name!.toLowerCase()] ?? whole;
});
