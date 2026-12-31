import { DEFAULT_COLOR_MAP, parseTheme, type RunProps } from "@pptx-editor.dev/core/cascade";
import { installDrawingRenderers, lowerDrawingTextBody, type DrawingRenderers } from "@docx-editor.dev/core/store";
import { chartShapes, type ChartElement, type ChartShape } from "./slides-charts";

// The Word editor leaves charts empty too. This gives it the drawing of a chart that `slides-charts.ts` makes.

type WordChart = NonNullable<DrawingRenderers["chart"]>;
type Node = Parameters<typeof lowerDrawingTextBody>[0];
type Projection = NonNullable<ReturnType<WordChart>>;
type Part = NonNullable<Projection["vectorShape"]>["components"][number];
type Words = NonNullable<Projection["groupTextboxes"]>[number];
type Point = Part["subpathsEmu"][number][number];

const drawingNames = "http://schemas.openxmlformats.org/drawingml/2006/main";
/** The same piece of the file, as the slides package reads it. */
const asElement = (node: Node): ChartElement => ({
  type: "element", kind: "generic", id: node.id, ns: node.namespaceUri, local: node.localName, attrs: node.attributes.map(({ namespaceUri, localName, value }) => ({ ns: namespaceUri, local: localName, value })),
  children: node.children.map(each => "children" in each ? asElement(each) : { type: "text", value: each.value }),
}) as unknown as ChartElement;
const chartIn = (node: Node): Node | undefined => node.localName === "chart" && node.namespaceUri.endsWith("/chart") ? node : node.children.flatMap(each => "children" in each ? chartIn(each) ?? [] : [])[0];
const two = (value: number) => Math.round(value).toString(16).padStart(2, "0");
const inkOf = (fill: ChartShape["fill"]) => fill.type === "solid" ? { hex: [fill.color.r, fill.color.g, fill.color.b].map(two).join("").toUpperCase(), alpha: fill.color.a } : { hex: null, alpha: 1 };

/** Word wants the points of a path, and at the start of a curve where it bends. */
function partOf({ geometry, fill, line }: ChartShape): Part | undefined {
  if (geometry.kind !== "paths") return;
  const paths: Point[][] = [], closed: boolean[] = [];
  for (const { commands } of geometry.paths) for (const command of commands) {
    const path = paths.at(-1);
    if (command.op === "M") { paths.push([{ x: command.x, y: command.y }]); closed.push(false); }
    else if (command.op === "Z") closed[closed.length - 1] = true;
    else if (path && command.op === "L") path.push({ x: command.x, y: command.y });
    else if (path && command.op === "C") {
      const { x1, y1, x2, y2, x, y } = command, from = path.at(-1)!;
      path[path.length - 1] = { ...from, cubicTo: { steps: 4, x1, y1, x2, y2 } };
      for (const part of [0.25, 0.5, 0.75]) { const rest = 1 - part, along = (a: number, b: number, c: number, d: number) => rest ** 3 * a + 3 * rest ** 2 * part * b + 3 * rest * part ** 2 * c + part ** 3 * d; path.push({ x: along(from.x, x1, x2, x), y: along(from.y, y1, y2, y) }); }
      path.push({ x, y });
    }
  }
  const inside = inkOf(fill), edge = line ? inkOf(line.fill) : { hex: null, alpha: 1 };
  return { subpathsEmu: paths, subpathsClosed: closed, fillHex: inside.hex, fillAlpha: inside.alpha, strokeHex: edge.hex, strokeAlpha: edge.alpha, strokeWidthEmu: line?.width ?? 0, strokeCap: "round", strokeJoin: "round", ...line && line.dash !== "solid" && { strokeDash: /dot/iu.test(line.dash) ? [1, 2] : [4, 3] } };
}

function wordsOf({ nodeId, text, xfrm: { x, y, cx, cy } }: ChartShape, partName: string): Words | undefined {
  if (!text) return;
  let count = 0;
  const side = text.paragraphs[0]?.align ?? "ctr", ahead = side === "ctr" ? 0.25 : side === "r" ? 0.5 : 0;
  const node = (localName: string, attributes: Record<string, string> = {}, children: unknown[] = []) => ({ kind: "generic", id: `${nodeId}.${count++}`, namespaceUri: drawingNames, localName, prefix: "a", namespaceBindings: [], attributes: Object.entries(attributes).map(([localName, value]) => ({ kind: "genericExtension", namespaceUri: "", localName, value })), children }) as unknown as Node;
  const turned = text.body.vert === "vert270", look = ({ size, bold, italic, latin, fill }: RunProps) => node("rPr", { sz: String(size), b: bold ? "1" : "0", i: italic ? "1" : "0" }, [node("solidFill", {}, [node("srgbClr", { val: inkOf(fill).hex ?? "000000" })]), node("latin", { typeface: latin })]);
  const body = node("txBody", {}, [node("bodyPr", { lIns: "0", tIns: "0", rIns: "0", bIns: "0", anchor: "ctr", wrap: "none" }), ...text.paragraphs.map(({ align, runs }) => node("p", {}, [node("pPr", { algn: align }), ...runs.flatMap(run => "text" in run ? [node("r", {}, [look(run.props), node("t", {}, [{ kind: "textValue", id: `${nodeId}.${count++}`, value: run.text }])])] : [])]))]);
  const lowered = lowerDrawingTextBody(body, partName, { fontSlot: "minor", color: null });
  if (typeof lowered === "string") return;
  return {
    // Word breaks a line that is a little too long for its box, so each box has half more room, away from where its words stand.
    memberNodeId: nodeId, rotationDegrees: turned ? 270 : 0, frameEmu: turned ? { x: x + (cx - cy) / 2, y: y + (cy - cx) / 2, cx: cy, cy: cx } : { x: x - ahead * cx, y, cx: 1.5 * cx, cy },
    story: { contentNodeId: lowered.content.id, content: lowered.content, insetsEmu: lowered.insetsEmu, verticalAnchor: "center", autofit: "none", fillHex: null, strokeHex: null, strokeWidthEmu: 0, drawingText: true, chromeByVector: true },
  };
}

const slots = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"];
const draw: WordChart = (anchor, { cx, cy }, { resolveChartPart, resolveSchemeColor }) => {
  const chart = chartIn(anchor), part = chart && resolveChartPart?.(chart);
  if (!part) return null;
  const scheme = new Map(slots.flatMap(name => { const hex = resolveSchemeColor?.(name)?.replace("#", ""); return hex ? [[name, { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: 1 }] as const] : []; }));
  const theme = parseTheme(undefined), { major, minor } = part.themeFaces, face = (fonts: typeof theme.minorFont, latin: string | null) => latin ? { ...fonts, latin } : fonts;
  const shapes = chartShapes({ frame: { nodeId: anchor.id, partName: part.partName, layer: "slide", xfrm: { x: 0, y: 0, cx, cy, rot: 0, flipH: false, flipV: false } }, chart: { partName: part.partName, chartSpace: asElement(part.chartSpace), colors: { scheme: new Map([...theme.colors, ...scheme]), colorMap: DEFAULT_COLOR_MAP }, theme: { ...theme, majorFont: face(theme.majorFont, major), minorFont: face(theme.minorFont, minor) } } });
  if (!shapes) return null;
  const components = shapes.flatMap(shape => partOf(shape) ?? []), only = components.length === 1 ? components[0]! : undefined;
  return {
    vectorShape: components.length ? { extentEmu: { cx, cy }, subpathsEmu: components.flatMap(({ subpathsEmu }) => subpathsEmu), fillHex: only?.fillHex ?? null, strokeHex: only?.strokeHex ?? null, strokeWidthEmu: only?.strokeWidthEmu ?? 0, components } : null,
    groupTextboxes: shapes.flatMap(shape => wordsOf(shape, part.partName) ?? []),
  };
};

/** Once for the whole app, before a document is opened. */
export const drawWordCharts = () => installDrawingRenderers({ chart: draw });
