"use client";

import { Activity, BarChart3, Boxes, Brain, FlaskConical, LayoutDashboard, Menu, PlusCircle, Search, Settings, ShieldAlert, ShieldCheck, X, Wrench } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import CommandPalette from "@/components/CommandPalette";

const NAV = [
  { href: "/", label: "Command center", icon: LayoutDashboard, keywords: "home dashboard live running workers queue" },
  { href: "/new", label: "New execution", icon: PlusCircle, keywords: "create start run task" },
  { href: "/executions", label: "Executions", icon: Activity, keywords: "runs history" },
  { href: "/approvals", label: "Approvals", icon: ShieldCheck, keywords: "approve reject pending" },
  { href: "/security", label: "Security center", icon: ShieldAlert, keywords: "incidents blocked injection audit tokens posture" },
  { href: "/insights", label: "Insights", icon: BarChart3, keywords: "metrics charts success rate" },
  { href: "/memory", label: "Memory inspector", icon: Brain },
  { href: "/tools", label: "Tool registry", icon: Wrench },
  { href: "/benchmarks", label: "Benchmark lab", icon: FlaskConical },
  { href: "/settings", label: "Integrations & settings", icon: Settings },
];

export default function AppShell({ children }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(null);
  const [sandbox, setSandbox] = useState(null);
  const [principal, setPrincipal] = useState(null);
  const [palette, setPalette] = useState(false);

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
        if (response.status === 401 && !window.location.pathname.startsWith("/login")) {
          window.location.replace(`/login?next=${encodeURIComponent(window.location.pathname)}`);
          return;
        }
        const payload = await response.json();
        if (!cancelled) {
          setSandbox(payload.sandbox || null);
          setPrincipal(payload.principal || null);
        }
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
                <span className={`badge ${sandbox.isolatedExecution ? "tone-green" : sandbox.ready ? "tone-amber" : "tone-red"}`}>
                  <span className="badge-dot" /> {sandbox.isolatedExecution ? "isolated" : sandbox.ready ? "UNSAFE dev mode" : "BLOCKED"}
                </span>
                <span className="mono" style={{ fontSize: 10.5 }}>{sandbox.backend}</span>
              </div>
              <div className="mono" style={{ fontSize: 10.5, color: "var(--muted-2)" }}>net: {sandbox.networkIsolation}</div>
              {!sandbox.ready ? <div className="red" style={{ fontSize: 10.5 }}>No secure sandbox: executions are blocked. {(sandbox.instructions || [])[0] || ""}</div> : !sandbox.isolatedExecution ? <div className="amber" style={{ fontSize: 10.5 }}>Host processes, no filesystem isolation. Development only.</div> : null}
            </div>
          ) : (
            <div className="mono" style={{ fontSize: 10.5, color: "var(--muted-2)" }}>sandbox: checking…</div>
          )}
          {principal ? (
            <div className="row" style={{ gap: 6, marginTop: 6, fontSize: 10.5 }}>
              <span className="mono">{principal.name} · {principal.role}</span>
              <button className="btn btn-sm" style={{ padding: "1px 6px", fontSize: 10.5 }} onClick={async () => { await fetch("/api/auth/session", { method: "DELETE" }); window.location.replace("/login"); }}>Sign out</button>
            </div>
          ) : null}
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
            <button className="btn btn-sm palette-trigger" onClick={() => setPalette(true)} aria-label="Open command palette (Ctrl+K)">
              <Search size={12} /> <span className="desktop-only">Search</span> <kbd className="desktop-only">Ctrl K</kbd>
            </button>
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
        <CommandPalette pages={NAV} open={palette} onOpenChange={setPalette} />
      </div>
    </div>
  );
}
