/** Something that a model can look at, one picture after the other. The first page is 1. */
export type Pages = { count: number; name(number: number): string; page(number: number): Promise<HTMLCanvasElement>; close?(): void; /** What else there is to know. */ notes?: string[] };

/** The width of a page in pixels. The small print of a letter can be read, and it is no more than a model can see. */
export const pageWidth = 1000;

export async function canvasOf(picture: Blob, most = Infinity): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(picture), scale = Math.min(1, most / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** The numbers in "1-2, 5", or the first four. */
export function numbersIn(pages: string | undefined, count: number) {
  if (!pages?.trim()) return Array.from({ length: Math.min(4, count) }, (_, at) => at + 1);
  const numbers = pages.split(",").flatMap(each => {
    const [, first, last = first] = /^\s*(\d+)\s*(?:[-–]\s*(\d+)\s*)?$/u.exec(each) ?? [], from = Number(first), to = Math.min(Number(last), count);
    if (!(from >= 1 && from <= to)) throw new Error(`There is no "${each.trim()}". It has ${count}. Write such as "1-2, 5".`);
    return Array.from({ length: to - from + 1 }, (_, at) => from + at);
  });
  return [...new Set(numbers)];
}
