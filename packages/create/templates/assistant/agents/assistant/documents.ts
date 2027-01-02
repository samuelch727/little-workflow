import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { newDocument } from "../../lib/office/checks.ts";

// Word, Excel and PowerPoint files, PDFs, Markdown and pictures. People and the assistant work on the same file, also at
// the same time. The person's browser hands each call to the app, as it does with `save_page`, so the assistant reaches
// only what that person may open. The app does the work, in `lib/documents.ts`.

const document = z.string().describe("Its id, or its link, such as /documents/3f9a51c0-…");

export const documentTools = {
  find_documents: withEffect(tool({
    description: "The documents this person can open, the one that changed last first: Word, Excel, PowerPoint, PDF, Markdown and pictures.",
    inputSchema: z.object({ words: z.string().optional().describe("Only those with these words in their name or in what they say.") }),
  }), "read"),
  read_document: withEffect(tool({
    description: "Read a document as it is now. Blocks, cells, slides and shapes have the numbers that change_document takes. It also reads a file that somebody put into a page.",
    inputSchema: z.object({
      document: z.string().describe("Its id, or its link, such as /documents/3f9a51c0-…. Of a file from a page, file_…."),
      from: z.int().optional().describe("Word and Markdown: the first block."), to: z.int().optional().describe("The last block."),
      sheet: z.string().optional(), range: z.string().optional().describe('Excel: only these cells, such as "A1:F40".'),
      slide: z.int().optional().describe("PowerPoint: only this slide."),
      pages: z.string().optional().describe('PDF: only these pages, such as "1-3, 7".'),
    }),
  }), "read"),
  make_document: withEffect(tool({
    description: "Make a new document for this person. Give its name and one of word, markdown, sheets, slides, pdf or copy. They watch it grow beside the chat while you write. Read the documents skill first.",
    inputSchema: newDocument,
  }), "write"),
  change_document: withEffect(tool({
    description: "Change a document where it needs it, and leave the rest as it is. All the changes are made, or none. The person sees them at once and can go back. Read the document first, and the documents skill for the changes that each kind takes.",
    inputSchema: z.object({
      document,
      changes: z.array(z.record(z.string(), z.json())).min(1).describe('Such as [{ "block": 3, "markdown": "New words" }] in Word, [{ "sheet": "June", "set": { "B4": 120 } }] in Excel, [{ "slide": 2, "shape": 4, "text": "New words" }] in PowerPoint.'),
    }),
  }), "write"),
  keep_file: withEffect(tool({
    description: "Keep a file that the person gave you in this conversation as a document, such as a PDF to fill in, a photo to put into a letter or a CSV file to work on. A CSV file becomes a workbook.",
    inputSchema: z.object({ name: z.string().describe("The name of the file, as it is in the message. For one in a zip, applicants.zip/Ada_CV.pdf.") }),
  }), "write"),
};
