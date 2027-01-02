import type { Metadata, Viewport } from "next";
import { redirect } from "next/navigation";
import { iconPath, shownIn } from "@/lib/page-icons";
import { HomeIcon } from "./home-icon";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ [param: string]: string | string[] | undefined }> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const shown = shownIn(await searchParams);
  if (!shown) return {};
  const { title, icon } = shown;
  return { title: { absolute: title }, appleWebApp: { title, statusBarStyle: "black-translucent" }, icons: { icon: iconPath(icon), apple: iconPath(icon) }, other: { "apple-mobile-web-app-capable": "yes" } };
}

export const viewport: Viewport = { viewportFit: "cover" };

/**
 * The icon of a page on the Home Screen of an iPhone or an iPad, which opens the page in the app. No app can put one there,
 * only a web page can be added. So the app shows this one, the person adds it, and from the Home Screen it opens the app.
 * Nobody is signed in here, so the name and the icon come from the address, and the server tells nothing of the page.
 */
export default async function HomePage({ params, searchParams }: Props) {
  const { id } = await params, shown = shownIn(await searchParams);
  if (!shown) redirect(`/pages/${id}`);
  return <HomeIcon id={id} {...shown} />;
}
