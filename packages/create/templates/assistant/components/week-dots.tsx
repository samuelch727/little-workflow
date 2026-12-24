import type { AgentTrigger } from "@little-stack/littledb/agents/client";
import { cn } from "@/lib/utils";

const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

/** The last seven days of one watch. A small dot is a quiet day, a blue one a day it wrote, an empty one a day without a check. */
export function WeekDots({ days, labels, className }: { days: AgentTrigger["days"]; labels?: boolean; className?: string }) {
  // LittleDB counts the days in UTC, and leaves out a day without a check.
  const week = Array.from({ length: 7 }, (_, index) => new Date(Date.now() - (6 - index) * 86_400_000).toISOString().slice(0, 10))
    .map(date => ({ checks: 0, fires: 0, ...days.find(day => day.date === date), date }));
  const wrote = week.reduce((sum, { fires }) => sum + fires, 0);
  return <div role="img" aria-label={`Last 7 days: wrote to you ${wrote === 1 ? "once" : `${wrote} times`}`} className={cn("flex", labels ? "gap-0" : "gap-1.5", className)}>
    {week.map(({ date, checks, fires }) => <span key={date} className={cn("flex flex-col items-center gap-2", labels && "flex-1")}>
      <span className="grid size-3 place-items-center">
        <span className={cn("rounded-full", fires ? "size-2.5 bg-signal" : checks ? "size-1.5 bg-muted-foreground/45" : "size-1.5 border border-muted-foreground/50")} />
      </span>
      {labels && <span className="text-xs text-muted-foreground">{weekday.format(new Date(date))}</span>}
    </span>)}
  </div>;
}
