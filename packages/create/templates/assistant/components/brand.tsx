import { BikeIcon } from "lucide-react";
import { company } from "@/lib/brand";

export function Brand() {
  return <span className="flex items-center gap-2.5 font-medium">
    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground"><BikeIcon className="size-4.5" /></span>
    {company}
  </span>;
}
