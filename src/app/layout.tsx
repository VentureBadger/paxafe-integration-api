import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PAXAFE Device Integration API",
  description: "Receives device-provider data (Tive, passive loggers, ...) and normalizes it to PAXAFE sensor and location records.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
