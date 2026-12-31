type Props<Value> = { name: string; value: Value; options: readonly (readonly [words: string, value: Value])[]; onChange: (value: Value) => void };

/** One of two answers, side by side. */
export function Either<Value>({ name, value, options, onChange }: Props<Value>) {
  return <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
    {options.map(([words, to]) => <label key={words}
      className="grid h-8 cursor-pointer place-items-center rounded-md text-sm text-muted-foreground transition-colors has-checked:bg-background has-checked:font-medium has-checked:text-foreground has-checked:shadow-raised has-focus-visible:ring-3 has-focus-visible:ring-ring/50 max-md:h-10">
      <input type="radio" name={name} className="sr-only" checked={value === to} onChange={() => onChange(to)} />{words}
    </label>)}
  </div>;
}
