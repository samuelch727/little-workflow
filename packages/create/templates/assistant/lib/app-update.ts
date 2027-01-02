import { installed } from "./office/installed.ts";

/** One version of the phone app, in a few copies that only differ in their id. Whoever made it has signed each. */
type Update = { release: string; copies: { id: string; body: string; signature: string }[] };

/**
 * The phone app is in a package, so each Pebble hands out the version that came with it. The app checks the signature, and
 * with it every file. So this server can only pass them on, and nobody needs to sign in for them.
 */
const made = "@little-stack/pebble-app";

/** What to answer when the app looks for its version: https://docs.expo.dev/technical-specs/expo-updates-1/ */
export function newestApp({ url, headers }: Request, from = made) {
  const answer = { "expo-protocol-version": "1", "expo-sfv-version": "0", "cache-control": "private, max-age=0" };
  const nothing = (more?: Record<string, string>) => new Response(null, { status: 204, headers: { ...answer, ...more } });
  const list = installed(`${from}/updates.json`);
  const updates = new Map<string, Update>(list ? Object.entries(JSON.parse(new TextDecoder().decode(list))) : []);
  // An app that was built with other native parts can't run this one. It asks for the number that it has.
  const update = updates.get(`${headers.get("expo-platform")}-${headers.get("expo-runtime-version")}`);
  if (!update) return nothing();
  // The app can't take the same id from two companies, so it asks each of them for another copy.
  const { release, copies } = update, { id, body, signature } = copies[Number(new URL(url).searchParams.get("copy")) % copies.length] ?? copies[0]!;
  // It didn't start on this device. Without the name of a release, the app stays with the last one that did.
  if (headers.get("expo-recent-failed-update-ids")?.toLowerCase().includes(id)) return nothing({ "expo-manifest-filters": 'any="1"' });
  const edge = `part-${crypto.randomUUID()}`;
  const part = [`--${edge}`, 'content-disposition: form-data; name="manifest"', "content-type: application/json; charset=utf-8", `expo-signature: sig="${signature}", keyid="main", alg="rsa-v1_5-sha256"`, "", body, `--${edge}--`, ""].join("\r\n");
  // An app with another release takes this one, also when it is older. So it goes back when Pebble does.
  return new Response(part, { headers: { ...answer, "content-type": `multipart/mixed; boundary=${edge}`, "expo-manifest-filters": `release="${release}"` } });
}

/** One of its files, by its SHA-256. */
export function fileOfApp(hash: string, from = made) {
  const file = /^[\w-]{43}$/u.test(hash) ? installed(`${from}/files/${hash}`) : undefined;
  if (!file) return new Response("There is no such file.", { status: 404 });
  // The app only goes by the hash. The type is for Next.js, which packs a script on its way, and so the 9 MB become 4.
  return new Response(file, { headers: { "content-type": "application/javascript", "cache-control": "public, max-age=31536000, immutable" } });
}
