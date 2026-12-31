"use client";

import type { Editor } from "@tiptap/core";
import { CodeBlock } from "@tiptap/extension-code-block";
import type { Node } from "@tiptap/pm/model";
import { NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, useEditorState, type NodeViewProps } from "@tiptap/react";
import { CheckIcon, PencilIcon } from "lucide-react";
import { useEffect } from "react";
import { Drawing } from "@/components/drawing";
import { Button } from "@/components/ui/button";
import { isDrawn } from "@/lib/drawings";

/** Code, and what is drawn from it. A drawing shows its text only while the cursor is in it. */
export const DrawnCode = CodeBlock.extend({
  addNodeView() {
    const draw = ReactNodeViewRenderer(DrawnBlock, {
      update: ({ newNode, updateProps }) => { if (!isDrawn(newNode.attrs.language)) return false; updateProps(); return true; },
      // A chart has parts of its own to click on.
      stopEvent: ({ event }) => event.target instanceof Element && event.target.closest("[data-drawing]") !== null,
    });
    return props => isDrawn(props.node.attrs.language) ? draw(props) : undefined as never;
  },
  // A new editor has its cursor in the first text, and that would open a drawing that a document begins with.
  onCreate() { const { $from } = this.editor.state.selection; if (isDrawing($from.parent)) this.editor.commands.setNodeSelection($from.before()); },
  addKeyboardShortcuts() {
    const { editor } = this, own = this.parent?.(), go = (to: Way) => () => mark(editor, to);
    return {
      ...own, ArrowDown: go("down"), ArrowRight: go("right"), ArrowUp: go("up"), ArrowLeft: go("left"),
      Backspace: () => mark(editor, "left", true) || (own?.Backspace?.({ editor }) ?? false), Delete: () => mark(editor, "right", true),
      Enter: () => { const { selection } = editor.state; return marked(selection) ? open(editor, selection.from) : own?.Enter?.({ editor }) ?? false; },
      Escape: () => { const { $from } = editor.state.selection; return isDrawn($from.parent.attrs.language) && close(editor, $from.before()); },
    };
  },
});

type Way = "up" | "down" | "left" | "right";
const isDrawing = (node?: Node | null) => node?.type.name === "codeBlock" && isDrawn(node.attrs.language);
const marked = (selection: Selection) => selection instanceof NodeSelection && isDrawing(selection.node);
/** Its text is not on the page, so the browser would walk past a drawing. The cursor marks it as a whole first, and so does a key that erases. */
function mark(editor: Editor, to: Way, erase = false) {
  const { state: { doc, selection }, view } = editor, { $from, $to, empty } = selection, ahead = to === "down" || to === "right", whole = marked(selection);
  if (whole ? erase : !empty || !$from.parent.isTextblock || !view.endOfTextblock(to)) return false;
  let at = whole ? ahead ? $to : $from : doc.resolve(ahead ? $from.after() : $from.before());
  const next = () => ahead ? at.nodeAfter : at.nodeBefore;
  // Out of a list or a quote that ends here.
  while (!erase && at.depth && !next()) at = doc.resolve(ahead ? at.after() : at.before());
  return isDrawing(next()) && editor.commands.setNodeSelection(ahead ? at.pos : at.pos - next()!.nodeSize);
}

/** Puts the cursor at the end of its text. */
function open(editor: Editor, at: number) {
  const { state: { doc, tr }, view } = editor, node = doc.nodeAt(at);
  if (!node) return false;
  view.dispatch(tr.setSelection(TextSelection.create(doc, at + 1 + node.content.size)));
  view.focus();
  return true;
}
/** Puts the cursor behind it. */
function close(editor: Editor, at: number) {
  const { state: { doc, tr, schema }, view } = editor, end = at + doc.nodeAt(at)!.nodeSize;
  if (!doc.resolve(end).nodeAfter) tr.insert(end, schema.nodes.paragraph!.create());
  view.dispatch(tr.setSelection(Selection.near(tr.doc.resolve(end + 1))));
  view.focus();
  return true;
}

function DrawnBlock({ editor, node, getPos, selected }: NodeViewProps) {
  const isOpen = useEditorState({ editor, selector: ({ editor: { isEditable, state: { selection } } }) => { const at = getPos(); return isEditable && at !== undefined && selection.from > at && selection.to < at + node.nodeSize; } });
  const mayChange = useEditorState({ editor, selector: ({ editor }) => editor.isEditable }), Icon = isOpen ? CheckIcon : PencilIcon;
  // Only now its text has a place on the page.
  useEffect(() => { if (isOpen) editor.commands.scrollIntoView(); }, [editor, isOpen]);
  return <NodeViewWrapper className="drawn" data-open={isOpen || undefined} data-marked={selected && !isOpen || undefined}>
    <div contentEditable={false} data-drawing="">
      <Drawing language={node.attrs.language} source={node.textContent} />
      {mayChange && <Button type="button" variant="outline" size="icon" aria-label={isOpen ? "Done" : "Change"} title={isOpen ? "Done" : "Change"} className="drawn-button max-md:size-9" onMouseDown={event => event.preventDefault()} onClick={() => { const at = getPos(); if (at !== undefined) (isOpen ? close : open)(editor, at); }}><Icon /></Button>}
    </div>
    <NodeViewContent<"pre"> as="pre" spellCheck={false} />
  </NodeViewWrapper>;
}
