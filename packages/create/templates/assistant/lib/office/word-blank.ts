import { strToU8, zipSync } from "fflate";

// The Word document that a new one begins from. Its styles are also given to a document that lacks one of them.

const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main", head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const ink = "1F2937", quiet = "595959", accent = "1F4E79";

type Look = { based?: string; next?: string; type?: "paragraph" | "character" | "table"; first?: boolean; paragraph?: string; run?: string; more?: string };
const style = (name: string, { based = "Normal", next, type = "paragraph", first = true, paragraph = "", run = "", more = "" }: Look = {}) => {
  const id = name.replace(/ /gu, "").replace(/^h/u, "H");
  return `<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${name}"/>${based && `<w:basedOn w:val="${based}"/>`}${next ? `<w:next w:val="${next}"/>` : ""}${first ? "<w:qFormat/>" : ""}${paragraph && `<w:pPr>${paragraph}</w:pPr>`}${run && `<w:rPr>${run}</w:rPr>`}${more}</w:style>`;
};
const heading = (level: number, size: number, before: number, after: number, color: string) => style(`heading ${level}`, {
  next: "Normal", paragraph: `<w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="${after}" w:line="259" w:lineRule="auto"/><w:outlineLvl w:val="${level - 1}"/>`, run: `<w:b/><w:bCs/><w:color w:val="${color}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
});
const line = (side: string, size: number, color: string) => `<w:${side} w:val="single" w:sz="${size}" w:space="0" w:color="${color}"/>`;

/** The styles, for a new document and for one without a style that somebody asks for. */
export const wordStyles = () => `${head}<w:styles xmlns:w="${word}">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Microsoft JhengHei"/><w:color w:val="${ink}"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-TW" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
${style("Title", { next: "Normal", paragraph: `<w:keepNext/><w:spacing w:before="0" w:after="200" w:line="240" w:lineRule="auto"/><w:contextualSpacing/>`, run: `<w:b/><w:bCs/><w:color w:val="${accent}"/><w:sz w:val="48"/><w:szCs w:val="48"/>` })}
${style("Subtitle", { next: "Normal", paragraph: `<w:spacing w:before="0" w:after="280"/>`, run: `<w:color w:val="${quiet}"/><w:sz w:val="26"/><w:szCs w:val="26"/>` })}
${heading(1, 32, 360, 120, accent)}${heading(2, 26, 280, 80, accent)}${heading(3, 23, 220, 60, ink)}${heading(4, 22, 180, 40, quiet)}
${style("List Paragraph", { paragraph: `<w:spacing w:after="60"/><w:ind w:left="425"/>` })}
${style("No Spacing", { paragraph: `<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>` })}
${style("Quote", { paragraph: `<w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="BFC8D4"/></w:pBdr><w:ind w:left="284"/>`, run: `<w:color w:val="${quiet}"/>` })}
${style("Caption", { paragraph: `<w:spacing w:before="60" w:after="200"/>`, run: `<w:color w:val="${quiet}"/><w:sz w:val="18"/><w:szCs w:val="18"/>`, first: false })}
${style("Hyperlink", { type: "character", based: "DefaultParagraphFont", run: `<w:color w:val="0B5CAD"/><w:u w:val="single"/>`, first: false })}
${style("Table Grid", { type: "table", based: "TableNormal", first: false, more: `<w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(side => line(side, 4, "BFBFBF")).join("")}</w:tblBorders></w:tblPr>` })}
${style("Simple Table", { type: "table", based: "TableNormal", first: false, paragraph: `<w:spacing w:before="0" w:after="0" w:line="252" w:lineRule="auto"/>`,
  more: `<w:tblPr><w:tblStyleRowBandSize w:val="1"/><w:tblBorders>${line("top", 8, accent)}${line("bottom", 8, accent)}${line("insideH", 4, "D5DBE3")}</w:tblBorders><w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:bCs/><w:color w:val="${accent}"/></w:rPr><w:tcPr><w:tcBorders>${line("bottom", 8, accent)}</w:tcBorders><w:shd w:val="clear" w:color="auto" w:fill="EEF3F8"/></w:tcPr></w:tblStylePr>` })}
</w:styles>`;

const types = (parts: Record<string, string>) => `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(parts).map(([path, type]) => `<Override PartName="/${path}" ContentType="${type}"/>`).join("")}</Types>`;
const links = (all: [type: string, target: string][]) => `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${all.map(([type, target], at) => `<Relationship Id="rId${at + 1}" Type="${type.includes("/") ? type : `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}`}" Target="${target}"/>`).join("")}</Relationships>`;
const office = "application/vnd.openxmlformats-officedocument.";

/** Packs a new Office file: its parts with what each one is, and what the main one points to. */
export function pack(main: string, mainType: string, parts: Record<string, { type?: string; content: string }>, linked: [type: string, target: string][]) {
  const now = `${new Date().toISOString().slice(0, 19)}Z`;
  const at = main.lastIndexOf("/") + 1;
  const all: Record<string, string> = {
    "[Content_Types].xml": types({ [main]: `${office}${mainType}`, "docProps/core.xml": "application/vnd.openxmlformats-package.core-properties+xml", ...Object.fromEntries(Object.entries(parts).filter(([path, { type }]) => type && path !== main).map(([path, { type }]) => [path, type!.startsWith("application/") ? type! : `${office}${type}`])) }),
    "_rels/.rels": links([["officeDocument", main], ["http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"]]),
    "docProps/core.xml": `${head}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`,
    [`${main.slice(0, at)}_rels/${main.slice(at)}.rels`]: links(linked),
    ...Object.fromEntries(Object.entries(parts).map(([path, { content }]) => [path, content.startsWith("<?xml") ? content : head + content])),
  };
  return zipSync(Object.fromEntries(Object.entries(all).map(([path, content]) => [path, strToU8(content)])));
}
export { links };

export const blankWord = () => pack("word/document.xml", "wordprocessingml.document.main+xml", {
  "word/document.xml": { content: `<w:document xmlns:w="${word}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1304" w:right="1304" w:bottom="1304" w:left="1304" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  "word/styles.xml": { type: "wordprocessingml.styles+xml", content: wordStyles() },
  "word/settings.xml": { type: "wordprocessingml.settings+xml", content: `<w:settings xmlns:w="${word}"><w:zoom w:percent="100"/><w:defaultTabStop w:val="708"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>` },
}, [["styles", "styles.xml"], ["settings", "settings.xml"]]);
