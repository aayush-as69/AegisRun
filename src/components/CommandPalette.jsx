"use client";

import { CornerDownLeft, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { getJson } from "@/lib/client";

/**
 * Ctrl/⌘+K: jump to any page or any execution (by id, task text, status or workspace). Keyboard-only friendly:
 * arrows move, Enter opens, Escape closes; focus returns to where it was.
 */
export default function CommandPalette({ pages, open, onOpenChange }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [execs, setExecs] = useState(null);
  const input = useRef(null);
  const restore = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    restore.current = document.activeElement;
    setQ("");
    setActive(0);
    getJson("/api/executions?kind=task").then((d) => setExecs(d.executions || [])).catch(() => setExecs([]));
    return () => restore.current?.focus?.();
  }, [open]);

  const items = useMemo(() => {
    const s = q.trim().toLowerCase();
    const pageItems = pages
      .filter((p) => !s || p.label.toLowerCase().includes(s) || (p.keywords || "").includes(s))
      .map((p) => ({ key: `p:${p.href}`, group: "Pages", label: p.label, hint: p.href, href: p.href }));
    const execItems = (execs || [])
      .filter((e) => !s || [e.id, e.task, e.status, e.workspace].some((v) => String(v || "").toLowerCase().includes(s)))
      .slice(0, s ? 12 : 6)
      .map((e) => ({ key: `e:${e.id}`, group: s ? "Executions" : "Recent executions", label: e.task, hint: `${e.status} · ${e.id}`, href: `/executions/${e.id}` }));
    return [...pageItems, ...execItems];
  }, [q, pages, execs]);

  useEffect(() => setActive(0), [q]);

  if (!open) return null;

  const go = (item) => {
    if (!item) return;
    onOpenChange(false);
    router.push(item.href);
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") onOpenChange(false);
    else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(items[active]);
    }
  };

  let lastGroup = null;
  return (
    <div className="palette-backdrop" onMouseDown={() => onOpenChange(false)}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="palette-input">
          <Search size={15} />
          <input
            ref={input}
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Go to a page or find an execution by id, task, status…"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `pal-${active}` : undefined}
          />
          <kbd>esc</kbd>
        </div>
        <ul className="palette-list" id="palette-list" role="listbox">
          {items.length ? (
            items.map((it, i) => {
              const header = it.group !== lastGroup ? <li className="palette-group" role="presentation" key={`g-${it.group}`}>{it.group}</li> : null;
              lastGroup = it.group;
              return [
                header,
                <li
                  key={it.key}
                  id={`pal-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={`palette-item${i === active ? " on" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(it)}
                >
                  <span className="palette-label">{it.label}</span>
                  <span className="palette-hint mono">{it.hint}</span>
                  {i === active ? <CornerDownLeft size={12} /> : null}
                </li>,
              ];
            })
          ) : (
            <li className="palette-empty">{execs === null ? "Loading executions…" : "Nothing matches."}</li>
          )}
        </ul>
      </div>
    </div>
  );
}
