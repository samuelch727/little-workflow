import { exportSlidePng, openPresentation } from "@pptx-editor.dev/core/editor";
import { drawCharts } from "@/components/office/slides-charts";
import { canvasOf, type Pages } from "./pages";

/** The slides of a deck, as the editor draws them. */
export async function slidePages(file: Uint8Array): Promise<Pages> {
  drawCharts();
  const opened = await openPresentation(file);
  if (!opened.ok) throw new Error("This deck can't be shown.");
  const { session } = opened;
  return { count: session.info.slides.length, name: number => `Slide ${number}`, page: async number => canvasOf(await exportSlidePng(session, number - 1, { width: 1200 })), close: () => session.dispose() };
}
