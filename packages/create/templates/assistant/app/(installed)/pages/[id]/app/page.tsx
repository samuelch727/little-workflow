import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SignInForm } from "@/app/(signed-out)/forms";
import { Brand } from "@/components/brand";
import { company } from "@/lib/brand";
import { iconPath } from "@/lib/page-icons";
import { findPage } from "@/lib/pages";
import { hasAccounts } from "@/lib/people";
import { appPath, nativeApp } from "@/lib/places";
import { signedInPerson } from "@/lib/session";
import { InstalledPage, NotForYou } from "./installed-page";

type Props = { params: Promise<{ id: string }> };

async function pageOf({ params }: Props) {
  const { id } = await params;
  const person = await signedInPerson();
  return { id, person, page: person && findPage(person, id) };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { page } = await pageOf(props);
  if (!page) return { title: "Sign in" };
  const { title, icon } = page;
  return { title: { absolute: title }, appleWebApp: { title }, icons: { icon: iconPath(icon), apple: iconPath(icon) } };
}

/** Up to the edges of the screen, also where an iPad has its clock. */
export const viewport: Viewport = { viewportFit: "cover" };

/**
 * One page with nothing of the app around it. People install this. An iPad and an iPhone keep the sign-in of an installed
 * page apart from the browser's, so a person signs in right here.
 */
export default async function AppPage(props: Props) {
  const { id, person, page } = await pageOf(props);
  if (!person && !hasAccounts()) redirect("/sign-up");
  const native = (await headers()).get("user-agent")?.includes(nativeApp);
  if (page) return <>
    {/* The name in it is the page's, so the browser has to say who asks. */}
    <link rel="manifest" href={`${appPath(id)}/manifest.webmanifest`} crossOrigin="use-credentials" />
    <InstalledPage page={page} native={native} />
  </>;
  return <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-8 p-6">
    <Brand company={company} />
    {person ? <NotForYou id={id} /> : <SignInForm to={appPath(id)} />}
  </main>;
}
