"use client";

import { CornerDownLeft, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { getJson } from "@/lib/client";

/**
 * Ctrl/⌘+K: jump to any page or any execution (by id, task text, status or workspace). Keyboard-only friendly:
 * arrows move, Enter opens, Escape closes; focus returns to where it was.
 */
export default function CommandPalette({ pages, open, onOpenChange }) {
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
  // The dialog is mounted fresh on every opening, so it always starts empty. (Keeping its state between openings and
  // clearing it in an effect raced fast typing: the new query was appended to the previous one.)
  return open ? <PaletteDialog pages={pages} onClose={() => onOpenChange(false)} /> : null;
}

function PaletteDialog({ pages, onClose }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [execs, setExecs] = useState(null);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    const restore = document.activeElement;
    let alive = true;
    getJson("/api/executions?kind=task")
      .then((d) => alive && setExecs(d.executions || []))
      .catch((e) => alive && (setExecs([]), setLoadError(e.message)));
    return () => {
      alive = false;
      if (restore && restore !== document.body) restore.focus?.();
    };
  }, []);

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

  const go = (item) => {
    if (!item) return;
    onClose();
    router.push(item.href);
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") onClose();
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
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="palette-input">
          <Search size={15} />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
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
            <li className="palette-empty">{execs === null ? "Loading executions…" : loadError ? `Could not load executions: ${loadError}` : "Nothing matches."}</li>
          )}
        </ul>
      </div>
    </div>
  );
}
