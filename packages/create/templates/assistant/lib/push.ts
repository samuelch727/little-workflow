import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { appSecret } from "./auth.ts";

// Sends a notification to a browser that a person allowed it for. The browser says where: at a service of its maker. This
// app calls that service, so it needs a way out to the internet and no way in. The service can't read the words, because
// they are encrypted for the one browser (RFC 8291), and it knows that they come from this app by a signature (RFC 8292).

/** Where a browser can be told something, and the two keys that it made for that. */
export type Subscription = { endpoint: string; p256dh: string; auth: string };

/** The browser names the service, and a person could name another address. So this app calls only these: of Chrome and Android, Apple, Firefox and Edge. */
export const pushServices = [/^https:\/\/fcm\.googleapis\.com\//u, /^https:\/\/[\w.-]+\.push\.apple\.com\//u, /^https:\/\/[\w.-]+\.push\.services\.mozilla\.com\//u, /^https:\/\/[\w.-]+\.notify\.windows\.com\//u];

const bytes = (text: string) => Buffer.from(text, "base64url");
const derive = (secret: Buffer, salt: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", secret, salt, info, length));

/** This app's own pair of keys. It comes from the secret that signs the cookies, so there is nothing more to keep. */
function appKeys() {
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(derive(Buffer.from(appSecret()), Buffer.alloc(0), "web push", 32));
  const open = pair.getPublicKey();
  const [x, y] = [open.subarray(1, 33), open.subarray(33)].map(part => part.toString("base64url"));
  return { open: open.toString("base64url"), secret: createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x, y, d: pair.getPrivateKey("base64url") } }) };
}

/** A browser needs this to allow notifications, and takes them only from whoever has the other half. */
export const publicKey = () => appKeys().open;

function newKeys() {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  return pair;
}

/** `salt` and `own` are new each time. */
export function encrypt(text: string, { p256dh, auth }: Pick<Subscription, "p256dh" | "auth">, salt = randomBytes(16), own = newKeys()) {
  const from = own.getPublicKey();
  const shared = derive(own.computeSecret(bytes(p256dh)), bytes(auth), Buffer.concat([Buffer.from("WebPush: info\0"), bytes(p256dh), from]), 32);
  const cipher = createCipheriv("aes-128-gcm", derive(shared, salt, "Content-Encoding: aes128gcm\0", 16), derive(shared, salt, "Content-Encoding: nonce\0", 12));
  const size = Buffer.alloc(5);
  size.writeUInt32BE(4096);
  size.writeUInt8(from.length, 4);
  // The 2 says that this is the last part. There is only one.
  return Buffer.concat([salt, size, from, cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/** Says who sends it, to one service and for some hours. `site` is where the service finds whoever runs this app. */
function signature(service: string, site: string) {
  const { open, secret } = appKeys();
  const claim = [{ typ: "JWT", alg: "ES256" }, { aud: service, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: site }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `vapid t=${claim}.${sign("sha256", Buffer.from(claim), { key: secret, dsaEncoding: "ieee-p1363" }).toString("base64url")}, k=${open}`;
}

export type Notification = { title: string; body: string; /** What opens with a press on it. */ navigate: string; icon: string };

/** False when the browser doesn't want any more, or is gone. */
export async function push(to: Subscription, { title, ...notification }: Notification) {
  // Safari shows this form by itself (https://webkit.org/blog/16535/meet-declarative-web-push/). In the other browsers `public/page-worker.js` reads it.
  const message = JSON.stringify({ web_push: 8030, notification: { title: short(title, 200), ...notification, body: short(notification.body, 2000) } });
  const { origin } = new URL(notification.navigate);
  const response = await fetch(to.endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000), body: encrypt(message, to),
    headers: {
      // An address on this computer says nothing to the service, and Apple refuses one.
      authorization: signature(new URL(to.endpoint).origin, origin.startsWith("https:") ? origin : "https://little-stack.dev"),
      "content-encoding": "aes128gcm", "content-type": "application/notification+json",
      // A device that is off gets it when it is on again, for a day.
      ttl: "86400", urgency: "high",
    },
  });
  if (response.status === 404 || response.status === 410) return false;
  if (!response.ok) throw new Error(`${new URL(to.endpoint).host} answered ${response.status}. ${(await response.text()).slice(0, 300)}`);
  return true;
}

/** As it is sent. A letter can have four bytes, and JSON writes a new line or a quotation mark with two. */
const size = (text: string) => Buffer.byteLength(JSON.stringify(text));

/** The services take 4096 bytes in all. */
function short(text: string, most: number) {
  if (size(text) <= most) return text;
  let kept = "";
  for (const letter of text) {
    if (size(kept + letter) > most - 3) break;
    kept += letter;
  }
  return `${kept}…`;
}
