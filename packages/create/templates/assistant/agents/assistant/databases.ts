import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";

// The databases behind the pages. A page keeps in one what people enter, and the person's assistant can ask it, as far as
// that person may read it. Their browser hands each call to the app, and the app does the work, in `lib/databases.ts`.

const database = z.string().describe("Its id, such as st_38423f6c6459, or its name.");

export const databaseChange = z.object({
  database,
  what: z.string().trim().min(1).max(200).describe('What this does, in the person\'s words, such as "Add the 320 lots from stock-list.xlsx". They read it before they allow it, and it stays in the history.'),
  statements: z.array(z.string().min(1)).min(1).describe("Statements in the SQL of this database, run one after the other. All of them are kept, or none."),
  rows: z.object({ document: z.string().describe("The id of an Excel document, or of an Excel file from a page, file_…."), sheet: z.string().optional().describe("The first one, when you leave it out.") }).optional()
    .describe("Takes the rows of a sheet along, as the table `excel` with the names in its first row as columns. So you never write rows of a file yourself."),
});

export const databaseTools = {
  find_databases: withEffect(tool({
    description: "The databases that this person may read, with their tables, the SQL that each takes, and the pages that use them. Their own, and the ones that colleagues share with them.",
    inputSchema: z.object({ database: database.optional().describe("Only this one, by its id or its name.") }),
  }), "read"),
  ask_database: withEffect(tool({
    description: "Ask a database in SQL, such as what ran out, who took something, or how much was used in 90 days. It only reads. Read the databases skill before the first question.",
    inputSchema: z.object({
      database, sql: z.string().describe("One SELECT. You get up to 200 rows, so let it count, add up, group and limit."),
      excel: z.string().optional().describe('Puts every row of the answer into an Excel workbook with this name, such as "Lots that expire in January". The person has it beside the chat, and you get the first rows.'),
    }),
  }), "read"),
  change_database: withEffect(tool({
    description: "Add, change or remove many rows at once, such as those of an Excel file, or correct something that the page can't. First it is tried, and the person sees what it adds, changes and removes. It is done only when they allow it. Say what they decided.",
    inputSchema: databaseChange,
  }), "write"),
};
