import type { CollaborationEditorPosition, CollaborationLocalSelection, CollaborationRemoteSelection, CollaborationSelectionMove, CollaborationStatusSnapshot, EditorCollaborationSession } from "@docx-editor.dev/core/collaboration";
import type { CollaborationDocumentPort, CollaborationParagraph } from "@docx-editor.dev/core/collaboration/replication";
import { ORIGIN_IDS, TreePackageStore } from "@docx-editor.dev/core/store";
import { assistant } from "@/lib/brand";
import { anyId } from "@/lib/line";
import type { Editable, LiveStatus } from "@/lib/live/session";
import type { WordState } from "@/lib/live/word";
import type { Here } from "@/lib/rooms";
import { colorOf } from "./live";
import { assistantColor, assistantStays, movedOffset, stepPause } from "./shared";

/** What the others know of a cursor. The parts of a document have the same ids on every screen. */
type Point = { node: string; at: number };
type Cursor = { from: Point; to: Point; cells?: boolean };
const isPoint = (point: unknown): point is Point => typeof (point as Point)?.node === "string" && typeof (point as Point).at === "number";

const ready: CollaborationStatusSnapshot = { status: "ready", reason: undefined, lastFailure: undefined };
const other = ORIGIN_IDS.mutationRemote;

/** Connects the Word editor with a document that others change too. */
export class WordSession implements EditorCollaborationSession {
  readonly documentId: string;
  readonly sessionId = anyId();
  readonly identity: { actorId: string; name: string };
  readonly #open: Editable<WordState>;
  readonly #watchers = new Set<(selections: readonly CollaborationRemoteSelection[]) => void>();
  #port?: CollaborationDocumentPort;
  #store?: TreePackageStore;
  #others: Here[] = [];
  /** Where the person's own cursor went with what the others wrote before it. */
  #move: CollaborationSelectionMove | null = null;
  #mayChange = false;
  #changedAt = 0;
  #count = 0;

  constructor(open: Editable<WordState>, me: { id: string; name: string }) {
    this.#open = open;
    this.documentId = open.id;
    this.identity = { actorId: me.id, name: me.name };
  }

  attach(port: CollaborationDocumentPort) {
    this.#port = port;
    const { store, end } = watch(port, ({ origin }) => {
      if (origin === other) return;
      const now = Date.now(), again = now - this.#changedAt < stepPause;
      this.#changedAt = now;
      this.#open.change(store.currentPackage(), again ? "again" : undefined);
    });
    this.#store = store;
    this.#show();
    const ends = this.#open.onChange((_, byAssistant) => {
      const before = byAssistant ? new Map(port.paragraphs().map(({ nodeId, text }) => [nodeId, text])) : undefined;
      this.#show();
      if (before) this.#follow(port.paragraphs().findLast(({ nodeId, text }) => before.get(nodeId) !== text));
    });
    return () => { end(); ends(); clearTimeout(this.#timer); this.#port = this.#store = undefined; };
  }
  get attached() { return this.#port !== undefined; }

  /** Shows for a moment where the assistant wrote. */
  #follow(last?: CollaborationParagraph) {
    if (!last) return;
    const at = { paragraphId: last.paragraphId, nodeId: last.nodeId, offset: last.text.length };
    this.#assistant = { actorId: "assistant", name: assistant, color: assistantColor, anchor: at, head: at };
    this.#tell();
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { this.#assistant = undefined; this.#tell(); }, assistantStays);
  }
  #assistant?: CollaborationRemoteSelection;
  #timer?: ReturnType<typeof setTimeout>;

  /** Puts the document as it is now into the editor. */
  #show() {
    const state = this.#open.state;
    if (!this.#port || state === this.#store!.currentPackage()) return;
    const move = this.#move, text = (point: CollaborationEditorPosition) => this.#port!.paragraphByNodeId(point.nodeId)?.text;
    const texts = move && { anchor: text(move.to.anchor), head: text(move.to.head) };
    const shown = this.#port.applyRemotePackage(state, { origin: other, actorId: other, operationId: `${this.sessionId}.${++this.#count}` });
    if (move && move === this.#move) {
      const moved = (end: "anchor" | "head") => { const point = move.to[end], offset = movedOffset(point.offset, texts![end], text(point)); return offset === undefined ? undefined : { ...point, offset }; };
      const anchor = moved("anchor"), head = moved("head");
      this.#move = anchor && head ? { from: move.from, to: { anchor, head } } : null;
    }
    if (!shown.ok) console.error(`The change of somebody else does not show: ${shown.reason}`);
    this.#tell();
  }

  follow({ others }: LiveStatus, mayChange: boolean) {
    this.#mayChange = mayChange;
    if (others === this.#others) return;
    this.#others = others;
    this.#tell();
  }
  #tell() { const selections = this.remoteSelections(); for (const watcher of this.#watchers) watcher(selections); }

  setLocalSelection(selection: CollaborationLocalSelection | null) {
    const at = ({ paragraphId, offset }: CollaborationLocalSelection["anchor"]): CollaborationEditorPosition | undefined => { const nodeId = this.#port?.paragraphByStableId(paragraphId)?.nodeId; return nodeId === undefined ? undefined : { nodeId, offset }; };
    const [anchor, head] = selection ? [at(selection.anchor), at(selection.head)] : [];
    this.#move = anchor && head ? { from: { anchor, head }, to: { anchor, head } } : null;
    if (anchor && head) this.#open.point({ from: { node: anchor.nodeId, at: anchor.offset }, to: { node: head.nodeId, at: head.offset }, ...selection!.kind === "cells" && { cells: true } } satisfies Cursor);
  }
  remoteSelectionMove = () => this.#move;
  remoteSelections() {
    const people = this.#others.flatMap(({ page, person, name, cursor }): CollaborationRemoteSelection[] => {
      const { from, to, cells } = (cursor ?? {}) as Partial<Cursor>;
      if (!isPoint(from) || !isPoint(to)) return [];
      const [anchor, head] = [this.#place(from), this.#place(to)];
      return anchor && head ? [{ actorId: page, name: name.split(" ")[0]!, color: colorOf(person), anchor, head, ...cells && { kind: "cells" } }] : [];
    });
    return this.#assistant ? [...people, this.#assistant] : people;
  }
  #place({ node, at }: Point) {
    const found = this.#port?.paragraphByNodeId(node);
    return found && { paragraphId: found.paragraphId, nodeId: node, offset: Math.min(at, found.text.length) };
  }
  subscribeRemoteSelections(watcher: (selections: readonly CollaborationRemoteSelection[]) => void) { this.#watchers.add(watcher); return () => void this.#watchers.delete(watcher); }

  // The app shows who else is here.
  participants = () => [{ ...this.identity, isLocal: true }];
  subscribeParticipants = () => () => {};

  gateOperations = () => this.#mayChange ? null : "collaboration-session-not-ready" as const;
  canUndo = () => this.#open.canUndo;
  canRedo = () => this.#open.canRedo;
  undo = () => { this.#changedAt = 0; return this.#open.undo(); };
  redo = () => this.#open.redo();
  flushPendingJournals() { this.#port?.flushPendingJournals(); }

  // Without a connection the person goes on, and the document sends it later.
  status = () => ready.status;
  statusSnapshot = () => ready;
  subscribeStatus = () => () => {};
  destroy() { this.#watchers.clear(); }
}

/** The port tells that something changed, and the store behind it has the document. They meet where the port subscribes. */
function watch(port: CollaborationDocumentPort, changed: (change: { origin: string }) => void) {
  const { subscribe } = TreePackageStore.prototype;
  let store: TreePackageStore | undefined;
  TreePackageStore.prototype.subscribe = function (listener) { store = this; return subscribe.call(this, listener); };
  try {
    const end = port.subscribe(changed);
    if (!store) throw new Error("The Word editor does not show its document any more. Look at what is new in @docx-editor.dev/core.");
    return { store, end };
  } finally { TreePackageStore.prototype.subscribe = subscribe; }
}
