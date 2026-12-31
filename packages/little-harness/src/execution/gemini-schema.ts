import type { LanguageModelMiddleware } from "ai";

type Schema = Record<string, unknown>;
const object = (value: unknown): value is Schema => value !== null && typeof value === "object" && !Array.isArray(value);
const DEFINITIONS = ["$defs", "definitions"], NAMED = ["properties", "patternProperties", ...DEFINITIONS], DATA = ["enum", "default", "examples"];
/** Copies of a definition in each other. With five, Gemini refused a tool that had two such values. */
const LEVELS = 3;

/**
 * A tool's or an answer's schema in the form that Gemini takes. Tried with real models on 31 December 2026:
 *
 * - It ignores `const` and makes up a value. An `enum` of one value works.
 * - It refuses a definition that contains itself under `additionalProperties`, as in zod's `z.json()`, and with it the
 *   whole request. When it is free to call a tool or not, "anything" in that place is enough. When it has to call one,
 *   or to answer in a schema, "anything" makes it write nonsense. Then copies of the definition stand in each other.
 */
export function geminiSchema(schema: unknown, forced: boolean): unknown {
  if (!object(schema)) return schema;
  const definitions = new Map<string, unknown>([["#", schema]]);
  for (const key of DEFINITIONS) for (const [name, value] of Object.entries(object(schema[key]) ? schema[key] : {})) definitions.set(`#/${key}/${name}`, value);

  /** What a part refers to. With `open`, only from under `additionalProperties`. */
  const refs = (value: unknown, open = false, root = false): string[] => Array.isArray(value) ? value.flatMap(item => refs(item, open)) : !object(value) ? []
    : Object.entries(value).flatMap(([key, item]) => key === "$ref" && typeof item === "string" ? (open ? [] : [item])
      : DATA.includes(key) || root && DEFINITIONS.includes(key) ? [] : refs(item, open && key !== "additionalProperties"));
  const next = new Map([...definitions].map(([name, value]) => [name, refs(value, false, name === "#")]));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => from === to ||
    !seen.has(from) && !!seen.add(from) && (next.get(from) ?? []).some(ref => reaches(ref, to, seen));
  const refused = [...definitions].filter(([name, value]) => refs(value, true, name === "#").some(ref => reaches(ref, name))).map(([name]) => name);
  const loops = (ref: string, at: string) => refused.some(name => reaches(at, name) && reaches(name, ref)) && reaches(ref, at);

  const copies = new Map<string, unknown>();
  const copyOf = (ref: string, level: number) => {
    const name = `${ref}__${level}`;
    if (!copies.has(name)) {
      copies.set(name, undefined);
      copies.set(name, walk(definitions.get(ref), ref, level));
    }
    return name;
  };
  const walk = (value: unknown, at: string, level: number): unknown => {
    if (Array.isArray(value)) return value.map(item => walk(item, at, level));
    if (!object(value)) return value;
    if (forced && typeof value.$ref === "string" && loops(value.$ref, at)) {
      return level < LEVELS && value.$ref !== "#" ? { ...value, $ref: copyOf(value.$ref, level + 1) } : {};
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key === "const") return ["enum", [item]];
      if (DATA.includes(key)) return [key, item];
      if (key === "additionalProperties" && !forced && refs(item).some(ref => loops(ref, at))) return [key, {}];
      if (!NAMED.includes(key) || !object(item)) return [key, walk(item, at, level)];
      const defines = value === schema && DEFINITIONS.includes(key);
      return [key, Object.fromEntries(Object.entries(item).map(([name, part]) => [name, walk(part, defines ? `#/${key}/${name}` : at, level)]))];
    }));
  };
  const result = walk(schema, "#", 0) as Schema;
  for (const [name, value] of copies) {
    const [, key, ...rest] = name.split("/");
    (result[key!] as Schema)[rest.join("/")] = value;
  }
  return result;
}

/** For a Gemini model behind any provider's package: its tools and its answer in schemas that Gemini takes. */
export function geminiSchemas(model: { readonly modelId: string }): Pick<LanguageModelMiddleware, "transformParams"> {
  if (!/(?:^|\/)gemini-/u.test(model.modelId)) return {};
  return {
    transformParams: async ({ params }) => {
      const { tools, toolChoice, responseFormat: format } = params;
      const forced = toolChoice?.type === "required" || toolChoice?.type === "tool";
      return {
        ...params,
        ...(tools ? { tools: tools.map(tool => tool.type === "function" ? { ...tool, inputSchema: geminiSchema(tool.inputSchema, forced) as typeof tool.inputSchema } : tool) } : {}),
        ...(format?.type === "json" && format.schema ? { responseFormat: { ...format, schema: geminiSchema(format.schema, true) as typeof format.schema } } : {}),
      };
    },
  };
}
