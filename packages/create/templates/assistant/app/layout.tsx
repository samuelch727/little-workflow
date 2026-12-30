import type { Metadata } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { assistant, company } from "@/lib/brand";
import "@fontsource-variable/geist";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  await connection(); // The company's name is known only where the app runs, so no page is made while it is built.
  return { title: { default: assistant, template: `%s, ${company}` } };
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en">
    {/* Lets the app fade in after the sign-in (app/globals.css). It is not in that file, because the browser breaks off the fade with an error when the style sheet is missing for a moment, as can happen with `next dev`. */}
    <head><style>{"@view-transition { navigation: auto; }"}</style></head>
    <body>{children}</body>
  </html>;
}
