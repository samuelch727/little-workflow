/**
 * Work on the same thing, one after the other. Next.js loads each file more than once, so what is going on is kept
 * outside of them, under `name`.
 */
export function oneByOne(name: string) {
  const all = globalThis as unknown as Record<string, Map<string, Promise<unknown>> | undefined>, last = all[name] ??= new Map();
  return <Result>(key: string, work: () => Promise<Result>): Promise<Result> => {
    const next = (last.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    last.set(key, next);
    const end = () => { if (last.get(key) === next) last.delete(key); };
    next.then(end, end);
    return next;
  };
}
