import { convert } from "./page-text.ts";
import { callsIn, descriptionIn, type Described } from "./describe.ts";
import { fetchOutside, textOf } from "./outside.ts";
import { hide } from "./sign-in.ts";

// Finds what an API says about itself, from whatever address the person gave.

/** In characters. The largest descriptions there are have about 10 million. */
const mostOfDescription = 30_000_000;
/** Of a page that a person would read. The assistant gets it all, so there is an end. */
const mostOfPage = 60_000;

/** Where frameworks put their description. */
const usual = ["openapi.json", "openapi.yaml", "swagger.json", "v3/api-docs", "swagger/v1/swagger.json", "api-docs", "api/openapi.json", "docs/openapi.json"];
/** How the pages of Swagger UI, Redoc, Scalar and others say where theirs is. */
const named = [/\bspec-url=["']([^"']+)["']/iu, /\b(?:data-url|specUrl|spec-url|url)["']?\s*[:=]\s*["']([^"'\s]+\.(?:json|ya?ml)[^"']*)["']/iu, /\burl["']?\s*:\s*["']([^"'\s]*(?:api-docs|openapi|swagger)[^"']*)["']/iu];

/** Any other address in a script that looks like a description, such as in a list of several. */
const listed = /(?:https?:\/)?\/[^\s"'`<>,=()]*(?:openapi|swagger|api-docs)[^\s"'`<>,=()]*/giu;

export type Docs = Described & { /** Where the description was. */ from?: string } | { page: string; cut: boolean };

/** What goes along to the app's own address, when its documentation is behind the sign-in too. */
type Sends = { headers: Record<string, string>; /** What no page may say again, because the assistant reads it. */ hidden: string[] };

/** Follows a redirect itself, because each address on the way is checked. */
async function open(url: URL, headers: Record<string, string>, hidden: string[], hops = 5): Promise<{ url: URL; ok: boolean; status: number; text: string; html: boolean; cut: boolean }> {
  const response = await fetchOutside(url, { headers: { accept: "application/json, application/yaml, text/html;q=0.9, */*;q=0.5", ...headers } });
  const to = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && to && hops > 0) {
    await response.body?.cancel();
    const next = new URL(to, url);
    return open(next, next.origin === url.origin ? headers : {}, hidden, hops - 1);
  }
  const { text: all, cut } = await textOf(response, mostOfDescription), text = hide(all, hidden);
  return { url, ok: response.ok, status: response.status, text, html: /\bhtml\b/iu.test(response.headers.get("content-type") ?? "") || /^\s*</u.test(text), cut };
}

export async function readDocs(address: URL, { headers, hidden }: Sends): Promise<Docs | { status: number }> {
  const own = (url: URL) => url.origin === address.origin ? headers : {};
  const first = await open(address, headers, hidden);
  const found = describedIn(first);
  if (found) return found;
  const places = new Set<string>();
  const add = (to: string, base: URL) => { if (URL.canParse(to, base)) places.add(new URL(to, base).href); };
  if (first.ok && first.html) {
    for (const pattern of named) { const to = pattern.exec(first.text)?.[1]; if (to) add(to, first.url); }
    // Swagger UI keeps its settings in a file beside the page.
    if (/swagger-initializer\.js/u.test(first.text)) {
      const script = await open(new URL("swagger-initializer.js", first.url), own(first.url), hidden).catch(() => undefined);
      if (script?.ok) {
        for (const pattern of named) { const to = pattern.exec(script.text)?.[1]; if (to) add(to, script.url); }
        for (const [to] of script.text.matchAll(listed)) if (URL.canParse(to, script.url) && new URL(to, script.url).origin === script.url.origin && /\.(?:json|ya?ml)$|api-docs/iu.test(to)) add(to, script.url);
      }
    }
  }
  const under = new URL(address);
  under.search = under.hash = "";
  for (const base of new Set([under.href.replace(/\/*$/u, "/"), new URL("./", under).href, new URL("/", under).href])) for (const each of usual) add(each, new URL(base));
  for (const place of places) {
    const tried = await open(new URL(place), own(new URL(place)), hidden).catch(() => undefined);
    const described = tried?.ok && describedIn(tried);
    if (described) return described;
  }
  if (!first.ok) return { status: first.status };
  const page = first.html ? convert(first.text) : first.text;
  return { page: page.slice(0, mostOfPage), cut: page.length > mostOfPage };
}

function describedIn({ ok, text, url }: { ok: boolean; text: string; url: URL }) {
  const description = ok ? descriptionIn(text) : undefined;
  return description && { ...callsIn(description, url.href), from: url.href };
}

/** The same for a text that the person gave. Without a description in it, the assistant reads it itself. */
export function readText(text: string): Docs {
  const description = descriptionIn(text);
  return description ? callsIn(description) : { page: text.slice(0, mostOfPage), cut: text.length > mostOfPage };
}
