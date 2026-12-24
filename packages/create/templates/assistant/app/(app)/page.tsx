import { PageHeader } from "@/components/app-shell";
import { AssistantMark } from "@/components/assistant-mark";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { assistant } from "@/lib/brand";
import { memberPage } from "@/lib/session";

export default async function AssistantPage() {
  await memberPage();
  return <>
    <PageHeader title={assistant} />
    <Empty>
      <EmptyHeader>
        <EmptyMedia><AssistantMark className="size-12" /></EmptyMedia>
        <EmptyTitle>The conversation is not built yet</EmptyTitle>
        <EmptyDescription>This is a preview of the template. {assistant} runs beside the app already, and its tests show what it can do.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  </>;
}
