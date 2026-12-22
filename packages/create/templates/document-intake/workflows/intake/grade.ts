import { invoiceSchema, resultSchema, cents, day } from "./validate.ts";

export const expectedSchema = resultSchema.pick({ record: true, status: true });

function sameAmount(a: number, b: number): boolean {
  const left = cents(a), right = cents(b);
  // Wrong invoice totals can still be extracted correctly.
  return Number.isFinite(left) && Number.isFinite(right) ? left === right : a === b;
}

export function grade(output: unknown, expected: unknown) {
  const wanted = expectedSchema.parse(expected);
  const received = resultSchema.safeParse(output);
  const actual = received.data?.record;
  const target = wanted.record;
  const fields = Object.keys(invoiceSchema.shape) as (keyof typeof target)[];
  const flags: { name: string; value: number }[] = fields.map(name => {
    let matches = false;
    if (actual) {
      switch (name) {
        case "invoiceDate":
          matches = day(actual.invoiceDate) === day(target.invoiceDate);
          break;
        case "net":
        case "tax":
        case "total":
          matches = sameAmount(actual[name], target[name]);
          break;
        case "lines":
          matches = actual.lines.length === target.lines.length && actual.lines.every((line, i) => {
            const other = target.lines[i]!;
            return line.description === other.description && line.quantity === other.quantity && sameAmount(line.amount, other.amount);
          });
          break;
        default:
          matches = actual[name] === target[name];
      }
    }
    return { name, value: Number(matches) };
  });
  flags.push({ name: "status", value: Number(received.data?.status === wanted.status) });
  return [{ name: "correct", value: Number(flags.every(score => score.value === 1)) }, ...flags];
}
