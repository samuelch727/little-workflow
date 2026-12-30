"use client";

import { PDF_FORM_FIELD_FLAG as flags, type PdfWidgetAnnoObject } from "@embedpdf/models";
import type { AnnotationRendererProps, BoxedAnnotationRenderer } from "@embedpdf/plugin-annotation/react";
import { formRenderers } from "@embedpdf/plugin-form/react";
import { useRef, useSyncExternalStore, type CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { isWritten, type PdfSession } from "./pdf-session";

const toFill = "rounded-[2px] bg-sky-500/12 focus-within:bg-sky-500/20 hover:bg-sky-500/20";

/** The boxes to fill in, a little blue so that a person sees them. For somebody who may only read, they stay as they are. */
export const fieldRenderers = (session: PdfSession, mayChange: boolean): BoxedAnnotationRenderer[] => formRenderers.map(renderer => ({ ...renderer, renderLocked: props => {
  const box = props.currentObject as PdfWidgetAnnoObject, { field } = box, isOpen = mayChange && !(field.flag & flags.READONLY);
  if (isWritten(field.type)) return <Written {...{ session, box, isOpen }} scale={props.scale} />;
  const shown = (isOpen ? box : { ...box, field: { ...field, flag: field.flag | flags.READONLY } }) as AnnotationRendererProps["currentObject"];
  return <div className={cn("size-full", isOpen && toFill)}>{renderer.renderLocked!({ ...props, currentObject: shown })}</div>;
} }));

/** A text or a choice. The viewer would draw it as a picture, which has no Chinese and comes later than the letters are typed. */
function Written({ session, box, isOpen, scale }: { session: PdfSession; box: PdfWidgetAnnoObject; isOpen: boolean; scale: number }) {
  const { field, rect: { size } } = box, name = field.name.trim(), value = useSyncExternalStore(session.watch, () => session.valueOf(name)), goesOn = useRef(false);
  const isLong = Boolean(field.flag & flags.TEXT_MULTIPLINE), cells = "maxLen" in field && field.flag & flags.TEXT_COMB ? field.maxLen : undefined, options = "options" in field ? field.options : undefined;
  // A size of 0 means: as big as the box allows.
  const letters = (box.fontSize || (isLong ? 12 : Math.min(size.height * 0.64, 40))) * scale;
  // A phone zooms into a box with letters under 16 pixels, so they are drawn bigger there and made small again.
  const small = Math.min(1, letters / 16), edge = (box.strokeWidth ?? 0) * scale, cell = cells ? size.width * scale / cells / small : 0;
  const style: CSSProperties = {
    width: `${100 / small}%`, height: `${100 / small}%`, transform: `scale(${small})`, transformOrigin: "0 0", fontSize: letters / small, lineHeight: 1.2, padding: `${(isLong ? edge + 2 * scale : 0) / small}px ${(edge + 2 * scale) / small}px`, color: box.fontColor ?? "#000",
    fontFamily: cells ? "ui-monospace, monospace" : "Helvetica, Arial, sans-serif", ...cells && { letterSpacing: `calc(${cell}px - 1ch)`, paddingLeft: `calc((${cell}px - 1ch) / 2)`, paddingRight: 0 },
  };
  const shared = { "aria-label": name, name, value, style, className: "block resize-none appearance-none border-0 bg-transparent outline-none", onBlur: () => { goesOn.current = false; } };
  const write = (text: string) => { session.fill(name, text, goesOn.current ? "again" : undefined); goesOn.current = true; };
  return <div className="pointer-events-auto relative size-full overflow-hidden" style={{ background: box.color, boxShadow: box.strokeColor && edge ? `inset 0 0 0 ${edge}px ${box.strokeColor}` : undefined }}>
    <div className={cn("absolute inset-0", isOpen && toFill)}>
      {options ? <select {...shared} disabled={!isOpen} onChange={event => { session.fill(name, event.target.value); }}>
        {!options.some(({ label }) => label === value) && <option value={value}>{value}</option>}
        {options.map(({ label }, at) => <option key={at}>{label}</option>)}
      </select> : isLong ? <textarea {...shared} readOnly={!isOpen} onChange={event => write(event.target.value)} /> : <input {...shared} type={field.flag & flags.TEXT_PASSWORD ? "password" : "text"} maxLength={"maxLen" in field ? field.maxLen : undefined} readOnly={!isOpen} onChange={event => write(event.target.value)} />}
    </div>
    {options && isOpen && <svg aria-hidden viewBox="0 0 10 10" className="pointer-events-none absolute top-1/2 right-1 -translate-y-1/2" style={{ width: letters * 0.7, fill: box.fontColor ?? "#000" }}><path d="M1 3h8L5 8z" /></svg>}
  </div>;
}
