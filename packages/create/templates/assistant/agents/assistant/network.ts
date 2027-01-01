import type { HarnessNetworkPolicy } from "@little-stack/harness";

/** An address that the assistant can read, such as a server of yours. */
export type Address = {
  /** What people call it. It stands in the menu of a page that reads it. */
  name: string;
  /** Where it is. Everything under this address can be read, and nothing beside it. */
  url: string;
  /** What is there, for the assistant. */
  about: string;
  /** The variable in `.env.local` with the server's key. The app sends it as a bearer token, and no model sees it. */
  key?: string;
};

/**
 * What the assistant can read on your own network, or anywhere else: with its shell, and with the functions it writes
 * for a page. Without an address here it can do neither. The README says more, under "Your own servers".
 */
export const addresses: Address[] = [
  // { name: "vLLM", url: "http://192.168.1.20:8000/", about: "Our large language model. /metrics has its numbers." },
  // { name: "SGLang", url: "http://192.168.1.20:30000/", about: "Our small language model. /metrics has its numbers." },
];

/** What a shell, or a function, can open. It can only read there: GET and HEAD, and nothing that sends or changes. */
export const network = (): HarnessNetworkPolicy => ({
  allowedUrlPrefixes: addresses.map(({ url, key }) => {
    const secret = key && process.env[key];
    return secret ? { url, transform: [{ headers: { authorization: `Bearer ${secret}` } }] } : url;
  }),
  allowedMethods: ["GET", "HEAD"],
  // An address in the list can be on your own network. Without this it can't, once the app is in production.
  denyPrivateRanges: false,
  // A server that is off should not hold up a page for long.
  timeoutMs: 10_000,
});

/** Added to what the assistant is told. */
export const addressInstructions = () => addresses.length === 0 ? `# Servers and websites

Your shell and your pages can't open any server or website. You can only read public pages yourself, with read_web_page. When someone wants a page that shows numbers from a server and keeps itself up to date, say in a sentence that it can't, and that the developer of this app can add its address in agents/assistant/network.ts. Don't build something else in its place.` : `# Servers you can read

${addresses.map(({ name, url, about }) => `- ${name}, ${url}: ${about}`).join("\n")}

Read them with curl. You can't send or change anything there. For a page that shows them and keeps itself up to date, or that tells the person when something is wrong there, read the live-pages skill.`;
