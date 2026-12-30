import { marked, type Token, type Tokens } from "marked";

// Between the text of a markdown document and what its editor shows. A block that nobody changes keeps its own text, so
// only what a person works on is written anew.

export type Mark = { type: "bold" | "italic" | "strike" | "code" | "link"; attrs?: Record<string, unknown> };
export type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[]; marks?: Mark[]; text?: string };

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", euro: "€", times: "×", deg: "°", rarr: "→", larr: "←" };
const entity = new RegExp(`&(?:#(\\d+)|#x([\\da-f]+)|(${Object.keys(entities).join("|")}));`, "giu");
const plain = (text: string) => text.replace(entity, (all, number?: string, hex?: string, name?: string) => name ? entities[name] ?? all : String.fromCodePoint(Math.min(parseInt(number ?? hex!, hex ? 16 : 10), 0x10ffff)));

function inline(tokens: Token[] = [], marks: Mark[] = []): Node[] {
  const text = (text: string, more: Mark[] = []): Node[] => text ? [{ type: "text", text, ...(marks.length || more.length) && { marks: [...marks, ...more].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type)) } }] : [];
  // `code` stands alone, as it does in the editor.
  const within = (mark: Mark, inner?: Token[]) => inline(inner, marks.some(({ type }) => type === mark.type) ? marks : [...marks, mark]);
  const nodes = tokens.flatMap((token): Node[] => {
    switch (token.type) {
      case "strong": return within({ type: "bold" }, token.tokens);
      case "em": return within({ type: "italic" }, token.tokens);
      case "del": return within({ type: "strike" }, token.tokens);
      case "codespan": return text((token as Tokens.Codespan).text, [{ type: "code" }]);
      case "link": { const { href, title } = token as Tokens.Link; return within({ type: "link", attrs: { href, ...title && { title } } }, token.tokens); }
      case "image": { const { href, title, text: alt } = token as Tokens.Image; return [{ type: "image", attrs: { src: href, alt, ...title && { title } }, ...marks.length && { marks } }]; }
      case "br": return [{ type: "hardBreak" }];
      case "html": return /^<br\s*\/?>$/iu.test(token.raw.trim()) ? [{ type: "hardBreak" }] : text(token.raw.replace(/\n/gu, " "));
      case "escape": return text((token as Tokens.Escape).text);
      case "checkbox": return [];
      default: return token.type === "text" && (token as Tokens.Text).tokens ? inline(token.tokens, marks) : text(plain(token.raw).replace(/ *\n */gu, " "));
    }
  });
  // Two texts with the same marks are one.
  return nodes.reduce<Node[]>((all, node) => {
    const last = all.at(-1);
    if (last?.text !== undefined && node.text !== undefined && JSON.stringify(last.marks) === JSON.stringify(node.marks)) last.text += node.text;
    else all.push(node);
    return all;
  }, []);
}

const paragraph = (tokens?: Token[]): Node => { const content = inline(tokens); return { type: "paragraph", ...content.length && { content } }; };
/** What the editor has no place for stays as it is written. */
const source = (text: string): Node => ({ type: "source", ...text && { content: [{ type: "text", text }] } });

function blocks(tokens: Token[]): Node[] {
  return tokens.flatMap((token): Node[] => {
    switch (token.type) {
      case "space": case "checkbox": return [];
      case "heading": { const { depth, tokens } = token as Tokens.Heading, content = inline(tokens); return [{ type: "heading", attrs: { level: depth }, ...content.length && { content } }]; }
      case "paragraph": case "text": return [paragraph((token as Tokens.Paragraph).tokens ?? [token])];
      case "blockquote": return [{ type: "blockquote", content: filled(blocks((token as Tokens.Blockquote).tokens)) }];
      case "code": { const { text, lang } = token as Tokens.Code; return [{ type: "codeBlock", attrs: { language: lang || null }, ...text && { content: [{ type: "text", text }] } }]; }
      case "hr": return [{ type: "horizontalRule" }];
      case "list": {
        const { ordered, start, items } = token as Tokens.List, tasks = items.some(({ task }) => task) && !ordered;
        return [{
          type: tasks ? "taskList" : ordered ? "orderedList" : "bulletList", ...ordered && { attrs: { start: Number(start) || 1 } },
          content: items.map(({ tokens, checked }) => {
            const content = blocks(tokens);
            if (content[0]?.type !== "paragraph") content.unshift({ type: "paragraph" });
            return { type: tasks ? "taskItem" : "listItem", ...tasks && { attrs: { checked: !!checked } }, content };
          }),
        }];
      }
      case "table": {
        const { header, rows } = token as Tokens.Table, row = (cells: Tokens.TableCell[], type: string): Node => ({ type: "tableRow", content: cells.map(({ tokens, align }) => ({ type, ...align && { attrs: { align } }, content: [paragraph(tokens)] })) });
        return [{ type: "table", content: [row(header, "tableHeader"), ...rows.map(cells => row(cells, "tableCell"))] }];
      }
      default: return [source(token.raw.trimEnd())];
    }
  });
}
const filled = (nodes: Node[]) => nodes.length ? nodes : [{ type: "paragraph" }];

/** What the editor shows for one block of the text. `links` are the lines that say where `[a link][like this]` goes. */
export function nodeOf(block: string, links = ""): Node {
  const text = block.trim();
  if (/^---\n.*:|^\[\^/u.test(text)) return source(text);
  const nodes = blocks(marked.lexer(links ? `${links}\n\n${text}` : text)).filter(({ type, content }) => type !== "source" || !links.includes(content?.[0]?.text ?? "\0"));
  return nodes.length === 1 ? nodes[0]! : source(text);
}
/** The lines of a text that say where its links go. */
export const linksIn = (text: string) => text.includes("]:") ? text.match(/^ {0,3}\[[^\]^\n][^\]\n]*\]: \S+(?: +["'(].*)?$/gmu)?.join("\n") ?? "" : "";

/** Only what markdown would read as something else gets a backslash. */
function escaped(text: string) {
  return text.replace(/\\(?=[!-/:-@[-`{-~])/gu, "\\\\").replace(/`/gu, "\\`")
    .replace(/\*/gu, (star, at: number) => /\s|^$/u.test(text[at - 1] ?? "") && /\s|^$/u.test(text[at + 1] ?? "") && at > 0 ? star : "\\*")
    .replace(/_/gu, (line, at: number, all: string) => /[\p{L}\p{N}_]/u.test(all[at - 1] ?? "") && /[\p{L}\p{N}_]/u.test(all[at + 1] ?? "") ? line : "\\_")
    .replace(/~(?=.*~)|(?<=~.*)~/gu, "\\~").replace(/\[(?=[^\]]*\][([:])/gu, "\\[").replace(entity, all => `&amp;${all.slice(1)}`);
}
const signs: Record<string, [open: string, close: string]> = { bold: ["**", "**"], italic: ["*", "*"], strike: ["~~", "~~"] };
/** Of two that are as long, the first one stands outside. */
const order = ["link", "bold", "italic", "strike", "code"];

function written(nodes: Node[] = [], lineEnd = "\\\n"): string {
  let text = "", open: Mark[] = [];
  const same = (a: Mark, b: Mark) => a.type === b.type && JSON.stringify(a.attrs ?? {}) === JSON.stringify(b.attrs ?? {});
  const sign = (mark: Mark, end: boolean) => mark.type === "link" ? end ? `](${target(mark.attrs)})` : "[" : signs[mark.type]?.[end ? 1 : 0] ?? "";
  // A space can't stand inside at the edge of a mark.
  const close = (keep: number) => { const space = /\s*$/u.exec(text)![0], closing = open.splice(keep).reverse(); if (closing.length) text = text.slice(0, text.length - space.length) + closing.map(mark => sign(mark, true)).join("") + space; };
  /** How many of the next nodes have the same mark. */
  const reach = (mark: Mark, from: number) => { let at = from; while (nodes[at]?.marks?.some(each => same(each, mark))) at++; return at; };
  for (const [at, node] of nodes.entries()) {
    const marks = node.marks ?? [], all = marks.filter(({ type }) => type !== "code");
    let keep = 0;
    while (keep < open.length && all.some(mark => same(open[keep]!, mark))) keep++;
    const outer = [...open.slice(0, keep), ...all.filter(mark => !open.slice(0, keep).some(each => same(each, mark))).sort((a, b) => reach(b, at) - reach(a, at) || order.indexOf(a.type) - order.indexOf(b.type))];
    if (!node.text?.trim() && node.type === "text") { close(keep); text += node.text; continue; }
    close(keep);
    let own = node.type === "hardBreak" ? lineEnd : node.type === "image" ? `![${String(node.attrs?.alt ?? "").replace(/([[\]])/gu, "\\$1")}](${target({ href: node.attrs?.src, title: node.attrs?.title })})`
      : marks.length !== outer.length ? code(node.text!) : escaped(node.text!);
    const opening = outer.slice(keep);
    if (opening.length) { const space = /^\s*/u.exec(own)![0]; own = space + opening.map(mark => sign(mark, false)).join("") + own.slice(space.length); open.push(...opening); }
    text += own;
  }
  close(0);
  // A link that shows its own address needs no brackets.
  return text.replace(/\[(https?:\/\/[^\]\s]+)\]\((https?:\/\/[^)\s]+)\)/gu, (all, shown: string, address: string) => shown.replace(/\\(.)/gu, "$1") === address ? address : all);
}
function code(text: string) {
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/gu) ?? []).map(({ length }) => length)) + 1), space = /^`|`$|^ .* $/u.test(text) ? " " : "";
  return fence + space + text + space + fence;
}
function target({ href, title }: Record<string, unknown> = {}) {
  const address = String(href ?? "");
  return `${/[\s()<>]/u.test(address) ? `<${address.replace(/[<>\n]/gu, encodeURIComponent)}>` : address}${title ? ` "${String(title).replace(/"/gu, '\\"')}"` : ""}`;
}
/** A line of text that would begin a list, a heading or something else. */
const begins = (text: string) => text.replace(/^( {0,3})(#{1,6}(?=\s|$)|[-+](?=\s|$)|>|~~~|=+\s*$|--+\s*$)/gmu, "$1\\$2").replace(/^( {0,3}\d+)([.)])(?=\s|$)/gmu, "$1\\$2");
const indented = (text: string, by: string) => text.replace(/\n(?=[^\n])/gu, `\n${by}`);

/** One block of the editor as markdown. Nothing for an empty one. */
export function textOf({ type, attrs = {}, content = [] }: Node): string {
  switch (type) {
    case "paragraph": return begins(written(content).trim());
    case "heading": { const text = written(content, " ").trim(); return text && `${"#".repeat(Number(attrs.level) || 1)} ${text}`; }
    case "blockquote": { const text = together(content); return text && text.split("\n").map(line => line ? `> ${line}` : ">").join("\n"); }
    case "codeBlock": { const text = content.map(({ text }) => text).join(""), fence = "`".repeat(Math.max(2, ...(text.match(/^`+/gmu) ?? []).map(({ length }) => length)) + 1); return `${fence}${attrs.language ?? ""}\n${text}\n${fence}`; }
    case "horizontalRule": return "---";
    case "source": return content.map(({ text }) => text).join("").trim();
    case "bulletList": case "orderedList": case "taskList": {
      // With something else than lists in an item, its parts have an empty line between them, and then the items too.
      const loose = content.some(({ content = [] }) => content.slice(1).some(({ type }) => !/List$/u.test(type)));
      return content.map(({ attrs: item = {}, content = [] }, at) => {
        const sign = type === "orderedList" ? `${(Number(attrs.start) || 1) + at}. ` : "- ", box = type === "taskList" ? item.checked ? "[x] " : "[ ] " : "";
        return `${sign}${box}${indented(together(content, loose ? "\n\n" : "\n"), " ".repeat(sign.length))}`.trimEnd();
      }).join(loose ? "\n\n" : "\n");
    }
    case "table": {
      const rows = content.map(({ content = [] }) => content.map(({ content = [] }) => content.map(({ content }) => written(content, "<br>")).join("<br>").trim().replace(/(?<!\\)\|/gu, "\\|")));
      const width = Math.max(...rows.map(({ length }) => length)), line = (cells: string[]) => `| ${Array.from({ length: width }, (_, at) => cells[at] ?? "").join(" | ")} |`;
      const signs = Array.from({ length: width }, (_, at) => ({ left: ":--", center: ":-:", right: "--:" })[String(content[0]?.content?.[at]?.attrs?.align)] ?? "---");
      return [line(rows[0]!), line(signs), ...rows.slice(1).map(line)].join("\n");
    }
    default: return together(content);
  }
}
const together = (nodes: Node[], between = "\n\n") => nodes.map(textOf).filter((text, at) => text || at === 0).join(between);
