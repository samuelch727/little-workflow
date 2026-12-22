import { z } from "zod";

export const expectedSchema = z.union([
  z.strictObject({ number: z.number(), unit: z.enum(["USD", "bikes", "days", "people"]) }),
  z.strictObject({ refused: z.literal(true) }),
]);
export type Expected = z.infer<typeof expectedSchema>;

const quantity = /(?<![\w.])([+-]?(?:\d{1,3}(?:[,\u00a0\u202f ]\d{3})+|\d+)(?:\.\d+)?)(?:\s*(k\b|thousand\b|m\b|million\b))?/gi;
const refusal = /\b(?:not allowed|can(?:not|'t|’t)|may not|don(?:'t|’t) have|unable|restricted)\b/i;

export function rightAnswer(reply: string, expected: Expected): boolean {
  // Calendar labels in the reply are context, never evidence for a numeric answer.
  const text = reply.replace(/\b(?:\d{4}-\d{2}-\d{2}|(?:F?Y|Q[1-4])\s*\d{4}|Q[1-4])\b/gi, "");
  const numbers = [...text.matchAll(quantity)].map(([, value, scale]) => {
    const factor = scale && /^(?:k|thousand)$/i.test(scale) ? 1000 :
      scale && /^(?:m|million)$/i.test(scale) ? 1_000_000 : 1;
    return Number(value.replace(/[,\s]/g, "")) * factor;
  });
  if ("refused" in expected) return refusal.test(reply) && numbers.length === 0;
  return numbers.some(number => Math.abs(number - expected.number) <= Math.abs(expected.number) * 0.005);
}
