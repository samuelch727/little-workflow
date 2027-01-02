import type { FileUIPart } from "ai";
import { useEffect, useRef, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { isOffice } from "@/lib/document-kinds";
import type { Named } from "@/lib/document-links";
import { whyNot } from "@/lib/files";
import { send } from "@/lib/send";
import { upload } from "@/lib/upload";

/**
 * A file in the message box. `address` shows it, and `problem` says why it can't go along. Once it is there, the message
 * carries its `part`. A Word file, a workbook or slides become a `document`, which the assistant can change as well as read.
 */
export type AddedFile = { id: number; filename: string; mediaType: string; address: string; part?: FileUIPart; document?: Named; /** It went along before, so taking it out of the message deletes nothing. */ sent?: boolean; problem?: string };
type Added = Pick<AddedFile, "part" | "document">;

/** The files that go with the person's next message in the conversation `chat`. Each one is on its way as soon as it is added. */
export function useAddedFiles(chat: string) {
  const { assistant } = useAssistant();
  const { name } = useWho();
  const [files, setFiles] = useState<AddedFile[]>([]);
  const sending = useRef(new Map<number, { stop: AbortController; done: Promise<Added | undefined> }>());
  const next = useRef(0);
  useEffect(() => () => { for (const { stop } of sending.current.values()) stop.abort(); }, []);

  function add(added: File[]) {
    for (const file of added) {
      const id = next.current++;
      const stop = new AbortController();
      const address = URL.createObjectURL(file);
      const change = (more: Partial<AddedFile>) => setFiles(files => files.map(each => each.id === id ? { ...each, ...more } : each));
      const give = async (): Promise<Added> => ({ part: await assistant.giveFile(chat, file, address, stop.signal) });
      // One that can't be opened here, such as a file with a password, still goes along as it is.
      const done = (isOffice(file.name) ? upload(file).then((document): Added => ({ document }), give) : give()).then(added => {
        if (stop.signal.aborted) forget(added);
        change(added);
        return added;
      }, error => {
        change({ problem: whyNot(error, name) ?? "It could not be added. Try again." });
        return undefined;
      });
      sending.current.set(id, { stop, done });
      setFiles(files => [...files, { id, filename: file.name, mediaType: file.type, address }]);
    }
  }

  /** Nobody asked for this document in the end. */
  function forget({ document }: Added) { if (document) void send("DELETE", `/api/documents/${document.id}`).catch(() => {}); }

  function remove(id: number) {
    sending.current.get(id)?.stop.abort();
    const file = files.find(each => each.id === id);
    if (file && !file.sent) forget(file);
    sending.current.delete(id);
    setFiles(files => files.filter(each => each.id !== id));
  }

  return {
    files, add, remove,
    /** Waits for the files that are still on their way, also for one that the person adds meanwhile. Undefined when one of them can't go along. */
    async all(): Promise<{ parts: FileUIPart[]; documents: Named[] } | undefined> {
      const all = () => [...sending.current.keys()].join();
      let added: (Added | undefined)[], waited: string;
      do {
        waited = all();
        added = await Promise.all([...sending.current.values()].map(({ done }) => done));
      } while (waited !== all());
      if (added.includes(undefined)) return;
      return { parts: added.flatMap(each => each!.part ?? []), documents: added.flatMap(each => each!.document ?? []) };
    },
    /** Takes the files of a message that did not go after all. */
    async putBack(parts: FileUIPart[], documents: Named[]) {
      const back: AddedFile[] = [
        ...documents.map(document => ({ id: next.current++, filename: document.name, mediaType: "", address: "", document, sent: true })),
        ...await Promise.all(parts.map(async part => ({ id: next.current++, filename: part.filename ?? "", mediaType: part.mediaType, address: await assistant.addressOf(chat, part), part }))),
      ];
      for (const { id, part, document } of back) sending.current.set(id, { stop: new AbortController(), done: Promise.resolve({ part, document }) });
      setFiles(files => [...back, ...files]);
    },
    clear() {
      sending.current.clear();
      setFiles([]);
    },
  };
}
