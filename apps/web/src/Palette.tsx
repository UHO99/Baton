/**
 * 검색 또는 이동 (Herdr의 "Search or run"처럼): Ctrl+K 또는 Ctrl+Shift+P.
 * 화면 이름이나 티켓 키·제목을 쳐서 바로 간다. 위·아래로 고르고 Enter.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { client, type Member, type Project } from "./api";
import { Leave } from "./exit";
import { Icon } from "./Icon";

export interface PaletteView {
  id: string;
  label: string;
  icon: string;
}

export function Palette({
  project,
  me,
  views,
  onView,
  onTicket,
  open,
  setOpen,
}: {
  project: Project;
  me: Member;
  views: PaletteView[];
  onView: (id: string) => void;
  onTicket: (id: string) => void;
  open: boolean;
  setOpen: (v: boolean) => void;
}) {
  const api = useMemo(() => client(me.userId), [me.userId]);
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const tickets = useQuery({ queryKey: ["tickets", project.id, me.userId, "palette"], queryFn: () => api.tickets(project.id), enabled: open, staleTime: 10_000 });

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && (k === "k" || (e.shiftKey && k === "p"))) {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [open, setOpen]);
  useEffect(() => {
    if (open) {
      setQ("");
      setI(0);
      setTimeout(() => input.current?.focus(), 0);
    }
  }, [open]);

  const needle = q.trim().toLowerCase();
  const items = [
    ...views.filter((v) => !needle || v.label.toLowerCase().includes(needle)).map((v) => ({ kind: "view" as const, id: v.id, label: v.label, sub: "화면", icon: v.icon })),
    ...(tickets.data ?? [])
      .filter((t) => needle && (t.key.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle)))
      .slice(0, 8)
      .map((t) => ({ kind: "ticket" as const, id: t.id, label: `${t.key} ${t.title}`, sub: "티켓", icon: "board" })),
  ];
  const go = (n: number) => {
    const it = items[n];
    if (!it) return;
    setOpen(false);
    if (it.kind === "view") onView(it.id);
    else onTicket(it.id);
  };
  if (!open) return null;
  return (
    <Leave>
    <div className="palette-back" onMouseDown={() => setOpen(false)}>
      <div className="palette" role="dialog" aria-label="검색 또는 이동" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            aria-label="검색어"
            placeholder="화면 이름, 티켓 키나 제목"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setI(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setI((x) => Math.min(items.length - 1, x + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setI((x) => Math.max(0, x - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                go(i);
              } else if (e.key === "Escape") setOpen(false);
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <ul role="listbox" aria-label="결과">
          {items.map((it, n) => (
            <li key={`${it.kind}${it.id}`} role="option" aria-selected={n === i} className={n === i ? "on" : ""} onMouseEnter={() => setI(n)} onClick={() => go(n)}>
              <Icon name={it.icon} />
              <span className="pl-label">{it.label}</span>
              <span className="pl-sub">{it.sub}</span>
            </li>
          ))}
          {!items.length && <li className="pl-empty">찾는 것이 없습니다</li>}
        </ul>
      </div>
    </div>
    </Leave>
  );
}
