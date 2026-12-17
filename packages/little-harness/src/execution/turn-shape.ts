import type { Output } from "ai";
import type { HarnessEventContext, HarnessInputType } from "../types.js";
import { redactionReasonForMetadataKey, redactTraceText, sanitizeTraceValue } from "../trace/redaction.js";
import type { ResolvedHarnessTraceOptions } from "../trace/types.js";

export function turnShapeContext(
  inputTypes: Readonly<Record<string, HarnessInputType<any, any, any>>> | undefined,
  inputType: string | undefined,
  outputOverride: Output.Output | undefined,
): HarnessEventContext | undefined {
  const inputDefinition = inputType === undefined ? undefined : inputTypes?.[inputType];
  return inputDefinition?.output === undefined && outputOverride === undefined
    ? undefined
    : { turnShape: { inputType, inputDefinition, outputOverride } };
}

/** Keep a full parsed value only when its model text can be retained inline. */
export function parsedOutputContext(value: unknown, text: string, trace: ResolvedHarnessTraceOptions): HarnessEventContext | undefined {
  const { captureModelMessages, maxInlineBytes, previewBytes } = trace.content;
  if (!trace.enabled || !captureModelMessages || previewBytes <= 0 ||
      ["text", "preview", "parsedOutput"].some(key => redactionReasonForMetadataKey(key, trace))) return undefined;

  try {
    const encoder = new TextEncoder();
    if (encoder.encode(text).length > maxInlineBytes || redactTraceText(text, trace).redacted) return undefined;
    const sanitized = sanitizeTraceValue(value, trace);
    if (sanitized.redacted) return undefined;
    const json = JSON.stringify(sanitized.value);
    if (json !== undefined && encoder.encode(json).length <= maxInlineBytes) {
      return { parsedOutput: { value: JSON.parse(json) } };
    }
  } catch { /* Trace capture is optional to the turn. */ }
  return undefined;
}
