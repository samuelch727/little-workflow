import { parse } from "yaml";
import { titleFrom } from "../../agents/assistant/app-words.ts";
import type { Input, Place, Places } from "../../agents/assistant/built-apps.ts";

// Reads the description that an API has of itself: OpenAPI 3 or Swagger 2, in JSON or YAML.

/** A call as `built_call` keeps it, before anybody picked it. */
export type Call = { name: string; title: string; about: string; method: string; path: string; input: Input; places: Places; asks: boolean };
export type Described = { title?: string; /** Where its calls stand under. */ url?: string; calls: Call[]; /** What it says about signing in, for the assistant. */ signIn?: unknown };

type Json = Record<string, any>;
const isJson = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** The description in a text, or undefined when it is something else, such as a page. */
export function descriptionIn(text: string): Json | undefined {
  if (!/["']?\b(?:openapi|swagger)["']?\s*:/u.test(text.slice(0, 100_000))) return undefined;
  try {
    const found: unknown = /^\s*\{/u.test(text) ? JSON.parse(text) : parse(text, { maxAliasCount: 1000 });
    return isJson(found) && (found.openapi || found.swagger) && isJson(found.paths) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** "lookUpStock" and "look-up stock" are look_up_stock. */
export const nameFrom = (text: string) => text.replace(/([a-z\d])([A-Z])/gu, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2").normalize("NFKD").toLowerCase()
  .replace(/[^a-z0-9]+/gu, "_").replace(/^[_\d]+|_+$/gu, "").slice(0, 60).replace(/_+$/u, "");
/** Two calls never have the same name. */
export function freeName(name: string, taken: { has(name: string): boolean }) {
  for (let count = 1; ; count++) {
    const free = count === 1 ? name : `${name}_${count}`;
    if (!taken.has(free)) return free;
  }
}

const methods = ["get", "post", "put", "patch", "delete"];
export const onlyReads = (method: string) => method === "GET" || method === "HEAD";
/** In characters. A description can have whole pages in it. */
const short = (text: unknown, most: number) => typeof text !== "string" ? "" : (text => text.length > most ? `${text.slice(0, most).trimEnd()}…` : text)(text.replace(/\s+/gu, " ").trim());

/** Every call in a description. `at` is where it was read, because the address of the API can stand there as "/v2". */
export function callsIn(description: Json, at?: string): Described {
  const calls: Call[] = [], names = new Set<string>();
  const look = reader(description);
  for (const [path, item] of Object.entries(description.paths as Json)) {
    const shared = look(item);
    for (const method of methods) {
      const call = look(shared[method]);
      if (!isJson(shared[method]) || call.deprecated) continue;
      const summary = short(call.summary, 80).replace(/\.$/u, "");
      const name = freeName(nameFrom(call.operationId ?? "") || nameFrom(summary) || nameFrom(`${method} ${path.replace(/\{(\w+)\}/gu, "by $1")}`) || method, names);
      names.add(name);
      const about = [summary, short(call.description, 400)].filter((text, index, all) => text && all.indexOf(text) === index).join(". ");
      calls.push({
        name, title: titleFrom(name), about, method: method.toUpperCase(), path, asks: !onlyReads(method.toUpperCase()),
        ...inputOf(look, [...shared.parameters ?? [], ...call.parameters ?? []].map(look), call),
      });
    }
  }
  const { securitySchemes } = description.components ?? {};
  const signIn = securitySchemes ?? description.securityDefinitions;
  return { title: short(description.info?.title, 60) || undefined, url: addressIn(description, at), calls, ...isJson(signIn) && { signIn: Object.fromEntries(Object.entries(signIn).map(([name, each]) => [name, wayIn(look(each))])) } };
}

function addressIn({ servers, host, basePath = "", schemes }: Json, at?: string) {
  const [first] = Array.isArray(servers) ? servers : [];
  const named = host ? `${schemes?.includes("http") && !schemes.includes("https") ? "http" : "https"}://${host}${basePath}` : basePath || undefined;
  const url = first?.url ? String(first.url).replace(/\{(\w+)\}/gu, (_, name) => first.variables?.[name]?.default ?? "") : named;
  return URL.canParse(url ?? "/", at) ? new URL(url ?? "/", at).href : undefined;
}

/** One way to sign in, as the description has it. */
const wayIn = ({ type, description, in: where, name, scheme, bearerFormat, openIdConnectUrl, flows, flow, authorizationUrl, tokenUrl }: Json) =>
  ({ type, ...description && { description: short(description, 300) }, in: where, name, scheme, bearerFormat, openIdConnectUrl, flows, flow, authorizationUrl, tokenUrl });

/** Follows `$ref`, which names another place in the same description. */
function reader(description: Json) {
  return (value: unknown): Json => {
    let found = value;
    for (let steps = 0; isJson(found) && typeof found.$ref === "string" && steps < 20; steps++) {
      found = found.$ref.startsWith("#/") ? found.$ref.slice(2).split("/").reduce<unknown>((at, key) => isJson(at) || Array.isArray(at) ? (at as Json)[decodeURIComponent(key).replaceAll("~1", "/").replaceAll("~0", "~")] : undefined, description) : undefined;
    }
    return isJson(found) ? found : {};
  };
}
type Look = ReturnType<typeof reader>;

/** The parameters and the body of a call as one object, which is easier to fill in. */
function inputOf(look: Look, parameters: Json[], call: Json): { input: Input; places: Places } {
  const properties: Input["properties"] = {}, places: Places = {}, required: string[] = [];
  const add = (name: string, schema: Json, place: Place, needed: unknown) => {
    // A path and a body can both have an "id".
    const key = freeName(name, { has: each => each in properties });
    properties[key] = schema;
    places[key] = key === name ? place : { ...place, name };
    if (needed) required.push(key);
  };
  let body = look(call.requestBody);
  // One on the path counts for all its methods, until a method has its own.
  const last = new Map(parameters.map(each => [`${each.in} ${each.name}`, each]));
  for (const { in: where, name, schema, description, required: needed, style, explode, ...rest } of last.values()) {
    if (where === "body") body = { content: { "application/json": { schema } }, required: needed };
    // A cookie is for browsers, and what signs in comes from `sends`.
    if (!["path", "query", "header", "formData"].includes(where) || typeof name !== "string" || where === "header" && /^(?:authorization|content-type|accept)$/iu.test(name)) continue;
    const { description: about, ...kind } = lean(look, schema ?? { type: rest.type, enum: rest.enum, format: rest.format, items: rest.items, default: rest.default }, 4);
    const text = short(description, 200) || about;
    const commas = kind.type === "array" && (explode === false || style === "simple" || rest.collectionFormat === "csv");
    add(name, { ...kind, ...text && { description: text } }, { in: where === "formData" ? "form" : where, ...commas && { commas } }, needed || where === "path");
  }
  const content: Json = isJson(body.content) ? body.content : {};
  const type = Object.keys(content).find(type => /\bjson\b/iu.test(type)) ?? Object.keys(content).find(type => /form/iu.test(type));
  if (type) {
    const schema = lean(look, content[type].schema ?? {}, 5);
    const where = /form/iu.test(type) ? "form" as const : "body" as const;
    if (isJson(schema.properties) && Object.keys(schema.properties).length) {
      for (const [name, each] of Object.entries(schema.properties)) add(name, each as Json, { in: where }, schema.required?.includes(name) && body.required !== false);
    } else add("body", schema, { in: "whole" }, body.required);
  }
  return { input: { type: "object", properties, ...required.length && { required } }, places };
}

const kept = ["type", "format", "enum", "const", "default", "minimum", "maximum", "minLength", "maxLength", "pattern", "minItems", "maxItems", "nullable"];

/**
 * A schema with what a model needs of it, and nothing behind a `$ref`. Below `deep` there is only what kind it is, and
 * so there is of one that is inside itself.
 */
function lean(look: Look, value: unknown, deep: number, around: Json[] = []): Json {
  const schema = look(value), { allOf, properties, items, required } = schema;
  const about = short(schema.description, 200);
  const result: Json = { ...Object.fromEntries(kept.filter(key => schema[key] !== undefined).map(key => [key, schema[key]])), ...about && { description: about } };
  if (deep === 0 || around.includes(schema)) return result;
  const within = (each: unknown, less = 1) => lean(look, each, deep - less, [...around, schema]);
  if (Array.isArray(allOf)) {
    for (const part of allOf.map(each => within(each, 0))) {
      result.properties = { ...result.properties, ...part.properties };
      result.required = [...result.required ?? [], ...part.required ?? []];
      for (const key of ["type", "description", "enum"]) result[key] ??= part[key];
    }
    if (!Object.keys(result.properties).length) delete result.properties;
  }
  for (const key of ["anyOf", "oneOf"]) if (Array.isArray(schema[key])) result[key] = schema[key].map((each: unknown) => within(each));
  if (isJson(properties)) {
    result.type ??= "object";
    result.properties = { ...result.properties, ...Object.fromEntries(Object.entries(properties).filter(([, each]) => !look(each).readOnly).map(([name, each]) => [name, within(each)])) };
  }
  if (items) result.items = within(items);
  const needed = [...new Set([...result.required ?? [], ...Array.isArray(required) ? required : []])].filter(name => !result.properties || name in result.properties);
  if (needed.length) result.required = needed;
  else delete result.required;
  return result;
}
