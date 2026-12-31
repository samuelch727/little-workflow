import { useId, type ReactNode } from "react";
import { Field, FieldContent, FieldDescription, FieldLabel, FieldTitle } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

/** `off` says why somebody can't choose it. */
export type Choice = { label: string; who: string; icon: ReactNode; off?: string };

/** One of a few, each with a line that says what it means. `value` is its place in the list. */
export function Choices({ label, choices, value, onChange }: { label: string; choices: Choice[]; value: number; onChange: (value: number) => void }) {
  const id = useId();
  return <RadioGroup aria-label={label} value={value} onValueChange={value => onChange(value as number)}>
    {choices.map(({ label, who, icon, off }, index) => <FieldLabel key={index} htmlFor={`${id}-${index}`}><Field orientation="horizontal" data-disabled={!!off || undefined}>
      <span className="flex size-4 shrink-0 items-center justify-center self-center text-muted-foreground [&_svg]:shrink-0 [&_svg]:size-4 [&_svg[data-stone]]:size-6">{icon}</span>
      <FieldContent><FieldTitle>{label}</FieldTitle><FieldDescription>{off ?? who}</FieldDescription></FieldContent>
      <RadioGroupItem value={index} id={`${id}-${index}`} disabled={!!off} />
    </Field></FieldLabel>)}
  </RadioGroup>;
}
