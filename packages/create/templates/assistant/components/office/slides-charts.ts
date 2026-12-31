import { resolveRunProps, syntheticElement, type RunProps } from "@pptx-editor.dev/core/cascade";
import { installDrawingRenderers, type ChartRenderer, type ChartRenderInput } from "@pptx-editor.dev/core/layout";

// The slides editor leaves charts empty. This draws the usual ones from the numbers that a deck keeps with them:
// columns, bars, lines, areas, points, pies and rings, alone or on top of each other.

type Drawn = NonNullable<ReturnType<ChartRenderer>>[number];
type Shape = Extract<Drawn, { kind: "shape" | "connector" }>;
type Paths = Extract<Shape["geometry"], { kind: "paths" }>["paths"];
type Command = Paths[number]["commands"][number];
type Fill = Shape["fill"];
type Element = ChartRenderInput["chart"]["chartSpace"];
type Box = { x: number; y: number; width: number; height: number };

const point = 12700;
const kids = (parent: Element | undefined, ...names: string[]) => (parent?.children ?? []).filter((each): each is Element => each.type === "element" && names.includes(each.local));
const kid = (parent: Element | undefined, ...path: string[]) => path.reduce<Element | undefined>((at, name) => kids(at, name)[0], parent);
const attribute = (element: Element | undefined, name = "val") => element?.attrs.find(({ local }) => local === name)?.value;
const isOn = (element: Element | undefined) => element !== undefined && !/^(?:0|false)$/u.test(attribute(element) ?? "1");
const textIn = (element: Element | undefined): string => (element?.children ?? []).map(each => each.type === "text" ? each.value : textIn(each)).join("");

/** The words or numbers of a series, as the deck last knew them. */
function valuesIn(from: Element | undefined) {
  const cache = kids(from, "strRef", "numRef").map(ref => kid(ref, ref.local === "strRef" ? "strCache" : "numCache"))[0] ?? kids(from, "strLit", "numLit")[0] ?? kid(from, "multiLvlStrRef", "multiLvlStrCache", "lvl");
  const values: string[] = [];
  for (const each of kids(cache, "pt")) values[Number(attribute(each, "idx"))] = textIn(kid(each, "v"));
  return { values: Array.from(values, value => value ?? ""), format: textIn(kid(cache, "formatCode")) || "General" };
}
const numbersIn = (from: Element | undefined) => valuesIn(from).values.map(value => value === "" || !Number.isFinite(Number(value)) ? undefined : Number(value));

/** A number the way the deck wants to show it. It knows the formats that charts mostly have. */
export function shownNumber(value: number, format = "General"): string {
  const [plus = "General", minus] = format.split(";"), code = (value < 0 && minus ? minus : plus).replace(/\[[^\]]*\]/gu, "");
  if (/[ymd]/iu.test(code.replace(/"[^"]*"|\\./gu, "")) && !/[#0]/u.test(code)) return new Date(Math.round((value - 25569) * 86400000)).toLocaleDateString(undefined, { timeZone: "UTC", ...code.includes("y") && { year: "numeric" }, month: /mmm/iu.test(code) ? "short" : "numeric", ...code.includes("d") && { day: "numeric" } });
  const digits = /[#0?,]+(?:\.([#0?]+))?/u.exec(code);
  if (!digits) return String(Number(value.toPrecision(10)));
  const percent = code.includes("%"), thousands = /(,+)(?=\.|$|[^#0?,])/u.exec(digits[0])?.[1]!.length ?? 0, decimals = digits[1] ?? "";
  const shown = Math.abs(value * (percent ? 100 : 1) / 1000 ** thousands).toLocaleString("en-US", { useGrouping: /[#0],[#0]/u.test(digits[0]), minimumFractionDigits: decimals.replace(/[^0]/gu, "").length, maximumFractionDigits: decimals.length });
  const around = (part: string) => part.replace(/"([^"]*)"|\\(.)|_.|\*./gu, "$1$2");
  return `${value < 0 && !(minus && plus !== code) ? "-" : ""}${around(code.slice(0, digits.index))}${shown}${around(code.slice(digits.index + digits[0].length))}`;
}

/** Round steps from the smallest to the largest value. */
export function steps(low: number, high: number, about: number) {
  if (low === high) high = low + 1;
  const rough = (high - low) / Math.max(2, about), power = 10 ** Math.floor(Math.log10(rough)), step = [1, 2, 5, 10].find(each => each * power >= rough)! * power;
  const first = Math.floor(low / step + 1e-9), last = Math.ceil(high / step - 1e-9);
  return Array.from({ length: last - first + 1 }, (_, at) => Number(((first + at) * step).toPrecision(12)));
}

const isWide = (letter: string) => /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/u.test(letter);
const widthOf = (text: string, { size }: RunProps) => [...text].reduce((sum, letter) => sum + (isWide(letter) ? 1 : 0.54), 0) * size / 100 * point;

class Drawing {
  readonly shapes: Shape[] = [];
  readonly #input: ChartRenderInput;
  constructor(input: ChartRenderInput) { this.#input = input; }

  /** How letters look, from what the chart says about them. */
  letters(size: number, ...from: (Element | undefined)[]): RunProps {
    const { colors, theme } = this.#input.chart, base = syntheticElement("defRPr", { sz: String(size) }, [syntheticElement("solidFill", {}, [syntheticElement("schemeClr", { val: "tx1" })]), syntheticElement("latin", { typeface: "+mn-lt" }), syntheticElement("ea", { typeface: "+mn-ea" })]);
    return resolveRunProps([base, ...from.map(each => kid(each, "p", "pPr", "defRPr") ?? kid(each, "p", "r", "rPr")).filter(each => each !== undefined)], colors, theme, undefined);
  }
  /** The fill that `spPr` or a line in it has. */
  fill(from: Element | undefined): Fill | undefined {
    const fill = kids(from, "solidFill", "noFill", "gradFill")[0];
    if (!fill) return;
    if (fill.local === "noFill") return { type: "none" };
    const { colors, theme } = this.#input.chart, solid = fill.local === "solidFill" ? fill : syntheticElement("solidFill", {}, (kid(fill, "gsLst", "gs")?.children ?? []).filter(each => each.type === "element"));
    return resolveRunProps([syntheticElement("rPr", {}, [solid])], colors, theme, undefined).fill;
  }
  /** One of the six colors of the deck. After that they come again, darker. */
  accent(at: number): Fill {
    const color = this.#input.chart.colors.scheme.get(`accent${at % 6 + 1}`) ?? { r: 91, g: 141, b: 184, a: 1 }, darker = 0.7 ** Math.floor(at / 6);
    return { type: "solid", color: { ...color, r: Math.round(color.r * darker), g: Math.round(color.g * darker), b: Math.round(color.b * darker) } };
  }
  #add(name: string, box: Box, more: Pick<Shape, "geometry" | "fill"> & Partial<Shape>) {
    const { nodeId, partName, layer } = this.#input.frame;
    this.shapes.push({ kind: "shape", nodeId: `${nodeId}.chart${this.shapes.length}`, partName, layer, name, hidden: false, xfrm: { x: box.x, y: box.y, cx: box.width, cy: box.height, rot: 0, flipH: false, flipV: false }, ...more } as Shape);
  }
  path(commands: Command[], fill?: Fill, line?: { fill: Fill; width: number; dash?: string }) {
    const { cx, cy } = this.#input.frame.xfrm;
    this.#add("Chart", { x: 0, y: 0, width: cx, height: cy }, {
      geometry: { kind: "paths", paths: [{ commands, fill: fill ? "norm" : "none", stroke: line !== undefined }] }, fill: fill ?? { type: "none" },
      ...line && { line: { fill: line.fill, width: line.width, cap: "rnd", join: "round", miterLimit: 8, dash: line.dash ?? "solid", compound: "sng" } },
    });
  }
  box({ x, y, width, height }: Box, fill: Fill) { this.path([{ op: "M", x, y }, { op: "L", x: x + width, y }, { op: "L", x: x + width, y: y + height }, { op: "L", x, y: y + height }, { op: "Z" }], fill); }
  line(points: [number, number][], fill: Fill, width: number, dash?: string) { if (points.length > 1) this.path(points.map(([x, y], at) => ({ op: at ? "L" : "M", x, y })), undefined, { fill, width, dash }); }
  dot(x: number, y: number, size: number, fill: Fill) { this.path(ring(x, y, size, 0, 0, 2 * Math.PI), fill); }
  /** Words in a box. They stay in one line. */
  text(text: string, box: Box, props: RunProps, align: "l" | "ctr" | "r" = "ctr", turned = false) {
    const id = `${this.#input.frame.nodeId}.text${this.shapes.length}`, none = { pct: 1 };
    this.#add("Chart text", box, {
      geometry: { kind: "preset", preset: "rect", adjust: new Map() }, fill: { type: "none" },
      text: {
        body: { lIns: 0, tIns: 0, rIns: 0, bIns: 0, anchor: "ctr", anchorCtr: false, wrap: "none", vert: turned ? "vert270" : "horz", rot: 0, upright: false, numCol: 1, spcCol: 0, autofit: { kind: "none" }, spcFirstLastPara: false },
        paragraphs: text.split("\n").map((line, at) => ({ nodeId: `${id}.${at}`, level: 0, align, marL: 0, marR: 0, indent: 0, lineSpacing: none, spaceBefore: { pts: 0 }, spaceAfter: { pts: 0 }, bullet: null, defaultTab: 914400, tabs: [], rtl: false, eaLineBreak: true, latinLineBreak: false, hangingPunct: true, runs: [{ kind: "text", nodeId: `${id}.${at}.0`, text: line, props }], endProps: props })),
      },
    });
  }
}

/** A piece of a ring, or of a full circle when `inside` is 0. */
function ring(x: number, y: number, outside: number, inside: number, from: number, to: number): Command[] {
  const at = (radius: number, angle: number) => ({ x: x + radius * Math.sin(angle), y: y - radius * Math.cos(angle) });
  const arc = (radius: number, start: number, end: number): Command[] => {
    const parts = Math.max(1, Math.ceil(Math.abs(end - start) / (Math.PI / 2))), turn = (end - start) / parts, reach = 4 / 3 * Math.tan(turn / 4) * radius;
    return Array.from({ length: parts }, (_, part) => {
      const [one, other] = [start + part * turn, start + (part + 1) * turn], [a, b] = [at(radius, one), at(radius, other)];
      return { op: "C", x1: a.x + reach * Math.cos(one), y1: a.y + reach * Math.sin(one), x2: b.x - reach * Math.cos(other), y2: b.y - reach * Math.sin(other), ...b };
    });
  };
  const start = at(outside, from), whole = to - from > 2 * Math.PI - 1e-6;
  if (!inside) return [{ op: "M", ...start }, ...arc(outside, from, to), ...whole ? [] : [{ op: "L" as const, x, y }], { op: "Z" }];
  return [{ op: "M", ...start }, ...arc(outside, from, to), { op: whole ? "M" : "L", ...at(inside, to) }, ...arc(inside, to, from), { op: "Z" }];
}

type Series = { name: string; at: number; fill: Fill; line: Fill; width: number; values: (number | undefined)[]; format: string; categories: string[]; across: (number | undefined)[]; element: Element; plot: Plot };
type Plot = { kind: "columns" | "bars" | "lines" | "area" | "pie" | "ring" | "points"; stacked: boolean; share: boolean; element: Element; axes: string[]; series: Series[] };

const kinds: Record<string, Plot["kind"]> = { barChart: "columns", bar3DChart: "columns", lineChart: "lines", line3DChart: "lines", areaChart: "area", area3DChart: "area", pieChart: "pie", pie3DChart: "pie", ofPieChart: "pie", doughnutChart: "ring", scatterChart: "points" };
const isRound = (plot: Plot) => plot.kind === "pie" || plot.kind === "ring";

function plotsIn(area: Element, drawing: Drawing): Plot[] | undefined {
  const plots: Plot[] = [];
  for (const element of area.children) {
    if (element.type !== "element" || !element.local.endsWith("Chart")) continue;
    let kind = kinds[element.local];
    if (!kind) return;
    if (attribute(kid(element, "barDir")) === "bar") kind = "bars";
    const grouping = attribute(kid(element, "grouping")) ?? "", plot: Plot = { kind, stacked: /stacked/iu.test(grouping), share: grouping === "percentStacked", element, axes: kids(element, "axId").map(each => attribute(each)!), series: [] };
    for (const each of kids(element, "ser")) {
      const looks = kid(each, "spPr"), at = Number(attribute(kid(each, "idx")) ?? plot.series.length), own = kind === "lines" || kind === "points" ? undefined : drawing.fill(looks), line = kid(looks, "ln");
      const { values: categories, format: categoryFormat } = valuesIn(kid(each, "cat")), numbers = kid(each, "cat", "numRef") !== undefined;
      plot.series.push({
        element: each, plot, at, name: valuesIn(kid(each, "tx")).values[0] ?? textIn(kid(each, "tx", "v")), fill: own ?? drawing.accent(at), line: drawing.fill(line) ?? drawing.accent(at), width: Number(attribute(line, "w") ?? 2.25 * point),
        values: numbersIn(kid(each, "val") ?? kid(each, "yVal")), format: valuesIn(kid(each, "val") ?? kid(each, "yVal")).format, across: numbersIn(kid(each, "xVal")),
        categories: numbers ? categories.map(value => value === "" ? "" : shownNumber(Number(value), categoryFormat)) : categories,
      });
    }
    plots.push(plot);
  }
  return plots.some(({ series }) => series.length) ? plots : undefined;
}

/** What a value says next to its column, or nothing. */
function labelOf(series: Series, at: number, whole?: number) {
  const labels = kid(series.element, "dLbls") ?? kid(series.plot.element, "dLbls");
  if (!labels || kids(labels, "dLbl").some(each => attribute(kid(each, "idx")) === String(at) && isOn(kid(each, "delete")))) return;
  const value = series.values[at];
  if (value === undefined) return;
  const format = attribute(kid(labels, "numFmt"), "formatCode"), parts: string[] = [];
  if (isOn(kid(labels, "showSerName"))) parts.push(series.name);
  if (isOn(kid(labels, "showCatName"))) parts.push(series.categories[at] ?? "");
  if (isOn(kid(labels, "showVal"))) parts.push(shownNumber(value, format ?? series.format));
  if (whole && isOn(kid(labels, "showPercent"))) parts.push(shownNumber(value / whole, format ?? "0%"));
  return parts.length ? { text: parts.join("\n"), letters: kid(labels, "txPr") } : undefined;
}

const draw: ChartRenderer = input => {
  const { chartSpace } = input.chart, chart = kid(chartSpace, "chart"), area = kid(chart, "plotArea"), drawing = new Drawing(input), { cx, cy } = input.frame.xfrm;
  const plots = area && plotsIn(area, drawing);
  if (!plots) return null;
  const all = plots.flatMap(({ series }) => series), round = plots.every(isRound), letters = kid(chartSpace, "txPr"), pad = Math.min(cx, cy) * 0.03, gap = 5 * point;
  const back = drawing.fill(kid(chartSpace, "spPr"));
  if (back && back.type !== "none") drawing.box({ x: 0, y: 0, width: cx, height: cy }, back);
  let place: Box = { x: pad, y: pad, width: cx - 2 * pad, height: cy - 2 * pad };

  const title = kid(chart, "title"), words = title && (kids(kid(title, "tx", "rich"), "p").map(textIn).join("\n") || valuesIn(kid(title, "tx")).values[0] || (all.length === 1 ? all[0]!.name : ""));
  const heading = title ? words : all.length === 1 && !isOn(kid(chart, "autoTitleDeleted")) && kid(chart, "autoTitleDeleted") ? all[0]!.name : "";
  if (heading) {
    const look = drawing.letters(1800, letters && syntheticElement("txPr", {}, []), kid(title, "txPr"), kid(title, "tx", "rich")), height = look.size / 100 * point * 1.4 * heading.split("\n").length;
    drawing.text(heading, { ...place, height }, look);
    place = { ...place, y: place.y + height + gap, height: place.height - height - gap };
  }
  const small = drawing.letters(1000, letters), row = small.size / 100 * point * 1.5;

  const legend = kid(chart, "legend");
  if (legend) {
    const look = drawing.letters(small.size, letters, kid(legend, "txPr")), high = look.size / 100 * point * 1.5, mark = high * 0.45;
    const entries = round ? (all[0]!.categories.length ? all[0]!.categories : all[0]!.values.map((_, at) => String(at + 1))).map((name, at) => ({ name, fill: pieceOf(drawing, all[0]!, at) })) : all.map(({ name, fill, line, plot }) => ({ name, fill: plot.kind === "lines" || plot.kind === "points" ? line : fill }));
    const hidden = new Set(kids(legend, "legendEntry").filter(each => isOn(kid(each, "delete"))).map(each => Number(attribute(kid(each, "idx"))))), shown = entries.filter((_, at) => !hidden.has(at)), wide = (name: string) => mark * 1.7 + widthOf(name, look);
    const entry = ({ name, fill }: (typeof entries)[number], x: number, y: number) => { drawing.box({ x, y: y + (high - mark) / 2, width: mark, height: mark }, fill); drawing.text(name, { x: x + mark * 1.7, y, width: widthOf(name, look), height: high }, look, "l"); };
    const side = attribute(kid(legend, "legendPos")) ?? "r", over = isOn(kid(legend, "overlay"));
    if (side === "t" || side === "b") {
      const lines: (typeof entries)[] = [[]]; let used = 0;
      for (const each of shown) { const width = wide(each.name) + 2 * gap; if (used + width > place.width && used) { lines.push([]); used = 0; } lines.at(-1)!.push(each); used += width; }
      const height = lines.length * high, top = side === "t" ? place.y : place.y + place.height - height;
      lines.forEach((line, at) => { let x = place.x + (place.width - line.reduce((sum, { name }) => sum + wide(name) + 2 * gap, -2 * gap)) / 2; for (const each of line) { entry(each, x, top + at * high); x += wide(each.name) + 2 * gap; } });
      if (!over) place = { ...place, height: place.height - height - gap, ...side === "t" && { y: place.y + height + gap } };
    } else {
      const width = Math.min(place.width * 0.4, Math.max(0, ...shown.map(({ name }) => wide(name)))), left = side === "l" ? place.x : place.x + place.width - width, top = place.y + (side === "tr" ? 0 : (place.height - shown.length * high) / 2);
      shown.forEach((each, at) => entry(each, left, top + at * high));
      if (!over) place = { ...place, width: place.width - width - 2 * gap, ...side === "l" && { x: place.x + width + 2 * gap } };
    }
  }
  if (place.width < 10 * point || place.height < 10 * point) return drawing.shapes;
  if (round) drawRound(drawing, plots[0]!, place, letters, small);
  else drawOnAxes(drawing, plots.filter(plot => !isRound(plot)), area, place, letters, small, row);
  return drawing.shapes;
};

const pieceOf = (drawing: Drawing, series: Series, at: number) => drawing.fill(kid(kids(series.element, "dPt").find(each => attribute(kid(each, "idx")) === String(at)), "spPr")) ?? (attribute(kid(series.plot.element, "varyColors")) === "0" ? series.fill : drawing.accent(at));

function drawRound(drawing: Drawing, plot: Plot, place: Box, letters: Element | undefined, small: RunProps) {
  const outer = Math.min(place.width, place.height) / 2, x = place.x + place.width / 2, y = place.y + place.height / 2, white: Fill = { type: "solid", color: { r: 255, g: 255, b: 255, a: 1 } };
  const hole = plot.kind === "ring" ? Number(attribute(kid(plot.element, "holeSize")) ?? 50) / 100 : 0, first = Number(attribute(kid(plot.element, "firstSliceAng")) ?? 0) * Math.PI / 180, rings = plot.kind === "ring" ? plot.series : plot.series.slice(0, 1), thick = outer * (1 - hole) / rings.length;
  rings.forEach((series, number) => {
    const whole = series.values.reduce<number>((sum, value) => sum + Math.max(0, value ?? 0), 0), inside = hole ? outer * hole + number * thick : 0, outside = hole ? inside + thick : outer;
    let from = first;
    series.values.forEach((value, at) => {
      if (!value || value < 0 || !whole) return;
      const to = from + value / whole * 2 * Math.PI, middle = (from + to) / 2, label = labelOf(series, at, whole);
      drawing.path(ring(x, y, outside, inside, from, to), pieceOf(drawing, series, at), { fill: white, width: 0.75 * point });
      if (label) {
        const look = drawing.letters(small.size, letters, label.letters), far = hole ? (inside + outside) / 2 : outside * 0.68, size = look.size / 100 * point * 1.4 * label.text.split("\n").length;
        drawing.text(label.text, { x: x + far * Math.sin(middle) - outer / 2, y: y - far * Math.cos(middle) - size / 2, width: outer, height: size }, label.letters ? look : { ...look, fill: white });
      }
      from = to;
    });
  });
}

function drawOnAxes(drawing: Drawing, plots: Plot[], area: Element, place: Box, letters: Element | undefined, small: RunProps, row: number) {
  const lying = plots.some(({ kind }) => kind === "bars"), points = plots.every(({ kind }) => kind === "points"), all = plots.flatMap(({ series }) => series), gap = 5 * point;
  const axes = new Map(kids(area, "catAx", "valAx", "dateAx", "serAx").map(axis => [attribute(kid(axis, "axId"))!, axis])), gray: Fill = { type: "solid", color: { r: 217, g: 217, b: 217, a: 1 } };
  const categories = all.reduce<string[]>((longest, { categories, values }) => Math.max(categories.length, values.length) > longest.length ? Array.from({ length: Math.max(categories.length, values.length) }, (_, at) => categories[at] ?? String(at + 1)) : longest, []), count = Math.max(1, categories.length);
  const valueAxisOf = (plot: Plot) => plot.axes.map(id => axes.get(id)).filter(axis => axis?.local === "valAx").at(points ? 1 : 0) ?? [...axes.values()].filter(({ local }) => local === "valAx").at(points ? 1 : 0);
  const totals = (plot: Plot) => Array.from({ length: count }, (_, at) => plot.series.reduce((sum, { values }) => sum + Math.abs(values[at] ?? 0), 0) || 1);

  /** The scale of an axis, from what stands on it. */
  const scaleOf = (axis: Element | undefined, values: number[], length: number, between = 40 * point, exact = false) => {
    const limit = (name: string) => { const value = attribute(kid(axis, "scaling", name)); return value === undefined ? undefined : Number(value); };
    let low = Math.min(...values), high = Math.max(...values);
    if (low > 0 && (low < high * 0.85 || !points)) low = 0;
    if (high < 0) high = 0;
    const [min, max, unit] = [limit("min"), limit("max"), Number(attribute(kid(axis, "majorUnit"))) || 0], room = high - low || Math.abs(high) || 1;
    let marks = steps(min ?? low, max ?? (high === 0 || exact ? high : high + room * 0.04), length / between);
    if (unit && ((max ?? marks.at(-1)!) - (min ?? marks[0]!)) / unit < 60) marks = Array.from({ length: Math.round(((max ?? Math.ceil(high / unit) * unit) - (min ?? marks[0]!)) / unit) + 1 }, (_, at) => (min ?? marks[0]!) + at * unit);
    const [first, last] = [min ?? marks[0]!, max ?? marks.at(-1)!], turned = attribute(kid(axis, "scaling", "orientation")) === "maxMin";
    return { first, last, marks: marks.filter(mark => mark >= first - 1e-9 && mark <= last + 1e-9), share: (value: number) => { const share = (Math.min(last, Math.max(first, value)) - first) / (last - first || 1); return turned ? 1 - share : share; } };
  };
  const valuesOf = (plot: Plot) => {
    if (plot.share) return [0, 1];
    if (!plot.stacked) return plot.series.flatMap(({ values }) => values.filter(value => value !== undefined));
    return Array.from({ length: count }, (_, at) => { const values = plot.series.map(({ values }) => values[at] ?? 0); return [values.filter(value => value > 0).reduce((a, b) => a + b, 0), values.filter(value => value < 0).reduce((a, b) => a + b, 0)]; }).flat();
  };
  const groups = new Map<Element | undefined, Plot[]>();
  for (const plot of plots) { const axis = valueAxisOf(plot); groups.set(axis, [...groups.get(axis) ?? [], plot]); }
  const scales = [...groups].map(([axis, on]) => {
    const values = on.flatMap(valuesOf), share = on.some(({ share }) => share), scale = scaleOf(axis, values.length ? values : [0, 1], lying ? place.width : place.height, lying ? 70 * point : 40 * point, share);
    const code = attribute(kid(axis, "numFmt"), "formatCode"), format = share ? "0%" : code && (code !== "General" || attribute(kid(axis, "numFmt"), "sourceLinked") === "0") ? code : on[0]!.series[0]?.format ?? "General";
    return { axis, on, scale, labels: scale.marks.map(mark => shownNumber(mark, format)), look: drawing.letters(small.size, letters, kid(axis, "txPr")), hidden: isOn(kid(axis, "delete")) || attribute(kid(axis, "tickLblPos")) === "none" };
  });
  const across = [...axes.values()].find(({ local }) => local === (points ? "valAx" : "catAx") || !points && local === "dateAx"), acrossHidden = isOn(kid(across, "delete")) || attribute(kid(across, "tickLblPos")) === "none", acrossLook = drawing.letters(small.size, letters, kid(across, "txPr"));

  // Room for the words on both axes.
  const plain = { ...place }, titled = (axis: Element | undefined) => textIn(kid(axis, "title", "tx", "rich"));
  const [main, second] = scales, wide = (labels: string[], look: RunProps) => Math.max(0, ...labels.map(label => widthOf(label, look))) + gap;
  const sideTitle = titled(lying ? across : main?.axis), bottomTitle = titled(lying ? main?.axis : across);
  if (sideTitle) { drawing.text(sideTitle, { x: plain.x, y: plain.y, width: row, height: plain.height }, drawing.letters(small.size, letters, kid(lying ? across : main?.axis, "title", "tx", "rich")), "ctr", true); plain.x += row * 1.2; plain.width -= row * 1.2; }
  if (bottomTitle) { drawing.text(bottomTitle, { x: plain.x, y: plain.y + plain.height - row, width: plain.width, height: row }, drawing.letters(small.size, letters, kid(lying ? main?.axis : across, "title", "tx", "rich"))); plain.height -= row * 1.2; }
  const leftLabels = lying ? acrossHidden ? 0 : Math.min(plain.width * 0.4, wide(categories, acrossLook)) : main?.hidden ? 0 : wide(main?.labels ?? [], small);
  const rightLabels = !lying && second && !second.hidden ? wide(second.labels, small) : 0, bottom = (lying ? main?.hidden : acrossHidden) ? 0 : row;
  const box: Box = { x: plain.x + leftLabels, y: plain.y + row * 0.3, width: plain.width - leftLabels - rightLabels - (lying ? row * 0.6 : 0), height: plain.height - bottom - row * 0.3 };
  const acrossScale = points ? scaleOf(across, all.flatMap(({ across, values }) => across.some(value => value !== undefined) ? across.filter(value => value !== undefined) : values.map((_, at) => at + 1)), box.width, 60 * point) : undefined;

  const backwards = !points && attribute(kid(across, "scaling", "orientation")) === "maxMin";
  // Bars are written from the bottom up.
  const slot = (at: number) => lying !== backwards ? count - 1 - at : at;
  const along = (value: number, scale: (typeof scales)[number]["scale"]) => lying ? box.x + scale.share(value) * box.width : box.y + (1 - scale.share(value)) * box.height;
  for (const { axis, scale, labels, look, hidden } of scales) {
    const right = axis === second?.axis && scales.length > 1, grid = kid(axis, "majorGridlines"), lines = grid && (drawing.fill(kid(grid, "spPr", "ln")) ?? gray);
    scale.marks.forEach((mark, at) => {
      const place = along(mark, scale);
      if (lines && lines.type !== "none") drawing.line(lying ? [[place, box.y], [place, box.y + box.height]] : [[box.x, place], [box.x + box.width, place]], lines, 0.75 * point);
      if (hidden) return;
      if (lying) drawing.text(labels[at]!, { x: place - 40 * point, y: box.y + box.height, width: 80 * point, height: row }, look);
      else drawing.text(labels[at]!, right ? { x: box.x + box.width + gap, y: place - row / 2, width: rightLabels, height: row } : { x: box.x - leftLabels, y: place - row / 2, width: leftLabels - gap, height: row }, look, right ? "l" : "r");
    });
  }
  const between = plots.some(({ kind }) => kind === "columns" || kind === "bars") || attribute(kid(main?.axis, "crossBetween")) !== "midCat", band = (lying ? box.height : box.width) / (between ? count : Math.max(1, count - 1));
  const middle = (at: number) => (lying ? box.y : box.x) + (slot(at) + (between ? 0.5 : 0)) * band;
  if (acrossScale) for (const mark of acrossScale.marks) { if (!acrossHidden) drawing.text(shownNumber(mark, attribute(kid(across, "numFmt"), "formatCode")), { x: box.x + acrossScale.share(mark) * box.width - 40 * point, y: box.y + box.height, width: 80 * point, height: row }, acrossLook); }
  else if (!acrossHidden) {
    // When they don't fit beside each other, some are left out.
    const skip = Number(attribute(kid(across, "tickLblSkip"))) || Math.max(1, Math.ceil((lying ? row * 0.8 : Math.max(...categories.map(name => widthOf(name, acrossLook))) + gap) / band));
    categories.forEach((name, at) => { if (at % skip) return; if (lying) drawing.text(name, { x: box.x - leftLabels, y: middle(at) - row / 2, width: leftLabels - gap, height: row }, acrossLook, "r"); else drawing.text(name, { x: middle(at) - band * skip / 2, y: box.y + box.height, width: band * skip, height: row }, acrossLook); });
  }

  const labels: (() => void)[] = [];
  const label = (series: Series, at: number, x: number, y: number, inside: boolean) => { const said = labelOf(series, at); if (said) labels.push(() => { const look = drawing.letters(small.size, letters, said.letters); drawing.text(said.text, { x: x - 40 * point, y: y - (inside ? row / 2 : row), width: 80 * point, height: row }, look); }); };
  for (const plot of [...plots].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) {
    const { scale } = scales.find(({ on }) => on.includes(plot))!, whole = plot.share ? totals(plot) : undefined, zero = along(0, scale), up = new Array<number>(count).fill(0), down = new Array<number>(count).fill(0);
    const wideGap = Number(attribute(kid(plot.element, "gapWidth")) ?? 150) / 100, overlap = plot.stacked ? 1 : Number(attribute(kid(plot.element, "overlap")) ?? 0) / 100, side = plot.stacked ? 1 : plot.series.length, bar = band / (side - (side - 1) * overlap + wideGap);
    plot.series.forEach((series, number) => {
      /** From where to where a value goes, on top of the ones before it. */
      const reach = (at: number): [number, number] | undefined => {
        const value = series.values[at];
        if (value === undefined) return plot.stacked && plot.kind === "area" ? [up[at]!, up[at]!] : undefined;
        if (!plot.stacked) return [0, value];
        const part = value / (whole?.[at] ?? 1), pile = value < 0 ? down : up, from = pile[at]!;
        pile[at] = from + part;
        return [from, pile[at]!];
      };
      if (plot.kind === "columns" || plot.kind === "bars") {
        const start = -(side - (side - 1) * overlap) / 2 * bar + (plot.stacked ? 0 : (lying ? side - 1 - number : number) * bar * (1 - overlap));
        for (let at = 0; at < count; at++) {
          const [from, to] = reach(at) ?? [];
          if (from === undefined) continue;
          const [one, other] = [along(from, scale), along(to!, scale)], across = middle(at) + start, fill = pieceFill(drawing, series, at), low = Math.min(one, other), long = Math.abs(one - other);
          drawing.box(lying ? { x: low, y: across, width: long, height: bar } : { x: across, y: low, width: bar, height: long }, fill);
          const [x, y] = lying ? [plot.stacked ? low + long / 2 : low + long + 14 * point, across + bar / 2] : [across + bar / 2, plot.stacked ? low + long / 2 : to! < 0 ? low + long + row : low];
          label(series, at, x, y, plot.stacked || lying);
        }
      } else if (plot.kind === "points") {
        const at = series.values.map((value, at): [number, number] | undefined => { const x = series.across[at] ?? at + 1; return value === undefined ? undefined : [box.x + acrossScale!.share(x) * box.width, along(value, scale)]; }).filter(each => each !== undefined), style = attribute(kid(plot.element, "scatterStyle")) ?? "", lined = kid(series.element, "spPr", "ln") ? kid(series.element, "spPr", "ln", "noFill") === undefined : /line|smooth/iu.test(style);
        if (lined) drawing.line(at, series.line, series.width);
        const dot = drawing.fill(kid(series.element, "marker", "spPr")) ?? drawing.accent(series.at);
        if (attribute(kid(series.element, "marker", "symbol")) !== "none") for (const [x, y] of at) drawing.dot(x, y, 3 * point, dot);
      } else {
        const reaches = Array.from({ length: count }, (_, at) => reach(at)), runs: { at: number; from: number; to: number }[][] = [[]];
        reaches.forEach((each, at) => { if (each) runs.at(-1)!.push({ at, from: each[0], to: each[1] }); else if (runs.at(-1)!.length) runs.push([]); });
        for (const run of runs) {
          const top = run.map(({ at, to }): [number, number] => [middle(at), along(to, scale)]);
          if (plot.kind === "area" && run.length > 1) {
            const under = run.map(({ at, from }): [number, number] => [middle(at), plot.stacked ? along(from, scale) : zero]).reverse();
            drawing.path([...[...top, ...under].map(([x, y], at): Command => ({ op: at ? "L" : "M", x, y })), { op: "Z" }], series.fill);
          } else if (series.line.type !== "none") drawing.line(top, series.line, series.width, attribute(kid(series.element, "spPr", "ln", "prstDash")));
          const symbol = attribute(kid(series.element, "marker", "symbol")) ?? (isOn(kid(plot.element, "marker")) && kid(plot.element, "marker") ? "circle" : "none");
          if (plot.kind === "lines" && symbol !== "none") for (const [x, y] of top) drawing.dot(x, y, 2.6 * point, drawing.fill(kid(series.element, "marker", "spPr")) ?? series.line);
          run.forEach(({ at }, number) => label(series, at, ...top[number]!, false));
        }
      }
    });
  }
  const base = drawing.fill(kid(across, "spPr", "ln")) ?? { type: "solid", color: { r: 160, g: 160, b: 160, a: 1 } } satisfies Fill, zero = main ? along(Math.max(main.scale.first, Math.min(main.scale.last, 0)), main.scale) : 0;
  if (!isOn(kid(across, "delete")) && base.type !== "none") drawing.line(lying ? [[zero, box.y], [zero, box.y + box.height]] : [[box.x, zero], [box.x + box.width, zero]], base, 0.75 * point);
  for (const each of labels) each();
}
const order: Plot["kind"][] = ["area", "columns", "bars", "lines", "points"];
const pieceFill = (drawing: Drawing, series: Series, at: number) => drawing.fill(kid(kids(series.element, "dPt").find(each => attribute(kid(each, "idx")) === String(at)), "spPr")) ?? (attribute(kid(series.plot.element, "varyColors")) === "1" && series.plot.series.length === 1 ? drawing.accent(at) : series.fill);

/** Once for the whole app, before a deck is opened. */
export const drawCharts = () => installDrawingRenderers({ chart: draw });
/** The same drawing for the Word editor. */
export const chartShapes = (input: { frame: object; chart: ChartRenderInput["chart"] }) => draw(input as ChartRenderInput) as Shape[] | null;
export type { Element as ChartElement, Shape as ChartShape };
