import type { UIMessageChunk } from "ai";

/** An answer while the assistant writes it. Whoever comes later reads it from its beginning, as on LittleDB. */
export class LiveAnswer {
  /** The person's message that it answers. */
  readonly message: string;
  #chunks: UIMessageChunk[] = [];
  #end?: { error?: unknown };
  #more = Promise.withResolvers<void>();

  constructor(message: string) {
    this.message = message;
  }

  add(chunk: UIMessageChunk) {
    this.#chunks.push(chunk);
    this.#wake();
  }

  end(error?: unknown) {
    this.#end = { error };
    this.#wake();
  }

  read() {
    const chunks = this.#read();
    return new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        const { value, done } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: () => void chunks.return(),
    });
  }

  async *#read() {
    for (let next = 0; ;) {
      while (next < this.#chunks.length) yield this.#chunks[next++]!;
      if (this.#end?.error) throw this.#end.error;
      if (this.#end) return;
      await this.#more.promise;
    }
  }

  #wake() {
    this.#more.resolve();
    this.#more = Promise.withResolvers();
  }
}
