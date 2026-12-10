"use client";

import {
  Activity,
  Boxes,
  Brain,
  FlaskConical,
  LayoutDashboard,
  Menu,
  PlusCircle,
  Settings,
  ShieldCheck,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

const NAV = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/new", label: "New execution", icon: PlusCircle },
  { href: "/executions", label: "Executions", icon: Activity },
  { href: "/approvals", label: "Approvals", icon: ShieldCheck },
  { href: "/memory", label: "Memory inspector", icon: Brain },
  { href: "/benchmarks", label: "Benchmark lab", icon: FlaskConical },
  { href: "/settings", label: "Integrations & settings", icon: Settings },
];

export default function AppShell({ children }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(null);
  const [sandbox, setSandbox] = useState(null);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const response = await fetch("/api/approvals", { cache: "no-store" });
        const payload = await response.json();
        if (!cancelled) setPending(payload.pending ?? 0);
      } catch {
        // sidebar counter is non-critical
      }
    }
    async function loadSandbox() {
      try {
        const response = await fetch("/api/settings", { cache: "no-store" });
        const payload = await response.json();
        if (!cancelled) setSandbox(payload.sandbox || null);
      } catch {
        // non-critical
      }
    }
    load();
    loadSandbox();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pathname]);

  const isActive = (href) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

  return (
    <div className="shell">
      <aside className={`sidebar ${open ? "open" : ""}`}>
        <div className="brand">
          <div className="brand-mark">A</div>
          <div>
            <div className="brand-name">AEGISRUN</div>
            <div className="brand-tag">AI that doesn&apos;t just execute. It proves.</div>
          </div>
          <button className="btn btn-sm mobile-only" style={{ marginLeft: "auto" }} onClick={() => setOpen(false)} aria-label="Close navigation">
            <X size={14} />
          </button>
        </div>

        <div>
          <div className="nav-group-label">Control plane</div>
          <nav style={{ display: "grid", gap: 3 }}>
            {NAV.map((item) => {
              const Icon = item.icon;
              return (
                <Link key={item.href} href={item.href} className={`nav-link ${isActive(item.href) ? "active" : ""}`}>
                  <Icon size={15} />
                  <span>{item.label}</span>
                  {item.href === "/approvals" && pending > 0 ? (
                    <span className="badge tone-amber" style={{ marginLeft: "auto" }}>
                      {pending}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="sidebar-footer">
          <div className="row" style={{ gap: 6 }}>
            <Boxes size={13} />
            <span>AegisRun harness</span>
          </div>
          <div>State machine owned by the orchestrator.</div>
          <div>Permissions enforced outside the model.</div>
          {sandbox ? (
            <div className="sandbox-status" title={sandbox.note}>
              <div className="row" style={{ gap: 6 }}>
                <span className={`badge ${sandbox.isolatedExecution ? "tone-green" : "tone-amber"}`}>
                  <span className="badge-dot" /> {sandbox.isolatedExecution ? "isolated" : "DEGRADED"}
                </span>
                <span className="mono" style={{ fontSize: 10.5 }}>{sandbox.backend}</span>
              </div>
              <div className="mono" style={{ fontSize: 10.5, color: "var(--muted-2)" }}>net: {sandbox.networkIsolation}</div>
              {!sandbox.isolatedExecution ? <div className="amber" style={{ fontSize: 10.5 }}>No kernel-level isolation available. Policy confinement only.</div> : null}
            </div>
          ) : (
            <div className="mono" style={{ fontSize: 10.5, color: "var(--muted-2)" }}>sandbox: checking…</div>
          )}
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="row" style={{ gap: 10 }}>
            <button className="btn btn-sm mobile-only" onClick={() => setOpen(true)} aria-label="Open navigation">
              <Menu size={15} />
            </button>
            <span className="badge tone-green">
              <span className="badge-dot" /> harness online
            </span>
            <span className="badge tone-violet">verification-first</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {pending > 0 ? (
              <Link href="/approvals" className="badge tone-amber">
                <ShieldCheck size={12} /> {pending} pending approval{pending === 1 ? "" : "s"}
              </Link>
            ) : (
              <span className="badge">no pending approvals</span>
            )}
            <Link href="/new" className="btn btn-primary btn-sm">
              <PlusCircle size={13} /> New execution
            </Link>
          </div>
        </header>
        <main className="content fade-up">{children}</main>
      </div>
    </div>
  );
}
