// A part of a page or an interface that the person pointed at stands in front of their words, as a line of its own. The
// assistant reads the line, and the page shows it as a small card. So a message can hold several, each with its words.

export type Pointed = {
  /** The address of a page, `/pages/…`, or the id of an interface in the conversation, `#ui_…`. */
  at: string;
  /** What the page or the interface is called. */
  title: string;
  /** What the part is called on the page. */
  label: string;
  /** What the assistant has to know to find it. */
  about: string;
};

const line = /^\[(.*?)\]\((\/pages\/[\da-f-]{36}|#ui_[\da-z]+) "(.*?)"\): (.*)$/u;
const plain = (text: string, most: number) => {
  const words = text.replace(/[[\]"\s]+/gu, " ").trim();
  return words.length > most ? `${words.slice(0, most - 1).trim()}…` : words;
};

/** The person's words about a part. */
export const withPointed = ({ at, title, label, about }: Pointed, words: string) => `[${plain(label, 48)}](${at} "${plain(title, 80)}"): ${about.replace(/\s+/gu, " ")}\n\n${words}`;

/** The same, read back: the words in their order, each with the part they are about. */
export function pointedIn(text: string): { part?: Pointed; words: string }[] {
  const said: { part?: Pointed; lines: string[] }[] = [{ lines: [] }];
  for (const each of text.split("\n")) {
    const [, label, at, title, about] = line.exec(each) ?? [];
    if (at) said.push({ part: { at, title: title!, label: label!, about: about! }, lines: [] });
    else said.at(-1)!.lines.push(each);
  }
  return said.map(({ part, lines }) => ({ ...part && { part }, words: lines.join("\n").trim() })).filter(({ part, words }) => part || words);
}

/** Only what the person wrote. */
export const wordsIn = (text: string) => pointedIn(text).map(({ words }) => words).filter(Boolean).join("\n\n");
