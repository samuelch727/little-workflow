import type { Viewer } from "../dashboard/api.ts";
import type { Department } from "./data.ts";

export type DemoViewer = Viewer & { department?: Department };

/** The two people you can be in this demo. A real app has its own sign-in instead. */
export const viewers = [
  { id: "mei", name: "Mei Lin", title: "HR partner", sees: "the whole company" },
  { id: "omar", name: "Omar Haddad", title: "Workshop manager", sees: "the Workshop only", department: "Workshop" },
] as const satisfies readonly DemoViewer[];

export const viewerCookie = "hr-viewer";

export function findViewer(id: string): DemoViewer | undefined {
  return viewers.find(viewer => viewer.id === id);
}
