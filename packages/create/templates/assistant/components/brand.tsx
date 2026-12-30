import { CompanyIcon } from "@/lib/company";

export function Brand({ company }: { company: string }) {
  return <span className="flex min-w-0 items-center gap-2.5 font-medium">
    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground"><CompanyIcon className="size-4.5" /></span>
    <span className="truncate" title={company}>{company}</span>
  </span>;
}
