import { addressOf, keepHere } from "@/lib/page-uploads";
import { documentKind, documentType, endingOf } from "@/lib/document-kinds";
import { fileIds } from "@/lib/page-file-refs";

// A field for files opens a window of the person's computer. In a try it gets an example in place of that, which never
// leaves the frame, and the page shows it as if it had been sent.

export function takeExamples(note: (words: string) => void) {
  keepHere();
  let count = 0;
  addEventListener("click", event => {
    const { target } = event;
    if (!(target instanceof HTMLInputElement) || target.type !== "file") return;
    event.preventDefault();
    void putExample(target, target.accept.includes("image") ? `photo-${++count}.jpg` : `file-${++count}.pdf`).then(name => note(`An example was chosen: ${JSON.stringify(name)}`));
  }, true);
  // A page can show one by its address too, and the app doesn't have it.
  addEventListener("error", ({ target }) => {
    const [id] = target instanceof HTMLImageElement ? fileIds(target.src) : [];
    if (id && addressOf(id).startsWith("blob:")) (target as HTMLImageElement).src = addressOf(id);
  }, true);
}

/** Puts an example with this name into a field, as if somebody had picked it. */
export async function putExample(field: HTMLInputElement, name: string) {
  const files = new DataTransfer(), type = documentKind(name) || !/^(?:csv|tsv|txt|json|xml|log)$/u.test(endingOf(name)) ? documentType(name) : "text/plain";
  files.items.add(new File([type.startsWith("image/") ? await photo(name, type) : type === "application/pdf" ? pdf : "An example"], name, { type }));
  field.files = files.files;
  field.dispatchEvent(new Event("change", { bubbles: true }));
  return name;
}

/** A picture that says what it is. */
function photo(name: string, type: string) {
  const canvas = document.createElement("canvas"), pen = canvas.getContext("2d")!;
  Object.assign(canvas, { width: 1200, height: 900 });
  pen.fillStyle = "#8fb3a5";
  pen.fillRect(0, 0, 1200, 900);
  pen.fillStyle = "#ffffff";
  Object.assign(pen, { font: "120px sans-serif", textAlign: "center", textBaseline: "middle" });
  pen.fillText(name, 600, 450, 1000);
  return new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), type));
}

/** One page with "An example" on it. */
const words = "BT /F 36 Tf 72 720 Td (An example) Tj ET";
const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>/Contents 4 0 R>>endobj
4 0 obj<</Length ${words.length}>>stream
${words}
endstream endobj
trailer<</Root 1 0 R>>
%%EOF`;
