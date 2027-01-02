import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";

// The assistant sees what the person sees. Their browser draws it once more, where nobody notices, and gives back
// pictures of it. So it is drawn by the same parts as on the screen, with only what this person may open.

export const lookTools = {
  look: withEffect(tool({
    description: "See a document, a page or an interface as this person sees it. You get pictures: the pages of a Word document or a PDF, slides, the cells and charts of a sheet, a page, what you drew with show_ui, also a game or a map, or a photo that somebody put into a page. It also shows you a file that the person gave you, such as a scan.",
    inputSchema: z.object({
      at: z.string().describe("The id or the link of a document, a pageId, the uiId of what you drew in this conversation, or the id of a file from a page, file_…. For several photos, their ids with a space between. For a file that the person gave you, its name, and for one in a zip applicants.zip/Ada_CV.pdf."),
      pages: z.string().optional().describe('Only these pages, slides, photos or parts, such as "3" or "1-2, 5". Without it you see the first four, and the answer says how many there are.'),
      sheet: z.string().optional().describe("Excel: this sheet, and not the one that opens first."),
      range: z.string().optional().describe('Excel: only these cells, such as "A1:F40".'),
      phone: z.boolean().optional().describe("Pages and interfaces: as wide as on a phone."),
    }),
  }), "read"),
};
