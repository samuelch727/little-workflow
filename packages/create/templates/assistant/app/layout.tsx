import type { Metadata } from "next";
import type { ReactNode } from "react";
import { assistant, company } from "@/lib/brand";
import "@fontsource-variable/geist";
import "./globals.css";

export const metadata: Metadata = { title: { default: assistant, template: `%s, ${company}` } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
