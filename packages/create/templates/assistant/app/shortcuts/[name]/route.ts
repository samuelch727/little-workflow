import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { shortcuts } from "../../../agents/assistant/inputs.ts";
import { assistant } from "../../../lib/brand.ts";

const names = { payments: `Payments to ${assistant}`, notifications: `Notifications to ${assistant}`, anything: `Send to ${assistant}` };

/**
 * A shortcut for an iPhone, which asks for an address when it is added. Nothing in it is secret. An iPhone takes only
 * files that a Mac has signed, so these are ready, and it calls the shortcut by the name of the file.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const wanted = (await params).name, name = shortcuts.find(each => each === wanted);
  if (!name) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(await readFile(join(/* turbopackIgnore: true */ process.cwd(), "lib", "shortcuts", `${name}.shortcut`))), {
    headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(names[name])}.shortcut`, "x-content-type-options": "nosniff" },
  });
}
