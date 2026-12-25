// ABOUTME: Root layout for the Kaspa forensics UI.
// ABOUTME: Self-hosts Barlow Semi Condensed, the only typeface.

import type { Metadata, Viewport } from "next";
import { Barlow_Semi_Condensed } from "next/font/google";
import "./globals.css";

const sans = Barlow_Semi_Condensed({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-sans" });

export const metadata: Metadata = {
  title: "Kaspa Forensics",
  description: "Follow payments and covenants on the Kaspa blockchain",
};

export const viewport: Viewport = { themeColor: "#232323" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={sans.variable}>
      <body>{children}</body>
    </html>
  );
}
