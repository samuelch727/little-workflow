import { z } from "zod";
import { CliError, type Flags } from "./auth.js";

export const agentAttachmentFlags = ["documents-for-model", "image-edge", "max-file-bytes", "earlier-files"] as const;
export const agentAttachmentUsage = "settings set <agent> [--documents-for-model auto|pages|text] [--image-edge 2048|originals] [--max-file-bytes <positive integer>|model] [--earlier-files send|omit]";

const documentLabels = { auto: "Auto", pages: "Page images", text: "Text only" } as const;
const documentsForModel = z.enum(["auto", "pages", "text"]);
const earlierFiles = z.enum(["send", "omit"]);
const attachmentSettings = z.object({
  documentsForModel: documentsForModel.optional(),
  imageEdge: z.literal(2048).nullable().optional(),
  maxFileBytes: z.number().min(1).refine(Number.isInteger).nullable().optional(),
  earlierFiles: earlierFiles.optional(),
});
type AttachmentSettings = z.infer<typeof attachmentSettings>;

export function agentAttachmentPatch(flags: Flags): AttachmentSettings {
  const patch: AttachmentSettings = {};
  if (flags["documents-for-model"] !== undefined) {
    const result = documentsForModel.safeParse(flags["documents-for-model"]);
    if (!result.success) throw new CliError("Use --documents-for-model auto, pages, or text.");
    patch.documentsForModel = result.data;
  }
  const edge = flags["image-edge"];
  if (edge !== undefined) {
    if (edge !== "2048" && edge !== "originals") throw new CliError("Use --image-edge 2048 or originals.");
    patch.imageEdge = edge === "originals" ? null : 2048;
  }
  const max = flags["max-file-bytes"];
  if (max === "model") patch.maxFileBytes = null;
  else if (max !== undefined) {
    const bytes = Number(max);
    // A large integer can be valid, but the JSON number must preserve its exact value.
    if (!/^\d+$/.test(max) || !Number.isInteger(bytes) || bytes < 1 || BigInt(bytes) !== BigInt(max)) {
      throw new CliError("Use --max-file-bytes with an exactly representable positive integer or model.");
    }
    patch.maxFileBytes = bytes;
  }
  if (flags["earlier-files"] !== undefined) {
    const result = earlierFiles.safeParse(flags["earlier-files"]);
    if (!result.success) throw new CliError("Use --earlier-files send or omit.");
    patch.earlierFiles = result.data;
  }
  return patch;
}

export function showAgentAttachments(value: unknown) {
  const result = attachmentSettings.optional().safeParse(value);
  if (!result.success) throw new CliError("LittleDB returned invalid attachment settings.");
  const maxFileBytes = result.data?.maxFileBytes;
  return {
    "Documents for the model": documentLabels[result.data?.documentsForModel ?? "auto"],
    "Images for the model": result.data?.imageEdge === null ? "Originals" : "Up to 2,048 pixels",
    "Largest upload": maxFileBytes == null ? "As large as the model takes" : `${BigInt(maxFileBytes)} bytes`,
    "Earlier files": result.data?.earlierFiles === "omit" ? "Left out" : "Sent again each turn",
  };
}

export function confirmAgentAttachments(value: unknown, patch: AttachmentSettings): AttachmentSettings {
  const saved = attachmentSettings.safeParse(value);
  if (!saved.success || Object.entries(patch).some(([key, requested]) => saved.data[key as keyof AttachmentSettings] !== requested)) {
    throw new CliError("LittleDB did not confirm the attachment settings.");
  }
  return saved.data;
}
