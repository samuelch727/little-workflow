import { defineComponentSpec } from "@little-ui/catalog";
import { z } from "zod";

// The parts of a page for photos and other files. Each page keeps its own, apart from everything else in the app, and a
// file opens only for those to whom the page shows it. The app's side is in `lib/page-files.ts`.

const file = { id: z.string(), name: z.string(), type: z.string(), size: z.number().describe("In bytes.") };

export const fileInputSpec = defineComponentSpec({
  name: "FileInput",
  description: "Takes photos and other files, on a phone also from the camera. Only in a saved page, whose function gets the list with `actions.save`. The pages-that-save skill says how.",
  props: z.object({
    label: z.string().optional().describe("Visible label. Always give one."),
    value: z.array(z.object(file)).optional().describe("The files that are in it. Begin with `[]`."),
    photos: z.boolean().default(false).describe("Takes only photos."),
    single: z.boolean().default(false).describe("One file, still in a list. Another one takes its place."),
    original: z.boolean().default(false).describe("Keeps photos as they are, for print. Otherwise they get smaller, and lose the place where they were taken."),
    description: z.string().optional().describe("One line of help under the control."),
    disabled: z.boolean().default(false),
  }),
  events: { onChange: { description: "A file was added or taken away. Receives the whole list.", args: [z.array(z.object(file))] } },
  examples: ['<FileInput label="Photos" photos value={photos} onChange={setPhotos} />'],
});

export const filesSpec = defineComponentSpec({
  name: "Files",
  description: "Shows what people put into a FileInput: photos small, other files by their name. A press opens one, where it can also be downloaded.",
  props: z.object({
    files: z.union([z.array(z.object({ ...file, type: file.type.optional(), size: file.size.optional() })), z.string()]).optional().describe("The list, or the JSON of it, as it is in the database."),
    large: z.boolean().default(false).describe("Large photos, for a page that is about them."),
  }),
  examples: ["<Files files={report.photos} />"],
});
