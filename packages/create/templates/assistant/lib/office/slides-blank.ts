import { chartColors } from "./chart.ts";
import { hex } from "./package.ts";
import { links, pack } from "./word-blank.ts";

// The deck that a new one begins from: 16 to 9, with one look and the layouts that people use.

const spaces = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
export const wide = 12_192_000, high = 6_858_000;
/** Hundredths of the slide, as the assistant counts too. */
const box = (x: number, y: number, width: number, height: number) => `<a:xfrm><a:off x="${Math.round(x / 100 * wide)}" y="${Math.round(y / 100 * high)}"/><a:ext cx="${Math.round(width / 100 * wide)}" cy="${Math.round(height / 100 * high)}"/></a:xfrm>`;

export type DeckLook = { accent?: string; dark?: boolean; font?: string };

const color = (name: string, value: string) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
export function theme({ accent, font = "Arial" }: DeckLook = {}) {
  const [first, ...others] = accent ? [hex(accent), ...chartColors.slice(1)] : chartColors;
  const face = `<a:latin typeface="${font}"/><a:ea typeface="Microsoft JhengHei"/><a:cs typeface=""/>`;
  const flat = (width: number) => `<a:ln w="${width}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`, plain = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`, none = `<a:effectStyle><a:effectLst/></a:effectStyle>`;
  return `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Simple"><a:themeElements><a:clrScheme name="Simple">${color("dk1", "18181B")}${color("lt1", "FFFFFF")}${color("dk2", accent ? first! : "18181B")}${color("lt2", "F4F4F3")}${[first!, ...others].slice(0, 6).map((each, at) => color(`accent${at + 1}`, each)).join("")}${color("hlink", "2958E8")}${color("folHlink", "6C47D8")}</a:clrScheme><a:fontScheme name="Simple"><a:majorFont>${face}</a:majorFont><a:minorFont>${face}</a:minorFont></a:fontScheme><a:fmtScheme name="Simple"><a:fillStyleLst>${plain.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${flat(6350)}${flat(12700)}${flat(19050)}</a:lnStyleLst><a:effectStyleLst>${none.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${plain.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

const group = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;
type Place = { id: number; name: string; type?: string; idx?: number; at: string; body?: string; levels?: string; text?: string };
const holder = ({ id, name, type, idx, at, body = "", levels = "", text = "Text" }: Place) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph${type ? ` type="${type}"` : ""}${idx === undefined ? "" : ` idx="${idx}"`}/></p:nvPr></p:nvSpPr><p:spPr>${at}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr ${body}><a:normAutofit/></a:bodyPr><a:lstStyle>${levels}</a:lstStyle><a:p>${type === "sldNum" ? `<a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-US"/><a:t>‹#›</a:t></a:fld>` : `<a:r><a:rPr lang="en-US"/><a:t>${text}</a:t></a:r>`}</a:p></p:txBody></p:sp>`;
const shade = (name: string) => `<a:solidFill><a:schemeClr val="${name}"/></a:solidFill>`;
const block = (id: number, at: string, fill: string) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Block ${id}"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr>${at}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${shade(fill)}<a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`;
const one = (size: number, fill: string, { align = "l", bold = 0 } = {}) => `<a:lvl1pPr marL="0" indent="0" algn="${align}"><a:buNone/><a:defRPr sz="${size}" b="${bold}">${shade(fill)}</a:defRPr></a:lvl1pPr>`;

const heading = { id: 2, name: "Title", type: "title", at: box(5, 6, 90, 13), body: `anchor="b"`, text: "Title" };
const layouts: { name: string; type: string; ground?: string; shapes: string }[] = [
  { name: "Title Slide", type: "title", shapes: holder({ id: 2, name: "Title", type: "ctrTitle", at: box(8, 24, 80, 28), body: `anchor="b"`, levels: one(4600, "tx2", { bold: 1 }), text: "Title" }) + holder({ id: 3, name: "Subtitle", type: "subTitle", idx: 1, at: box(8, 55, 80, 18), levels: one(2200, "tx1"), text: "Subtitle" }) },
  { name: "Title and Content", type: "obj", shapes: holder(heading) + holder({ id: 3, name: "Content", idx: 1, at: box(5, 23, 90, 66) }) },
  { name: "Two Content", type: "twoObj", shapes: holder(heading) + holder({ id: 3, name: "Content 1", idx: 1, at: box(5, 23, 43.5, 66) }) + holder({ id: 4, name: "Content 2", idx: 2, at: box(51.5, 23, 43.5, 66) }) },
  { name: "Section Header", type: "secHead", ground: "tx2", shapes: holder({ id: 2, name: "Title", type: "title", at: box(8, 32, 80, 24), body: `anchor="b"`, levels: one(4000, "bg1", { bold: 1 }), text: "Section" }) + holder({ id: 3, name: "Text", type: "body", idx: 1, at: box(8, 58, 80, 16), levels: one(2000, "bg1") }) },
  { name: "Statement", type: "obj", shapes: holder({ id: 2, name: "Title", type: "title", at: box(10, 22, 80, 40), body: `anchor="ctr"`, levels: one(4200, "tx2", { align: "ctr", bold: 1 }), text: "Statement" }) + holder({ id: 3, name: "Text", type: "body", idx: 1, at: box(15, 64, 70, 16), levels: one(2000, "tx1", { align: "ctr" }) }) },
  { name: "Title Only", type: "titleOnly", shapes: holder(heading) },
  { name: "Blank", type: "blank", shapes: "" },
];
const furniture = holder({ id: 21, name: "Footer", type: "ftr", idx: 11, at: box(5, 92.5, 60, 4.5), body: `anchor="ctr"`, levels: one(1100, "tx1") }).replace("<a:t>Text</a:t>", "<a:t></a:t>") + holder({ id: 22, name: "Slide Number", type: "sldNum", idx: 12, at: box(80, 92.5, 15, 4.5), body: `anchor="ctr"`, levels: one(1100, "tx1", { align: "r" }) });

const level = (number: number, margin: number, size: number, sign: string) => `<a:lvl${number}pPr marL="${margin}" indent="-${number === 1 ? 285750 : 257175}" algn="l" defTabSz="914400" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="105000"/></a:lnSpc><a:spcBef><a:spcPts val="${number === 1 ? 900 : 400}"/></a:spcBef><a:buClr><a:schemeClr val="tx2"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="${sign}"/><a:defRPr sz="${size}" kern="1200">${shade("tx1")}<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${number}pPr>`;
const other = (number: number) => `<a:lvl${number}pPr marL="${(number - 1) * 457200}" algn="l" defTabSz="914400"><a:defRPr sz="1800" kern="1200">${shade("tx1")}<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${number}pPr>`;

/** What a table that somebody adds in PowerPoint or in the app looks like, the same as one from `addTable`. */
const tableLook = "{7E1D2F5B-6C0A-4B57-9A3E-50EBB1E0A001}", side = (name: string, line: string) => `<a:${name}>${line}</a:${name}>`, noLine = `<a:ln><a:noFill/></a:ln>`, thinLine = `<a:ln w="6350"><a:solidFill><a:srgbClr val="D4D4D8"/></a:solidFill></a:ln>`;
const words = (name: string, bold = "") => `<a:tcTxStyle${bold}><a:fontRef idx="minor"/><a:schemeClr val="${name}"/></a:tcTxStyle>`;
const tableStyles = `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="${tableLook}"><a:tblStyle styleId="${tableLook}" styleName="Simple"><a:wholeTbl>${words("tx1")}<a:tcStyle><a:tcBdr>${["left", "right", "top"].map(each => side(each, noLine)).join("")}${side("bottom", thinLine)}${side("insideH", thinLine)}${side("insideV", noLine)}</a:tcBdr><a:fill><a:noFill/></a:fill></a:tcStyle></a:wholeTbl><a:firstRow>${words("tx2", ` b="on"`)}<a:tcStyle><a:tcBdr>${side("bottom", `<a:ln w="12700">${shade("tx2")}</a:ln>`)}</a:tcBdr></a:tcStyle></a:firstRow></a:tblStyle></a:tblStyleLst>`;

/** One slide with a title, which `makeSlides` takes out again. */
export function blankSlides(look: DeckLook = {}) {
  const map = look.dark ? `bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2"` : `bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2"`;
  const layoutParts = Object.fromEntries(layouts.flatMap(({ name, type, ground, shapes }, at) => [
    [`ppt/slideLayouts/slideLayout${at + 1}.xml`, { type: "presentationml.slideLayout+xml", content: `<p:sldLayout ${spaces} type="${type}" preserve="1"><p:cSld name="${name}">${ground ? `<p:bg><p:bgPr>${shade(ground)}<a:effectLst/></p:bgPr></p:bg>` : ""}<p:spTree>${group}${shapes}${ground || type === "blank" ? "" : furniture}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` }],
    [`ppt/slideLayouts/_rels/slideLayout${at + 1}.xml.rels`, { content: links([["slideMaster", "../slideMasters/slideMaster1.xml"]]) }],
  ]));
  return pack("ppt/presentation.xml", "presentationml.presentation.main+xml", {
    "ppt/presentation.xml": { content: `<p:presentation ${spaces} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst/><p:sldSz cx="${wide}" cy="${high}"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle>${[1, 2, 3, 4, 5].map(other).join("")}</p:defaultTextStyle></p:presentation>` },
    "ppt/theme/theme1.xml": { type: "theme+xml", content: theme(look) },
    "ppt/slideMasters/slideMaster1.xml": { type: "presentationml.slideMaster+xml", content: `<p:sldMaster ${spaces}><p:cSld><p:bg><p:bgPr>${shade("bg1")}<a:effectLst/></p:bgPr></p:bg><p:spTree>${group}${holder(heading)}${holder({ id: 3, name: "Content", type: "body", idx: 1, at: box(5, 23, 90, 66) })}${furniture}</p:spTree></p:cSld><p:clrMap ${map} accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst>${layouts.map((_, at) => `<p:sldLayoutId id="${2147483649 + at}" r:id="rId${at + 1}"/>`).join("")}</p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l" defTabSz="914400"><a:lnSpc><a:spcPct val="95000"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef><a:buNone/><a:defRPr sz="3000" b="1" kern="1200">${shade("tx2")}<a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle>${level(1, 285750, 2200, "•")}${level(2, 628650, 1900, "–")}${level(3, 971550, 1700, "•")}${level(4, 1314450, 1600, "–")}${level(5, 1657350, 1600, "•")}</p:bodyStyle><p:otherStyle>${[1, 2, 3, 4, 5].map(other).join("")}</p:otherStyle></p:txStyles></p:sldMaster>` },
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": { content: links([...layouts.map((_, at): [string, string] => ["slideLayout", `../slideLayouts/slideLayout${at + 1}.xml`]), ["theme", "../theme/theme1.xml"]]) },
    ...layoutParts,
    "ppt/tableStyles.xml": { type: "presentationml.tableStyles+xml", content: tableStyles },
  }, [["slideMaster", "slideMasters/slideMaster1.xml"], ["theme", "theme/theme1.xml"], ["tableStyles", "tableStyles.xml"]]);
}

/** PowerPoint wants one of these before a slide has notes. */
export const notesMaster = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:notesMaster ${spaces}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${group}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Notes</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:notesStyle><a:lvl1pPr><a:defRPr sz="1200"/></a:lvl1pPr></p:notesStyle></p:notesMaster>`;
export const notesOf = (inside: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:notes ${spaces}><p:cSld><p:spTree>${group}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${inside}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
export const blankSlide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sld ${spaces}><p:cSld><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
