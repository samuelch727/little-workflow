import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

/** The assistant's words. It writes Markdown. */
export function Markdown({ className, children }: { className?: string; children: string }) {
  return <Streamdown controls={false} className={cn(
    "text-base leading-relaxed md:text-sm md:leading-relaxed [&_ol]:list-outside [&_ol]:pl-5 [&_ul]:list-outside [&_ul]:pl-5",
    "[&_[data-streamdown=table-wrapper]]:border-0 [&_[data-streamdown=table-wrapper]]:bg-transparent [&_[data-streamdown=table-wrapper]]:p-0",
    className,
  )}>{children}</Streamdown>;
}
