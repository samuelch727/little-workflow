import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A file of an installed package, such as a font. It is looked for from the folder of the app upwards, as Node does. */
export function installed(file: string): Uint8Array<ArrayBuffer> | undefined {
  for (let folder = process.cwd(); ; folder = dirname(folder)) {
    const path = join(/* turbopackIgnore: true */ folder, "node_modules", file);
    if (existsSync(path)) return new Uint8Array(readFileSync(path));
    if (folder === dirname(folder)) return undefined;
  }
}
