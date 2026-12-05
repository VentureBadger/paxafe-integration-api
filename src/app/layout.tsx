import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PAXAFE Tive Integration API",
  description: "Receives Tive tracker webhooks and normalizes them to PAXAFE sensor and location records.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
