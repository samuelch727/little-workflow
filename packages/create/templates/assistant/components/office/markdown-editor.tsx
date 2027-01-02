"use client";

import "./markdown.css";
import { Node as TiptapNode, type Content, type Editor } from "@tiptap/core";
import { Image } from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableCell, TableHeader, TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions/placeholder";
import { Fragment, Slice } from "@tiptap/pm/model";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import {
  BoldIcon, Code2Icon, CodeIcon, FileCode2Icon, ItalicIcon, LinkIcon, ListChecksIcon, ListIcon, ListOrderedIcon, PlusIcon, QuoteIcon, Redo2Icon, StrikethroughIcon, TableIcon, Undo2Icon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { assistant as name } from "@/lib/brand";
import { mapOffset } from "@/lib/live/sequences";
import { charts, flowchart } from "@/lib/drawings";
import type { Editable, LiveStatus } from "@/lib/live/session";
import { blocksOf } from "@/lib/office/markdown";
import { nodeOf, textOf, type Node } from "@/lib/office/markdown-nodes";
import { asPicture, pickFiles } from "@/lib/pictures";
import { DrawnCode } from "./markdown-drawings";
import { keys, TableSizes, Tool, Toolbar, ToolGap, ToolMenu } from "./toolbar";
import { live, MarkdownDoc, OthersInside, type Cursor } from "./markdown-doc";

/** Markdown that the editor has no place for, such as HTML. It stays as it is written. */
const Source = TiptapNode.create({
  name: "source", group: "block", content: "text*", marks: "", code: true, defining: true,
  parseHTML: () => [{ tag: "pre[data-source]", preserveWhitespace: "full" as const }],
  renderHTML: () => ["pre", { "data-source": "" }, 0],
});
/** Markdown has one line in a cell. */
const cell = { content: "paragraph" };

const styles = [["Text", 0], ["Heading 1", 1], ["Heading 2", 2], ["Heading 3", 3], ["Heading 4", 4]] as const;

type Props = { document: Editable<string>; status: LiveStatus; mayChange: boolean };

export function MarkdownEditor({ document: open, status, mayChange }: Props) {
  const [asText, setAsText] = useState(false);
  return <div className="flex min-h-full flex-1 flex-col">
    {asText ? <Written {...{ open, mayChange }} onLeave={() => setAsText(false)} /> : <Drawn {...{ open, status, mayChange }} onText={() => setAsText(true)} />}
  </div>;
}

function Drawn({ open, status, mayChange, onText }: { open: Editable<string>; status: LiveStatus; mayChange: boolean; onText: () => void }) {
  const reads = useRef<MarkdownDoc>(undefined);
  /** The text that the editor shows, before what the person writes right now. */
  const shown = useRef(open.state);
  const [problem, setProblem] = useState<string>();

  /** Gives what the person wrote to the document, and shows what others wrote. */
  const join = useCallback((editor: Editor, assistant = false) => {
    // While somebody puts a Chinese word together, the letters under the cursor have to stay.
    if (editor.isDestroyed || editor.view.composing) return;
    const doc = reads.current!, before = shown.current, theirs = open.state, own = doc.textOf(editor.state.doc), changed = own.trimEnd() !== before.trimEnd();
    if (theirs === before) { if (changed) { shown.current = own; open.change(own, "alone"); } return; }
    const joined = changed ? open.kind.merge(before, own, theirs, "editor") : theirs;
    if (joined !== theirs) open.change(joined, "alone");
    const { transaction, changed: places } = doc.show(editor.state, joined);
    shown.current = joined;
    const over = Date.now() + Math.random();
    if (assistant && places.length) { transaction.setMeta(live, { shown: true, written: places, over }); setTimeout(() => { if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(live, { over })); }, 2600); }
    if (transaction.docChanged || assistant) editor.view.dispatch(transaction);
  }, [open]);

  const editor = useEditor({
    immediatelyRender: false, editable: mayChange, shouldRerenderOnTransaction: false,
    extensions: [
      StarterKit.configure({ underline: false, codeBlock: false, link: { openOnClick: !mayChange, defaultProtocol: "https" } }), DrawnCode, Source, TaskList, TaskItem.configure({ nested: true }), Image.configure({ inline: true, allowBase64: true }),
      TableKit.configure({ tableCell: false, tableHeader: false, table: { resizable: false, renderWrapper: true } }), TableCell.extend(cell), TableHeader.extend(cell),
      Placeholder.configure({ placeholder: `Write, or ask ${name}` }), OthersInside.configure({ doc: () => reads.current }),
    ],
    editorProps: {
      attributes: { class: "markdown-page", "aria-label": "Document", spellcheck: "true" },
      clipboardTextParser(text, context, plain, view) {
        const isMarkdown = /^(?:#{1,6} |[-*] |\d+\. |> |```|\|.*\|$)|\*\*\S|\]\(/mu.test(text);
        if (plain || !isMarkdown || context.parent.type.spec.code) return undefined as never;
        try { const nodes = blocksOf(text).filter(block => block.trim()).map(block => view.state.schema.nodeFromJSON(nodeOf(block))); return new Slice(Fragment.from(nodes), nodes[0]?.isTextblock ? 1 : 0, nodes.at(-1)?.isTextblock ? 1 : 0); } catch { return undefined as never; }
      },
      clipboardTextSerializer: ({ content }) => (content.toJSON() as Node[] | null)?.map(node => node.type === "text" ? textOf({ type: "paragraph", content: [node] }) : textOf(node)).join("\n\n") ?? "",
      handlePaste: (_, event) => put([...event.clipboardData?.files ?? []]),
      handleDrop: (_, event, __, moved) => !moved && put([...event.dataTransfer?.files ?? []]),
    },
    // From the first moment on it shows the document. An empty editor would look as if somebody deleted everything.
    onBeforeCreate({ editor }) { reads.current = new MarkdownDoc(editor.schema); shown.current = open.state; editor.options.content = reads.current.docOf(open.state) as unknown as Content; },
    onTransaction({ editor, transaction }) { if (transaction.docChanged && !(transaction.getMeta(live) as object | undefined)) join(editor); },
    onSelectionUpdate({ editor }) { point(editor); },
    onFocus({ editor }) { point(editor); },
  }, [open]);

  function point({ state: { doc, selection } }: Editor) { open.point({ from: reads.current!.pointAt(doc, selection.anchor), to: reads.current!.pointAt(doc, selection.head) } satisfies Cursor); }
  /** Keeps pictures beside the document and shows them at the cursor. */
  function put(files: File[]) {
    const pictures = files.filter(({ type }) => type.startsWith("image/"));
    if (!pictures.length || !mayChange) return false;
    void (async () => {
      setProblem(undefined);
      for (const file of pictures) {
        const response = await fetch(`/api/documents/${open.id}/pictures`, { method: "POST", body: await asPicture(file) }), { address, message } = await response.json() as { address?: string; message?: string };
        if (!address) throw new Error(message);
        editor?.chain().focus().setImage({ src: address, alt: file.name.replace(/\.[^.]+$/u, "") }).run();
      }
    })().catch(error => setProblem((error as Error).message || "The picture could not be added."));
    return true;
  }

  useEffect(() => editor?.setEditable(mayChange), [editor, mayChange]);
  useEffect(() => {
    if (!editor) return;
    const end = open.onChange((_, assistant) => join(editor, assistant)), done = () => setTimeout(() => join(editor));
    const page = editor.view.dom;
    page.addEventListener("compositionend", done);
    join(editor);
    return () => { end(); page.removeEventListener("compositionend", done); };
  }, [editor, open, join]);
  const others = status.others;
  useEffect(() => { if (editor && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(live, { people: others })); }, [editor, others]);

  if (!editor) return null;
  // Only the document scrolls, so the tools stay in sight, also over the keyboard of a phone.
  return <div className="flex min-h-0 flex-1 flex-col">
    {mayChange && <Tools {...{ editor, onText }} onPicture={() => void pickFiles("image/*", true).then(put)} />}
    {problem && <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">{problem}</p>}
    <div className="flex min-h-0 flex-1 scroll-py-6 flex-col overflow-y-auto"><EditorContent editor={editor} className="flex flex-1 flex-col" /></div>
  </div>;
}

function Tools({ editor, onText, onPicture }: { editor: Editor; onText: () => void; onPicture: () => void }) {
  const [link, setLink] = useState<string>();
  const now = useEditorState({ editor, selector: ({ editor }) => ({
    level: editor.isActive("heading") ? Number(editor.getAttributes("heading").level) : 0, bold: editor.isActive("bold"), italic: editor.isActive("italic"), strike: editor.isActive("strike"), code: editor.isActive("code"), link: editor.isActive("link"),
    bullets: editor.isActive("bulletList"), numbers: editor.isActive("orderedList"), tasks: editor.isActive("taskList"), quote: editor.isActive("blockquote"), block: editor.isActive("codeBlock"), table: editor.isActive("table"), undo: editor.can().undo(), redo: editor.can().redo(),
  }) });
  const run = () => editor.chain().focus();
  /** The cursor stays in it, so its text is open. */
  const draw = (language: string, text: string) => run().insertContent({ type: "codeBlock", attrs: { language }, content: [{ type: "text", text }] }).run();
  const save = () => { const to = link?.trim(); setLink(undefined); if (to) run().extendMarkRange("link").setLink({ href: /^(?:[a-z]+:|\/|#)/iu.test(to) ? to : `https://${to}` }).run(); else run().extendMarkRange("link").unsetLink().run(); };
  return <Toolbar label="Write" end={<Tool label="Show the Markdown" onClick={onText}><FileCode2Icon /></Tool>}>
    <Tool label="Undo" keys={keys("Mod+Z")} disabled={!now.undo} onClick={() => run().undo().run()}><Undo2Icon /></Tool>
    <Tool label="Redo" keys={keys("Mod+Shift+Z")} disabled={!now.redo} onClick={() => run().redo().run()}><Redo2Icon /></Tool>
    <ToolGap />
    <ToolMenu label="Style" shown={<span className="w-20 text-left">{styles.find(([, level]) => level === now.level)?.[0] ?? `Heading ${now.level}`}</span>}>
      {styles.map(([label, level]) => <DropdownMenuCheckboxItem key={label} checked={level === now.level} onClick={() => level ? run().setHeading({ level }).run() : run().setParagraph().run()} className={["", "text-lg font-semibold", "text-base font-semibold", "font-semibold", "font-medium"][level]}>{label}</DropdownMenuCheckboxItem>)}
    </ToolMenu>
    <ToolGap />
    <Tool label="Bold" keys={keys("Mod+B")} on={now.bold} onClick={() => run().toggleBold().run()}><BoldIcon /></Tool>
    <Tool label="Italic" keys={keys("Mod+I")} on={now.italic} onClick={() => run().toggleItalic().run()}><ItalicIcon /></Tool>
    <Tool label="Strikethrough" on={now.strike} onClick={() => run().toggleStrike().run()}><StrikethroughIcon /></Tool>
    <Tool label="Code" on={now.code} onClick={() => run().toggleCode().run()}><CodeIcon /></Tool>
    <Tool label="Link" on={now.link} onClick={() => setLink(String(editor.getAttributes("link").href ?? ""))}><LinkIcon /></Tool>
    <ToolGap />
    <Tool label="List" on={now.bullets} onClick={() => run().toggleBulletList().run()}><ListIcon /></Tool>
    <Tool label="Numbered list" on={now.numbers} onClick={() => run().toggleOrderedList().run()}><ListOrderedIcon /></Tool>
    <Tool label="Tasks" on={now.tasks} onClick={() => run().toggleTaskList().run()}><ListChecksIcon /></Tool>
    <Tool label="Quote" on={now.quote} onClick={() => run().toggleBlockquote().run()}><QuoteIcon /></Tool>
    <Tool label="Code block" on={now.block} onClick={() => run().toggleCodeBlock().run()}><Code2Icon /></Tool>
    <ToolGap />
    <ToolMenu label="Insert" shown={<span className="flex items-center gap-1.5"><PlusIcon />Insert</span>}>
      <DropdownMenuItem onClick={onPicture}>Picture</DropdownMenuItem>
      <DropdownMenuSub><DropdownMenuSubTrigger disabled={now.table}>Table</DropdownMenuSubTrigger><DropdownMenuSubContent><TableSizes onPick={(rows, cols) => run().insertTable({ rows, cols }).run()} /></DropdownMenuSubContent></DropdownMenuSub>
      <DropdownMenuItem onClick={() => draw("mermaid", flowchart)}>Flowchart</DropdownMenuItem>
      <DropdownMenuSub><DropdownMenuSubTrigger>Chart</DropdownMenuSubTrigger><DropdownMenuSubContent>{charts.map(([name, text]) => <DropdownMenuItem key={name} onClick={() => draw("little-ui", text)}>{name}</DropdownMenuItem>)}</DropdownMenuSubContent></DropdownMenuSub>
      <DropdownMenuItem onClick={() => run().setHorizontalRule().run()}>Line</DropdownMenuItem>
    </ToolMenu>
    {now.table && <ToolMenu label="Table" on shown={<TableIcon />}>
      <DropdownMenuItem onClick={() => run().addRowAfter().run()}>Add a row below</DropdownMenuItem>
      <DropdownMenuItem onClick={() => run().addColumnAfter().run()}>Add a column at the right</DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => run().deleteRow().run()}>Delete this row</DropdownMenuItem>
      <DropdownMenuItem onClick={() => run().deleteColumn().run()}>Delete this column</DropdownMenuItem>
      <DropdownMenuItem variant="destructive" onClick={() => run().deleteTable().run()}>Delete the table</DropdownMenuItem>
    </ToolMenu>}
    <Dialog open={link !== undefined} onOpenChange={open => { if (!open) setLink(undefined); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Link</DialogTitle></DialogHeader>
        <form className="contents" onSubmit={event => { event.preventDefault(); save(); }}>
          <Input autoFocus inputMode="url" aria-label="Address" placeholder="https://" value={link ?? ""} onChange={({ target }) => setLink(target.value)} />
          <DialogFooter>{now.link && <Button type="button" variant="ghost" onClick={() => { setLink(undefined); run().extendMarkRange("link").unsetLink().run(); }}>Remove</Button>}<Button type="submit">Save</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </Toolbar>;
}

/** The same document as the text that it is. */
function Written({ open, mayChange, onLeave }: { open: Editable<string>; mayChange: boolean; onLeave: () => void }) {
  const [text, setText] = useState(open.state), area = useRef<HTMLTextAreaElement>(null), place = useRef<[number, number]>(undefined), composing = useRef(false), base = useRef(open.state);
  const take = useCallback(() => {
    const field = area.current;
    if (!field || composing.current) return;
    const own = field.value, joined = own === base.current ? open.state : open.kind.merge(base.current, own, open.state, "editor");
    if (joined !== open.state) open.change(joined, "alone");
    place.current = [mapOffset(field.selectionStart, own, joined), mapOffset(field.selectionEnd, own, joined)];
    base.current = joined;
    setText(joined);
  }, [open]);
  useEffect(() => open.onChange(take), [open, take]);
  useLayoutEffect(() => { if (place.current && document.activeElement === area.current) area.current!.setSelectionRange(...place.current); place.current = undefined; }, [text]);
  return <>
    <Toolbar label="Write" end={<Tool label="Show the document" on onClick={onLeave}><FileCode2Icon /></Tool>}><span className="px-2 text-sm text-muted-foreground">Markdown</span></Toolbar>
    <textarea ref={area} aria-label="Markdown" readOnly={!mayChange} value={text} spellCheck={false} className="mx-auto w-full max-w-3xl flex-1 resize-none bg-transparent px-5 py-8 font-mono text-[13px] leading-6 outline-none md:px-10"
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; take(); }}
      onChange={({ target: { value } }) => { setText(value); if (!composing.current) { if (open.state === base.current) { base.current = value; open.change(value, "alone"); } else setTimeout(take); } }} />
  </>;
}
