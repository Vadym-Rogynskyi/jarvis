import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Jarvis — personal assistant",
  description: "Briefings with sources, research you can inspect, watches, and approvals before any action.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#070d1a" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
