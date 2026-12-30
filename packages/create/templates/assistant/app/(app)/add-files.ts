import type { FileUIPart } from "ai";
import { useEffect, useRef, useState } from "react";
import { useAssistant, useWho } from "@/components/assistant";
import { whyNot } from "@/lib/files";

/** A file in the message box. `address` shows it, `part` is what the message carries once it is there, and `problem` says why it can't go along. */
export type AddedFile = { id: number; filename: string; mediaType: string; address: string; part?: FileUIPart; problem?: string };

/** The files that go with the person's next message in the conversation `chat`. Each one is on its way as soon as it is added. */
export function useAddedFiles(chat: string) {
  const { assistant } = useAssistant();
  const { name } = useWho();
  const [files, setFiles] = useState<AddedFile[]>([]);
  const sending = useRef(new Map<number, { stop: AbortController; done: Promise<FileUIPart | undefined> }>());
  const next = useRef(0);
  useEffect(() => () => { for (const { stop } of sending.current.values()) stop.abort(); }, []);

  function add(added: File[]) {
    for (const file of added) {
      const id = next.current++;
      const stop = new AbortController();
      const address = URL.createObjectURL(file);
      const change = (more: Partial<AddedFile>) => setFiles(files => files.map(each => each.id === id ? { ...each, ...more } : each));
      const done = assistant.giveFile(chat, file, address, stop.signal).then(part => {
        change({ part });
        return part;
      }, error => {
        change({ problem: whyNot(error, name) ?? "It could not be added. Try again." });
        return undefined;
      });
      sending.current.set(id, { stop, done });
      setFiles(files => [...files, { id, filename: file.name, mediaType: file.type, address }]);
    }
  }

  function remove(id: number) {
    sending.current.get(id)?.stop.abort();
    sending.current.delete(id);
    setFiles(files => files.filter(each => each.id !== id));
  }

  return {
    files, add, remove,
    /** Waits for the files that are still on their way. Undefined when one of them can't go along. */
    async all() {
      const parts = await Promise.all([...sending.current.values()].map(({ done }) => done));
      return parts.includes(undefined) ? undefined : parts as FileUIPart[];
    },
    /** Takes the files of a message that did not go after all. */
    async putBack(parts: FileUIPart[]) {
      const back = await Promise.all(parts.map(async part => ({ id: next.current++, filename: part.filename ?? "", mediaType: part.mediaType, address: await assistant.addressOf(chat, part), part })));
      for (const { id, part } of back) sending.current.set(id, { stop: new AbortController(), done: Promise.resolve(part) });
      setFiles(files => [...back, ...files]);
    },
    clear() {
      sending.current.clear();
      setFiles([]);
    },
  };
}
