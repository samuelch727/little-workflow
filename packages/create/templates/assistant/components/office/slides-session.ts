import type { CollaborationDocumentPort, CollaborationLocalSelection, CollaborationRemoteSelection, CollaborationStatusSnapshot, EditorCollaborationSession } from "@pptx-editor.dev/core/editor";
import type { PackagePart } from "@pptx-editor.dev/core/store";
import { assistant } from "@/lib/brand";
import { anyId } from "@/lib/line";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { SlidesState } from "@/lib/live/slides";
import { indexOf, type Node } from "@/lib/live/trees";
import type { Here } from "@/lib/rooms";
import { colorOf } from "./live";
import { assistantColor, assistantStays, movedOffset, stepPause } from "./shared";

type Selection = CollaborationLocalSelection;
type Listener = (selections: readonly CollaborationRemoteSelection[]) => void;
const ready: CollaborationStatusSnapshot = { status: "ready", reason: undefined, lastFailure: undefined };

/** Connects the slides editor with a deck that others change too. Shapes and texts have the same ids on every screen. */
export class SlidesSession implements EditorCollaborationSession {
  readonly documentId: string;
  readonly sessionId = anyId();
  readonly identity: { actorId: string; name: string };
  readonly #open: Editable<SlidesState>;
  readonly #watchers = new Set<Listener>();
  #port?: CollaborationDocumentPort;
  #others: Here[] = [];
  #assistant?: CollaborationRemoteSelection;
  #timer?: ReturnType<typeof setTimeout>;
  /** Where the person's own cursor went with what the others wrote before it. */
  #move: { from: Selection; to: Selection } | null = null;
  #changedAt = 0;

  constructor(open: Editable<SlidesState>, me: { id: string; name: string }) {
    this.#open = open;
    this.documentId = open.id;
    this.identity = { actorId: me.id, name: me.name };
  }

  attach(port: CollaborationDocumentPort) {
    this.#port = port;
    const end = port.subscribeLocal(({ after, merged, returned }) => {
      const now = Date.now(), again = merged || returned || now - this.#changedAt < stepPause;
      this.#changedAt = now;
      this.#open.change(after, again ? "again" : undefined);
    });
    this.#show();
    const ends = this.#open.onChange((_, byAssistant) => {
      const before = port.package();
      this.#show();
      if (byAssistant) this.#follow(before, port.package());
    });
    return () => { end(); ends(); clearTimeout(this.#timer); this.#port = undefined; };
  }
  get attached() { return this.#port !== undefined; }

  /** Puts the deck as it is now into the editor, but only the parts of it that are others. */
  #show() {
    const port = this.#port, { state } = this.#open;
    if (!port) return;
    const shown = port.package(), parts = [...state.parts].filter(([name, part]) => !same(shown.parts.get(name), part)).map(([, part]) => part), removed = [...shown.parts.keys()].filter(name => !state.parts.has(name));
    if (!parts.length && !removed.length) return;
    // The editor asks for the cursor while it takes the parts.
    if (this.#move) this.#move = movedIn(this.#move, textsOf(shown, this.#move.to), textsOf(state, this.#move.to));
    const done = port.applyRemoteParts(parts, removed);
    if (!done.ok) console.error("The change of somebody else does not show.", done.rejection);
    this.#tell();
  }
  /** Shows for a moment what the assistant changed. */
  #follow(before: SlidesState, after: SlidesState) {
    for (const [part, now] of after.parts) {
      const was = before.parts.get(part);
      if (now.kind !== "xml" || !/^\/?ppt\/slides\/slide\d+\.xml$/u.test(part) || same(was, now)) continue;
      const known = was?.kind === "xml" ? indexOf(was.xml.root as unknown as Node) : undefined;
      const shapes = [...indexOf(now.xml.root as unknown as Node).values()].filter(node => shapeNames.has(node.local as string) && known?.get(node.id) !== node).map(({ id }) => id);
      if (!shapes.length) continue;
      this.#assistant = { actorId: "assistant", name: assistant, color: assistantColor, selection: { kind: "shapes", part, shapes } as Selection };
      this.#tell();
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => { this.#assistant = undefined; this.#tell(); }, assistantStays);
      return;
    }
  }

  follow({ others }: LiveStatus) {
    if (others === this.#others) return;
    this.#others = others;
    this.#tell();
  }
  #tell() { const selections = this.remoteSelections(); for (const watcher of this.#watchers) watcher(selections); }

  setLocalSelection(selection: Selection | null) {
    this.#move = selection && { from: selection, to: selection };
    this.#open.point(selection);
  }
  remoteSelectionMove = () => this.#move;
  remoteSelections() {
    const people = this.#others.flatMap(({ page, person, name, cursor }) => isSelection(cursor) ? [{ actorId: page, name: name.split(" ")[0]!, color: colorOf(person), selection: cursor }] : []);
    return this.#assistant ? [...people, this.#assistant] : people;
  }
  subscribeRemoteSelections(watcher: Listener) { this.#watchers.add(watcher); return () => void this.#watchers.delete(watcher); }

  // The app shows who else is here.
  participants = () => [{ ...this.identity, isLocal: true }];
  subscribeParticipants = () => () => {};

  canUndo = () => this.#open.canUndo;
  canRedo = () => this.#open.canRedo;
  undo = () => { this.#changedAt = 0; return this.#open.undo(); };
  redo = () => this.#open.redo();

  // Without a connection the person goes on, and the document sends it later.
  status = () => ready.status;
  statusSnapshot = () => ready;
  subscribeStatus = () => () => {};
  destroy() { this.#watchers.clear(); }
}

const shapeNames = new Set(["sp", "pic", "graphicFrame", "cxnSp", "grpSp"]);
const same = (one: PackagePart | undefined, other: PackagePart) => one === other || one !== undefined && (one.kind === "xml" ? other.kind === "xml" && one.xml.root === other.xml.root : other.kind === "binary" && one.bytes === other.bytes);
const isPoint = (point: unknown) => typeof (point as { node?: unknown } | undefined)?.node === "string" && typeof (point as { offset?: unknown }).offset === "number";
const isSelection = (cursor: unknown): cursor is Selection => {
  const { kind, part, shapes, anchor, head } = (cursor ?? {}) as Record<string, unknown>;
  return typeof part === "string" && (kind === "shapes" ? Array.isArray(shapes) && shapes.every(id => typeof id === "string") : kind === "text" && isPoint(anchor) && isPoint(head));
};

type Texts = { anchor?: string; head?: string };
function textsOf(state: SlidesState, selection: Selection): Texts {
  const part = state.parts.get(selection.part);
  if (selection.kind !== "text" || part?.kind !== "xml") return {};
  const nodes = indexOf(part.xml.root as unknown as Node), text = (id: string) => { const node = nodes.get(id); return node && (node.value ?? ""); };
  return { anchor: text(selection.anchor.node), head: text(selection.head.node) };
}
function movedIn({ from, to }: { from: Selection; to: Selection }, before: Texts, after: Texts) {
  if (to.kind !== "text") return null;
  const [anchor, head] = [movedOffset(to.anchor.offset, before.anchor, after.anchor), movedOffset(to.head.offset, before.head, after.head)];
  return anchor === undefined || head === undefined ? null : { from, to: { ...to, anchor: { ...to.anchor, offset: anchor }, head: { ...to.head, offset: head } } };
}
