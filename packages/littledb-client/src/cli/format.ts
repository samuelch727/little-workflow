export const dollars = (x: number) =>
  Math.abs(x) >= 0.01 || x === 0 ? `$${x.toFixed(2)}` : `$${x.toFixed(6)}`;

export function tableCell(value: string | number | boolean | null | undefined) {
  return value == null ? "—" : String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => JSON.stringify(character).slice(1, -1));
}
