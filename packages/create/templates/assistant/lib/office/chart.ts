import { escaped, hex, type OfficeFile } from "./package.ts";
import { Unreadable } from "./unreadable.ts";

/** A chart in words that the assistant can write. `rows` has the names of the series in its first row, and each category in the first column. */
export type Chart = { kind: "columns" | "bars" | "lines" | "area" | "pie" | "ring"; title?: string; rows?: (string | number | null)[][]; stacked?: boolean; colors?: string[]; format?: string };
/** Where a chart in a workbook gets its numbers. */
export type Source = { categories: string; series: { name: string; values: string }[] };

/** The colors of the app's own charts, `--chart-1` and on in `globals.css`, and three more. */
export const chartColors = ["6C47D8", "0F9B8E", "D1781F", "CF4F86", "3F86D9", "7D9420", "B0503F", "5B6BBF"];

/** Adds the part of a chart, and answers where it is. `workbook` lets PowerPoint and Word open its numbers. */
export function chartPart(file: OfficeFile, folder: string, chart: Chart, { source, workbook, font = 1000, themed = false, framed = false }: { source?: Source; workbook?: Uint8Array; font?: number; themed?: boolean; framed?: boolean } = {}) {
  const path = file.free(`${folder}/charts/chart`, "xml");
  // A file without a theme has no font for its charts, and each program would take its own.
  const face = themed || file.links(file.main).some(({ type }) => type === "theme") ? "" : `<a:latin typeface="Arial"/>`;
  file.addPart(path, chartXml(chart, source, font, themed, framed, face), "application/vnd.openxmlformats-officedocument.drawingml.chart+xml");
  if (workbook) {
    const book = file.free(`${folder}/embeddings/chart-data`, "xlsx");
    file.addPart(book, workbook, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const id = file.link(path, "package", book);
    file.put(path, new TextDecoder().decode(file.bytes(path)).replace("</c:chartSpace>", `<c:externalData r:id="${id}"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`));
  }
  return path;
}

const letter = (at: number) => String.fromCharCode(65 + at);
/** The same numbers in the first sheet of a small workbook. */
export const sourceOfRows = (rows: NonNullable<Chart["rows"]>): Source => ({
  categories: `Sheet1!$A$2:$A$${rows.length}`, series: (rows[0] ?? []).slice(1).map((_, at) => ({ name: `Sheet1!$${letter(at + 1)}$1`, values: `Sheet1!$${letter(at + 1)}$2:$${letter(at + 1)}$${rows.length}` })),
});

function chartXml({ kind, title, rows = [], stacked, colors = [], format = "General" }: Chart, source: Source | undefined, font: number, themed: boolean, framed: boolean, face: string) {
  const [head = [], ...body] = rows;
  if (head.length < 2 || !body.length) throw new Unreadable('A chart needs rows: first the names of its series, such as ["", "2025", "2026"], then one row for each category, such as ["Jan", 12, 15].');
  const palette = [...colors.map(hex), ...chartColors];
  // In a deck the chart has the six colors of the deck, and changes with them.
  const color = (at: number) => `<a:solidFill>${themed && at >= colors.length && at < colors.length + 6 ? `<a:schemeClr val="accent${at - colors.length + 1}"/>` : `<a:srgbClr val="${palette[at % palette.length]}"/>`}</a:solidFill>`;
  const words = (texts: unknown[], formula?: string) => {
    const cache = `<c:ptCount val="${texts.length}"/>${texts.map((text, at) => `<c:pt idx="${at}"><c:v>${escaped(String(text ?? ""))}</c:v></c:pt>`).join("")}`;
    return formula ? `<c:strRef><c:f>${escaped(formula)}</c:f><c:strCache>${cache}</c:strCache></c:strRef>` : `<c:strLit>${cache}</c:strLit>`;
  };
  const numbers = (values: unknown[], formula?: string) => {
    const cache = `<c:formatCode>${escaped(format)}</c:formatCode><c:ptCount val="${values.length}"/>${values.map((value, at) => typeof value === "number" ? `<c:pt idx="${at}"><c:v>${value}</c:v></c:pt>` : "").join("")}`;
    return formula ? `<c:numRef><c:f>${escaped(formula)}</c:f><c:numCache>${cache}</c:numCache></c:numRef>` : `<c:numLit>${cache}</c:numLit>`;
  };
  const round = kind === "pie" || kind === "ring", series = round ? head.slice(1, 2) : head.slice(1);
  const drawn = series.map((name, at) => {
    const values = body.map(row => row[at + 1]);
    const line = `<a:ln w="28575" cap="rnd">${color(at)}<a:round/></a:ln>`;
    return `<c:ser><c:idx val="${at}"/><c:order val="${at}"/><c:tx>${source ? words([name], source.series[at]?.name) : `<c:v>${escaped(String(name ?? ""))}</c:v>`}</c:tx><c:spPr>${kind === "lines" ? line : `${color(at)}${round ? `<a:ln w="19050"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln>` : ""}`}</c:spPr>`
      + `${kind === "lines" ? `<c:marker><c:symbol val="none"/></c:marker>` : ""}${kind === "columns" || kind === "bars" ? `<c:invertIfNegative val="0"/>` : ""}`
      + `${round ? body.map((_, each) => `<c:dPt><c:idx val="${each}"/><c:bubble3D val="0"/><c:spPr>${color(each)}<a:ln w="19050"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`).join("") : ""}`
      + `<c:cat>${words(body.map(row => row[0]), source?.categories)}</c:cat><c:val>${numbers(values, source?.series[at]?.values)}</c:val>${kind === "lines" ? `<c:smooth val="0"/>` : ""}</c:ser>`;
  }).join("");
  const text = (size: number, bold = false, shade = "6B6B74") => `<a:defRPr sz="${size}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${shade}"/></a:solidFill>${face}</a:defRPr>`;
  const look = (size: number) => `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr>${text(size)}</a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
  const grouping = `<c:grouping val="${stacked ? "stacked" : kind === "lines" || kind === "area" ? "standard" : "clustered"}"/>`;
  const plot = {
    columns: `<c:barChart><c:barDir val="col"/>${grouping}<c:varyColors val="0"/>${drawn}<c:gapWidth val="70"/>${stacked ? `<c:overlap val="100"/>` : `<c:overlap val="-8"/>`}<c:axId val="1"/><c:axId val="2"/></c:barChart>`,
    bars: `<c:barChart><c:barDir val="bar"/>${grouping}<c:varyColors val="0"/>${drawn}<c:gapWidth val="60"/>${stacked ? `<c:overlap val="100"/>` : `<c:overlap val="-8"/>`}<c:axId val="1"/><c:axId val="2"/></c:barChart>`,
    lines: `<c:lineChart>${grouping}<c:varyColors val="0"/>${drawn}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>`,
    area: `<c:areaChart>${grouping}<c:varyColors val="0"/>${drawn}<c:axId val="1"/><c:axId val="2"/></c:areaChart>`,
    pie: `<c:pieChart><c:varyColors val="1"/>${drawn}<c:firstSliceAng val="0"/></c:pieChart>`,
    ring: `<c:doughnutChart><c:varyColors val="1"/>${drawn}<c:firstSliceAng val="0"/><c:holeSize val="62"/></c:doughnutChart>`,
  }[kind];
  const lies = kind === "bars";
  const axes = round ? "" : `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${lies ? "maxMin" : "minMax"}"/></c:scaling><c:delete val="0"/><c:axPos val="${lies ? "l" : "b"}"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="D4D4D8"/></a:solidFill></a:ln></c:spPr>${look(font)}<c:crossAx val="2"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`
    + `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${lies ? "b" : "l"}"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="ECECEE"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="${escaped(format)}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${look(font)}<c:crossAx val="1"/><c:crosses val="${lies ? "max" : "autoZero"}"/><c:crossBetween val="between"/></c:valAx>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/><c:chart>`
    + `${title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr>${text(Math.round(font * 1.3), true, "18181B")}</a:pPr><a:r><a:rPr lang="en-US" sz="${Math.round(font * 1.3)}" b="1"><a:solidFill><a:srgbClr val="18181B"/></a:solidFill>${face}</a:rPr><a:t>${escaped(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>` : ""}`
    + `<c:autoTitleDeleted val="${title ? 0 : 1}"/><c:plotArea><c:layout/>${plot}${axes}</c:plotArea>${series.length > 1 || round ? `<c:legend><c:legendPos val="b"/><c:overlay val="0"/>${look(font)}</c:legend>` : ""}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr>${framed ? `<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="E4E4E7"/></a:solidFill></a:ln>` : "<a:noFill/><a:ln><a:noFill/></a:ln>"}</c:spPr></c:chartSpace>`;
}
