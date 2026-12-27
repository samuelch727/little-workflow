import Link from "next/link";
import { PageHeader } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@/components/ui/empty";

export default function NotFound() {
  return <>
    <PageHeader title="Pages" />
    <Empty>
      <EmptyHeader><EmptyDescription className="text-base">This page is not here any more, or it is not shared with you.</EmptyDescription></EmptyHeader>
      <EmptyContent><Button variant="outline" nativeButton={false} render={<Link href="/pages" />}>All pages</Button></EmptyContent>
    </Empty>
  </>;
}
