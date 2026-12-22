import { cookies } from "next/headers";
import { viewerCookie, viewers } from "../hr/viewers.ts";
import { Workspace } from "../ui/workspace.tsx";

export default async function Page() {
  const id = (await cookies()).get(viewerCookie)?.value;
  const viewer = viewers.find(person => person.id === id) ?? viewers[0]!;
  return <Workspace key={viewer.id} viewer={viewer} agentUrl={process.env.NEXT_PUBLIC_AGENT_URL} />;
}
