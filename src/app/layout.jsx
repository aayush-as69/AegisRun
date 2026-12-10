import "./globals.css";
import AppShell from "@/components/AppShell";

export const metadata = {
  title: "AegisRun — Verifiable AI Execution Harness",
  description:
    "AegisRun plans, sandboxes, verifies and audits autonomous AI execution for multi-step developer workflows. AI that doesn't just execute. It proves.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
