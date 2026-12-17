import { ShapeHashSchema, type OutputShape, type ResolveRequest, type ShapeHash } from "./contract.js";
import { normalizeShape, shapeHash } from "./output-shape.js";
import { isRecord } from "./util.js";

/** An in-memory transport fixture for the shape upload and resolve wire. */
export function createTestShapeStore() {
  const shapes = new Map<ShapeHash, OutputShape>();
  return {
    shapes,
    unknown(references: ResolveRequest["outputShapes"]): ShapeHash[] {
      const hashes = new Set<ShapeHash>();
      for (const { input, output } of Object.values(references ?? {})) {
        if (input !== undefined && !shapes.has(input)) hashes.add(input);
        if (output !== undefined && !shapes.has(output)) hashes.add(output);
      }
      return [...hashes];
    },
    route(method: string, path: string, body: unknown) {
      const prefix = "/v1/output-shapes/";
      if (method !== "PUT" || !path.startsWith(prefix)) return undefined;
      const hash = ShapeHashSchema.safeParse(path.slice(prefix.length).replace(/^sha256%3a/i, "sha256:"));
      if (!hash.success || (typeof body !== "boolean" && !isRecord(body)) || shapeHash(body) !== hash.data) {
        return { status: 400, body: { error: { code: "bad_request", message: "Invalid output shape or hash." } } };
      }
      shapes.set(hash.data, normalizeShape(body));
      return { status: 200, body: { hash: hash.data } };
    },
  };
}
