/** What a browser shows and Office doesn't becomes a PNG. Everything else stays as it is. */
export async function asPicture(file: File): Promise<File> {
  if (/^image\/(?:png|jpeg|gif)$/u.test(file.type)) return file;
  const picture = await createImageBitmap(file).catch(() => { throw new Error(`"${file.name}" is not a picture that this browser can read.`); });
  const canvas = Object.assign(document.createElement("canvas"), { width: picture.width, height: picture.height });
  canvas.getContext("2d")!.drawImage(picture, 0, 0);
  const made = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/png"));
  if (!made) throw new Error(`"${file.name}" could not be read.`);
  return new File([made], `${file.name.replace(/\.[^.]+$/u, "")}.png`, { type: "image/png" });
}

/** Lets the person pick files. Nothing comes back when they change their mind. */
export function pickFiles(accept: string, multiple = false): Promise<File[]> {
  return new Promise(done => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept, multiple });
    input.addEventListener("change", () => done([...input.files ?? []]));
    input.addEventListener("cancel", () => done([]));
    input.click();
  });
}
