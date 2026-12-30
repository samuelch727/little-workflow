import type { AnnotationEvent, AnnotationScope } from "@embedpdf/plugin-annotation/react";
import type { FormScope } from "@embedpdf/plugin-form/react";
import { PDF_FORM_FIELD_TYPE, type PdfAnnotationObject } from "@embedpdf/models";
import { fromBase64, toBase64 } from "@/lib/live/bundles";
import { isSameMark, type PdfAnnotation, type PdfMark, type PdfState } from "@/lib/live/pdf";
import type { Editable } from "@/lib/live/session";

const widget = 20, link = 2, popup = 16;
/** The parts of a form and the links are the file's own. */
export const isMark = ({ type }: { type: number }) => type !== widget && type !== link && type !== popup;

/** A text, a choice or a list. */
export const isWritten = (type: number) => type === PDF_FORM_FIELD_TYPE.TEXTFIELD || type === PDF_FORM_FIELD_TYPE.COMBOBOX;

/** The viewer has days, and between the pages they are texts. */
const plain = (annotation: PdfAnnotationObject) => JSON.parse(JSON.stringify(annotation)) as PdfAnnotation;
const withDays = (annotation: PdfAnnotation) => ({ ...annotation, ...Object.fromEntries((["created", "modified"] as const).flatMap(name => typeof annotation[name] === "string" ? [[name, new Date(annotation[name])]] : [])) }) as unknown as PdfAnnotationObject;
const kindOf = (data: Uint8Array) => data[0] === 0x89 ? "image/png" : data[0] === 0x25 ? "application/pdf" : "image/jpeg";

/** Between the viewer of a PDF and the document that everybody has open. */
export class PdfSession {
  #open: Editable<PdfState>;
  #marks?: AnnotationScope;
  #form?: FormScope;
  /** What the viewer shows now, and what was in the file when it was opened. */
  #shown: PdfState;
  #first = new Map<string, PdfMark>();
  #answers: Record<string, string> = {};
  /** What the viewer has in its boxes, as far as this class knows. */
  #filled: Record<string, string> = {};
  /** What this class does to the viewer itself comes back as an event too. */
  #isShowing = false;
  #isFilling = false;
  #watchers = new Set<() => void>();

  constructor(open: Editable<PdfState>) { this.#open = open; this.#shown = { ...open.state, marks: {}, fields: {} }; }

  /** Begins when the viewer has read the marks and the boxes of the file. */
  connect(marks: AnnotationScope, form: FormScope): () => void {
    const begin = () => {
      if (this.#marks) return;
      const all = marks.getAnnotations().map(({ object }) => object).filter(isMark);
      this.#first = new Map(all.map(object => [object.id, { annotation: plain(object) }]));
      this.#answers = form.getFormValues();
      this.#filled = { ...this.#answers };
      this.#marks = marks;
      this.#form = form;
      this.#show(this.#open.state);
      // The pictures among them are needed to put one back that somebody took away.
      if (all.some(({ type }) => type === 13)) marks.exportAnnotations().wait(items => { for (const { annotation, ctx } of items) { const known = this.#first.get(annotation.id), data = ctx && "data" in ctx && ctx.data ? new Uint8Array(ctx.data) : undefined; if (known && data) known.picture = { data: toBase64(data), mediaType: kindOf(data) }; } }, () => {});
    };
    const ends = [
      marks.onAnnotationEvent(event => { if (this.#marks && !this.#isShowing && event.type !== "loaded" && !event.committed) this.#told(event); }),
      form.onFieldValueChange(({ widget: { field } }) => {
        const name = field.name.trim();
        // Texts and choices come through `fill`. The viewer tells them late, and not always in their order.
        if (!this.#form || isWritten(field.type) || field.value === this.#filled[name]) return;
        this.#filled[name] = field.value;
        this.fill(name, field.value);
      }),
      form.onFormReady(begin),
      this.#open.onChange(state => this.#show(state)),
    ];
    return () => { ends.forEach(end => end()); this.#marks = this.#form = undefined; };
  }

  /** What the person did. */
  #told(event: Exclude<AnnotationEvent, { type: "loaded" }>) {
    const { id } = event.annotation, { state } = this.#open, before = state.marks[id];
    if (!isMark(event.annotation)) return;
    let mark: PdfMark | null = null;
    if (event.type !== "delete") {
      const data = event.type === "create" && event.ctx && "data" in event.ctx ? new Uint8Array(event.ctx.data as ArrayBuffer) : undefined;
      const picture = data ? { data: toBase64(data), mediaType: kindOf(data) } : before?.picture;
      const annotation = plain(event.type === "update" ? { ...event.annotation, ...event.patch } as PdfAnnotationObject : event.annotation), author = (before ?? this.#first.get(id))?.annotation.author;
      // Whoever moves a note of somebody else doesn't become its author.
      mark = { annotation: author ? { ...annotation, author } : annotation, ...picture && { picture } };
    } else if (!this.#marks!.getAnnotationById(id) && before === undefined && !this.#first.has(id)) return;
    if (Object.hasOwn(state.marks, id) ? isSameMark(before, mark) : isSameMark(this.#first.get(id), mark)) return;
    this.#change({ ...state, marks: { ...state.marks, [id]: mark } });
  }
  #change(state: PdfState) { this.#shown = { ...this.#shown, marks: state.marks }; this.#open.change(state); }

  /** The person wrote in a box or chose something there. `again` while they go on writing. */
  fill(name: string, value: string, step?: "again") {
    const { state } = this.#open;
    if (value === this.valueOf(name)) return;
    this.#open.change({ ...state, fields: { ...state.fields, [name]: value } }, step);
    this.#watchers.forEach(told => told());
    void this.#fill();
  }
  valueOf(name: string): string { return this.#open.state.fields[name] ?? this.#answers[name] ?? ""; }
  watch = (told: () => void) => { this.#watchers.add(told); const end = this.#open.onChange(told); return () => { this.#watchers.delete(told); end(); }; };

  /** Brings the viewer to what the document is now. */
  #show(state: PdfState) {
    const before = this.#shown, marks = this.#marks;
    if (state.file !== before.file) return;
    this.#shown = { ...state, marks: marks ? state.marks : before.marks };
    this.#isShowing = true;
    if (marks) for (const id of new Set([...Object.keys(before.marks), ...Object.keys(state.marks)])) {
      if (Object.hasOwn(before.marks, id) === Object.hasOwn(state.marks, id) && isSameMark(before.marks[id], state.marks[id])) continue;
      const wanted = Object.hasOwn(state.marks, id) ? state.marks[id]! : this.#first.get(id), there = marks.getAnnotationById(id);
      if (!wanted) { if (there) marks.deleteAnnotation(there.object.pageIndex, id); continue; }
      const annotation = withDays(wanted.annotation);
      if (there) { if (!isSameMark(plain(there.object), wanted.annotation)) marks.updateAnnotation(annotation.pageIndex, id, { ...Object.fromEntries(Object.keys(there.object).map(name => [name, undefined])), ...annotation }); }
      else marks.importAnnotations([{ annotation, ...wanted.picture && { ctx: { data: fromBase64(wanted.picture.data).buffer as ArrayBuffer, mimeType: wanted.picture.mediaType } as never } }]);
    }
    this.#isShowing = false;
    void this.#fill();
  }

  /** Writes the answers into the viewer, one after the other: it takes a moment for each, and people write faster. */
  async #fill() {
    if (this.#isFilling) return;
    this.#isFilling = true;
    for (let form = this.#form; form; form = this.#form) {
      const { fields } = this.#open.state, due = Object.keys({ ...this.#filled, ...fields }).filter(name => this.valueOf(name) !== (this.#filled[name] ?? ""));
      if (!due.length) break;
      const values = Object.fromEntries(due.map(name => [name, this.valueOf(name)]));
      Object.assign(this.#filled, values);
      await new Promise<void>(done => form.setFormValues(values).wait(() => done(), () => done()));
    }
    this.#isFilling = false;
  }
}
