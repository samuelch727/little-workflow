import { HistoryIcon, MinusIcon, PencilIcon, PlusIcon, TableIcon, type LucideIcon } from "lucide-react";
import { inSentence, isMoment, momentWords } from "@/lib/dates";
import { fileNames } from "@/lib/page-file-refs";
import type { Changed, Row } from "@/lib/store";
import { cn } from "@/lib/utils";

// What changed in a database, or what would: in the history of it, and on the card where the assistant asks first.

const kinds: Record<Changed["change"], [icon: LucideIcon, color: string, words: (count: string) => string]> = {
  added: [PlusIcon, "text-(--chart-2)", count => `${count} added to`],
  changed: [PencilIcon, "text-(--chart-1)", count => `${count} changed in`],
  removed: [MinusIcon, "text-destructive", count => `${count} removed from`],
  shaped: [TableIcon, "text-muted-foreground", () => "Table changed:"],
};

/** For each table how many rows, and the first of them, `most` at the most. */
export function Changes({ changes, most = 5 }: { changes: Changed[]; most?: number }) {
  return <ul className="grid gap-3">
    {changes.map(({ table, change, count, first }) => {
      const [Icon, color, words] = kinds[change], shown = first.slice(0, most), more = count - shown.length;
      // All of it was put back at once, so there is no table, and the words are the moment of the copy.
      if (!table) return <li key="back" className="flex items-center gap-1.5 font-medium"><HistoryIcon aria-hidden className={cn("size-3.5 shrink-0", color)} />As it was {inSentence(momentWords(first[0]!.sql!))}</li>;
      return <li key={`${table} ${change}`} className="grid min-w-0 gap-1">
        <p className="flex items-center gap-1.5 font-medium"><Icon aria-hidden className={cn("size-3.5 shrink-0", color)} /><span className="truncate">{words(count.toLocaleString("en-GB"))} {table}</span></p>
        <ul className="grid gap-0.5 pl-5 text-[13px] text-muted-foreground">
          {shown.map(({ before, after, sql }, at) => <li key={at} className={cn("wrap-anywhere", sql && "line-clamp-3 font-mono text-xs")}>{sql ?? (change === "changed" ? <Difference before={before!} after={after!} /> : inWords((after ?? before)!))}</li>)}
          {more > 0 && <li>and {more.toLocaleString("en-GB")} more</li>}
        </ul>
      </li>;
    })}
  </ul>;
}

const filled = (value: unknown) => value !== null && value !== "";
export const valueWords = (value: unknown) => !filled(value) ? "nothing" : isMoment([value]) ? momentWords(new Date(value as number).toISOString()) : fileNames(value) || String(value);
const inWords = (row: Row) => Object.values(row).filter(filled).slice(0, 12).map(valueWords).join(", ");

/** What is the same says which one it is. */
function Difference({ before, after }: { before: Row; after: Row }) {
  const same = Object.entries(before).filter(([name, value]) => !(name in after) && filled(value)).slice(0, 4).map(([, value]) => valueWords(value));
  return <>{same.join(", ")}{same.length > 0 && ": "}{Object.entries(after).map(([name, value], at) => <span key={name}>{at > 0 && ", "}{name} <s>{valueWords(before[name])}</s> <span className="font-medium text-foreground">{valueWords(value)}</span></span>)}</>;
}
