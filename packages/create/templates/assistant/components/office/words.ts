import type { LocaleProvider } from "@docx-editor.dev/react";
import type { PptxEditor } from "@pptx-editor.dev/react";
import type { ComponentProps } from "react";

// The words in the editors' own menus and dialogs, where ours are plainer. What isn't here keeps the editor's own word.

const around = { inline: "In the line", square: "Text around it", tight: "Text close around it", through: "Text through it", topAndBottom: "Text above and below" };
const sides = { squareLeft: "Text at its right", squareRight: "Text at its left" };

export const documentWords: ComponentProps<typeof LocaleProvider>["i18n"] = {
  contextMenu: { selectAll: "Select all", pasteWithoutFormatting: "Paste only the text", copyFormatting: "Copy the look", pasteFormatting: "Paste the look", insertPageBreak: "Start a new page here", updateField: "Update", updateAllFields: "Update everything", setNumberingValue: "Start at…" },
  dialogs: {
    imageProperties: { title: "Size and place", dimensions: "Size", widthLabel: "Width", heightLabel: "Height", lockAspectRatio: "Keep its shape", altText: "Describe it", altTextPlaceholder: "For people who can't see it", textWrapping: "Text around it" },
    bookmark: { goTo: "Go to", sortLocation: "Place" },
    numberingValue: { title: "Start at…" },
  },
  imageProperties: { hyperlink: "Link", resetNaturalSize: "Original size", position: "Place", positionUnavailable: "It moves with the text." },
  imageAltText: { panelTitle: "Describe it" },
  hyperlinkPopup: { displayTextPlaceholder: "Text", urlLabel: "Link", apply: "Save" },
  imageWrap: { ...around, floatLeft: sides.squareLeft, floatRight: sides.squareRight, behindText: "Behind the text", inFrontOfText: "Over the text", targets: { ...around, ...sides, behind: "Behind the text", inFront: "Over the text" }, menu: { inLineWithText: around.inline, ...sides } },
  table: { repeatHeaderRow: "Repeat on every page", cellFillColor: "Fill", borderColor: "Line color" },
  shape: { pane: { title: "Colors and line", outline: "Line", outlineColor: "Line color", dash: "Kind of line" } },
};

export const slideWords: ComponentProps<typeof PptxEditor.Root>["locale"] = {
  contextMenu: { formatPainter: "Copy the look", clearFormatting: "Plain text", background: "Background…", altText: "Describe it…", link: "Link…", editLayout: "Change the layout" },
  imageAltText: { title: "Describe it", descriptionHelp: "For people who can't see it.", decorative: "It's only decoration", decorativeHelp: "" },
  colors: { keep: "As it is" },
  // The package has these, but its types name them otherwise.
  ...{ equation: { insertTitle: "Formula", editTitle: "Formula", gallery: "Examples", linear: "Write it", notEditable: "This formula has parts that can't be written here. Insert makes a new one." }, link: { apply: "Save", kind: "To", kindWeb: "Website" }, fontDialog: { fields: { fontFamily: "Font", style: "Style", underline: "Underline", color: "Color" } } },
};
