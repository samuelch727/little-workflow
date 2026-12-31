/**
 * A game or a 3D scene runs in a locked frame, and nobody can look into that from outside. So a frame that the
 * assistant looks at begins with this script. After a moment it makes a picture of its page and gives it to the app.
 * It is all in one line, so that the lines of the assistant's own page keep their numbers.
 */
const script = String.raw`
const canvas = HTMLCanvasElement.prototype, context = canvas.getContext;
canvas.getContext = function (kind, options) { return context.call(this, kind, /webgl/.test(kind) ? { ...options, preserveDrawingBuffer: true } : options); };
const copyOf = element => {
  if (element.nodeType === 3) return element.cloneNode();
  if (element.nodeType !== 1 || /^(script|style|link|meta|title)$/i.test(element.localName)) return;
  const isCanvas = element instanceof HTMLCanvasElement, copy = isCanvas ? new Image() : element.cloneNode(), look = getComputedStyle(element);
  if (isCanvas) copy.src = element.toDataURL();
  copy.setAttribute("style", Array.from(look, name => name + ":" + look.getPropertyValue(name)).join(";"));
  if (!isCanvas) for (const each of element.childNodes) { const inside = copyOf(each); if (inside) copy.append(inside); }
  return copy;
};
const shoot = async () => {
  const width = innerWidth, height = innerHeight, svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"), place = document.createElementNS("http://www.w3.org/2000/svg", "foreignObject");
  for (const each of [svg, place]) { each.setAttribute("width", width); each.setAttribute("height", height); }
  place.append(copyOf(document.body)); svg.append(place);
  const picture = new Image(), paper = document.createElement("canvas");
  picture.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await picture.decode();
  paper.width = width; paper.height = height;
  paper.getContext("2d").drawImage(picture, 0, 0);
  parent.parent.postMessage({ look: "THE_NAME", picture: paper.toDataURL() }, "*");
};
addEventListener("load", () => setTimeout(() => shoot().catch(error => parent.parent.postMessage({ look: "THE_NAME", problem: String(error) }, "*")), 1500));
`;
export const watched = (html: string, name: string) => `<script>(() => {${script.replaceAll("THE_NAME", name).replaceAll("\n", " ")}})();</script>${html}`;

export type Shot = { picture?: string; problem?: string };
/** Hears of the pictures. The page in the frame can say anything too, but it can only show itself. */
export function hearShots(heard: (name: string, shot: Shot) => void) {
  const hear = ({ data }: MessageEvent<{ look?: unknown; picture?: unknown; problem?: unknown } | null>) => {
    if (typeof data?.look !== "string") return;
    heard(data.look, typeof data.picture === "string" && data.picture.startsWith("data:image/png;base64,") ? { picture: data.picture } : { problem: String(data.problem).slice(0, 200) });
  };
  addEventListener("message", hear);
  return () => removeEventListener("message", hear);
}
