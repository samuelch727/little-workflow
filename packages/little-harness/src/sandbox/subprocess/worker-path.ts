import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function compiledSubprocessWorkerCandidates(file: string, moduleUrl: string): string[] {
  const moduleWorkerPath = fileURLToPath(new URL(`./${file}`, moduleUrl));
  const candidates = [moduleWorkerPath];

  // Running tests against the TypeScript sources uses the already-built worker.
  const srcTail = join("src", "sandbox", "subprocess", file);
  if (moduleWorkerPath.endsWith(srcTail)) {
    candidates.push(moduleWorkerPath.slice(0, -srcTail.length) + join("dist", "sandbox", "subprocess", file));
  }
  return candidates;
}
