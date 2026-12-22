/**
 * Windows 기본 모양으로 뜨던 것들을 앱 모양으로 바꾸는 공용 부품.
 * - Modal: 가운데 뜨는 창 (키트: 크기 고정 · 아래 [취소] 왼쪽 / 주 단추 오른쪽 · 제목은 명사구)
 * - confirmDialog(): window.confirm 대신 (Windows 확인창 대신 앱 안의 확인창)
 * - SelectEnhancer: <select> 를 누르면 Windows 목록 대신 앱 모양 목록을 띄운다.
 *   <select> 자체는 그대로 두므로 값·키보드·화면 읽기·e2e(selectOption)는 예전과 똑같이 동작한다.
 * - TooltipHost: title 속성의 Windows 노란 말풍선 대신 앱 모양 말풍선 (키트: 12.5px 한 벌)
 */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Leave } from "./exit";

/* ───────────── 겹창 ───────────── */

export function Portal({ children }: { children: ReactNode }) {
  return createPortal(children, document.body);
}

export function Modal({
  title,
  label,
  onClose,
  children,
  footer,
  width = 520,
  height,
  role = "dialog",
  className = "",
}: {
  title: ReactNode;
  /** 화면 읽기용 이름 (title 이 글자가 아닐 때) */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** 키트: 내용이 바뀌어도 창 크기는 그대로. 정하면 그 높이로 고정한다 */
  height?: string;
  role?: "dialog" | "alertdialog";
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    // 처음 입력 칸(없으면 창)에 초점
    const first = box.current?.querySelector<HTMLElement>("[data-autofocus], input:not([type=checkbox]), textarea, select");
    (first ?? box.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".select-pop:not(.leaving)")) {
        e.stopPropagation();
        close.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, []);
  return (
    <Portal>
      <Leave>
      <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div
          ref={box}
          className={`modal ${className}`}
          role={role}
          aria-modal="true"
          aria-label={label ?? (typeof title === "string" ? title : undefined)}
          tabIndex={-1}
          style={{ width: `min(${width}px, calc(100vw - 48px))`, height }}
        >
          <div className="modal-head">
            <h2>{title}</h2>
            <button className="icon-btn" aria-label="닫기" onClick={onClose}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <div className="modal-body">{children}</div>
          {footer && <div className="modal-foot">{footer}</div>}
        </div>
      </div>
      </Leave>
    </Portal>
  );
}

/* ───────────── 확인창 (window.confirm 대신) ───────────── */

type ConfirmReq = { title: string; body: ReactNode; ok: string; danger: boolean; resolve: (v: boolean) => void };
let pushConfirm: ((r: ConfirmReq) => void) | undefined;

/** 앱 모양 확인창. 확인을 누르면 true. 키트: 제목은 명사구, 되돌릴 수 없는 일은 빨간 단추 */
export function confirmDialog(opts: { title: string; body: ReactNode; ok?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    if (!pushConfirm) return resolve(window.confirm(typeof opts.body === "string" ? opts.body : opts.title));
    pushConfirm({ title: opts.title, body: opts.body, ok: opts.ok ?? "확인", danger: !!opts.danger, resolve });
  });
}

function ConfirmHost() {
  const [req, setReq] = useState<ConfirmReq>();
  useEffect(() => {
    pushConfirm = setReq;
    return () => {
      pushConfirm = undefined;
    };
  }, []);
  if (!req) return null;
  const done = (v: boolean) => {
    req.resolve(v);
    setReq(undefined);
  };
  return (
    <Modal
      title={req.title}
      role="alertdialog"
      width={440}
      onClose={() => done(false)}
      footer={
        <>
          <button onClick={() => done(false)}>취소</button>
          <button className={req.danger ? "danger-solid" : "primary"} data-autofocus onClick={() => done(true)}>
            {req.ok}
          </button>
        </>
      }
    >
      <div className="confirm-body">{req.body}</div>
    </Modal>
  );
}

/* ───────────── 고르는 칸 목록 ───────────── */

type Opt = { value: string; label: string; disabled: boolean };
type Open = { el: HTMLSelectElement; opts: Opt[]; active: number; rect: DOMRect };

function readOptions(el: HTMLSelectElement): Opt[] {
  return Array.from(el.options).map((o) => ({ value: o.value, label: o.text, disabled: o.disabled }));
}

function SelectEnhancer() {
  const [open, setOpen] = useState<Open>();
  const pop = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const state = useRef(open);
  state.current = open;

  const show = (el: HTMLSelectElement) => {
    const opts = readOptions(el);
    const cur = Math.max(0, el.selectedIndex);
    el.classList.add("is-open");
    el.setAttribute("aria-expanded", "true");
    setOpen({ el, opts, active: cur, rect: el.getBoundingClientRect() });
  };
  const hide = (refocus = true) => {
    const cur = state.current;
    if (!cur) return;
    cur.el.classList.remove("is-open");
    cur.el.removeAttribute("aria-expanded");
    if (refocus) cur.el.focus({ preventScroll: true });
    setOpen(undefined);
  };
  const pick = (i: number) => {
    const cur = state.current;
    if (!cur) return;
    const o = cur.opts[i];
    if (!o || o.disabled) return;
    if (cur.el.value !== o.value) {
      cur.el.value = o.value;
      // React 의 onChange 는 change 이벤트를 듣는다
      cur.el.dispatchEvent(new Event("input", { bubbles: true }));
      cur.el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    hide();
  };
  const move = (from: number, step: number) => {
    const cur = state.current;
    if (!cur) return from;
    let i = from;
    for (let n = 0; n < cur.opts.length; n++) {
      i = (i + step + cur.opts.length) % cur.opts.length;
      if (!cur.opts[i]!.disabled) return i;
    }
    return from;
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (pop.current?.contains(t)) return;
      const el = t.closest?.("select") as HTMLSelectElement | null;
      if (el && e.button === 0 && !el.multiple && el.size <= 1) {
        // Windows 기본 목록을 막고 앱 목록을 띄운다
        e.preventDefault();
        if (el.disabled) return;
        el.focus({ preventScroll: true });
        if (state.current?.el === el) hide();
        else {
          if (state.current) hide(false);
          show(el);
        }
        return;
      }
      if (state.current) hide(false);
    };
    const onKey = (e: KeyboardEvent) => {
      const cur = state.current;
      if (!cur) {
        const el = e.target as HTMLElement;
        if (el instanceof HTMLSelectElement && !el.multiple && !el.disabled) {
          if (e.key === " " || e.key === "Enter" || e.key === "F4" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp"))) {
            e.preventDefault();
            show(el);
          }
        }
        return;
      }
      const set = (active: number) => setOpen({ ...cur, active });
      if (e.key === "ArrowDown") set(move(cur.active, 1));
      else if (e.key === "ArrowUp") set(move(cur.active, -1));
      else if (e.key === "Home") set(move(-1, 1));
      else if (e.key === "End") set(move(cur.opts.length, -1));
      else if (e.key === "Enter" || e.key === " ") pick(cur.active);
      else if (e.key === "Escape") hide();
      else if (e.key === "Tab") {
        hide(false);
        return;
      } else if (e.key.length === 1) {
        // 글자를 치면 그 글자로 시작하는 항목으로
        const now = Date.now();
        typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + e.key.toLowerCase(), at: now };
        const i = cur.opts.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(typed.current.text));
        if (i >= 0) set(i);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onScroll = (e: Event) => {
      if (state.current && !pop.current?.contains(e.target as Node)) hide(false);
    };
    const onResize = () => hide(false);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // 위치: 아래에 자리가 없으면 위로 연다
  const [place, setPlace] = useState<{ top: number; left: number; width: number; maxH: number; up: boolean }>();
  useLayoutEffect(() => {
    if (!open || !pop.current) return setPlace(undefined);
    const r = open.rect;
    const want = Math.min(pop.current.scrollHeight, 320);
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < Math.min(want, 200) && above > below;
    const maxH = Math.min(320, up ? above : below);
    const width = Math.max(r.width, Math.min(pop.current.scrollWidth, 420));
    const left = Math.min(r.left, window.innerWidth - width - 8);
    setPlace({ top: up ? r.top - 4 : r.bottom + 4, left, width, maxH, up });
  }, [open?.el, open?.opts.length]);
  // 고른 항목이 보이게 스크롤
  useEffect(() => {
    pop.current?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }, [open?.active, place]);

  if (!open) return null;
  const selected = open.el.selectedIndex;
  return (
    <Portal>
      <Leave>
      <div
        ref={pop}
        className={`select-pop${place?.up ? " up" : ""}`}
        role="listbox"
        aria-label={open.el.getAttribute("aria-label") ?? undefined}
        style={
          place
            ? { left: place.left, minWidth: place.width, maxHeight: place.maxH, ...(place.up ? { bottom: window.innerHeight - place.top } : { top: place.top }) }
            : { visibility: "hidden", left: 0, top: 0 }
        }
      >
        {open.opts.map((o, i) => (
          <div
            key={i}
            role="option"
            aria-selected={i === selected}
            aria-disabled={o.disabled || undefined}
            className={`select-opt${i === open.active ? " active" : ""}${i === selected ? " selected" : ""}${o.disabled ? " disabled" : ""}${o.value === "" ? " placeholder" : ""}`}
            onMouseEnter={() => !o.disabled && setOpen({ ...open, active: i })}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(i)}
          >
            <span>{o.label}</span>
            {i === selected && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 12.5l4.5 4.5L19 7" />
              </svg>
            )}
          </div>
        ))}
      </div>
      </Leave>
    </Portal>
  );
}

/* ───────────── 말풍선 (title 대신) ───────────── */

function TooltipHost() {
  const [tip, setTip] = useState<{ text: string; rect: DOMRect }>();
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean }>();
  useEffect(() => {
    let timer: number | undefined;
    let cur: HTMLElement | null = null;
    const clear = () => {
      window.clearTimeout(timer);
      cur = null;
      setTip(undefined);
    };
    const onOver = (e: MouseEvent) => {
      const el = (e.target as HTMLElement).closest?.<HTMLElement>("[title], [data-tip]");
      if (!el || el === cur) return;
      // Windows 말풍선이 같이 뜨지 않게 title 을 data-tip 으로 옮긴다
      const t = el.getAttribute("title");
      if (t) {
        el.dataset.tip = t;
        el.removeAttribute("title");
        if (!el.getAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", t);
      }
      const text = el.dataset.tip;
      if (!text) return;
      window.clearTimeout(timer);
      cur = el;
      setTip(undefined);
      timer = window.setTimeout(() => cur === el && el.isConnected && setTip({ text, rect: el.getBoundingClientRect() }), 450);
    };
    const onOut = (e: MouseEvent) => {
      if (cur && !cur.contains(e.relatedTarget as Node)) clear();
    };
    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("mouseout", onOut, true);
    document.addEventListener("mousedown", clear, true);
    window.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("mouseover", onOver, true);
      document.removeEventListener("mouseout", onOut, true);
      document.removeEventListener("mousedown", clear, true);
      window.removeEventListener("scroll", clear, true);
    };
  }, []);
  useLayoutEffect(() => {
    if (!tip || !box.current) return setPos(undefined);
    const b = box.current.getBoundingClientRect();
    const r = tip.rect;
    const up = r.bottom + 8 + b.height > window.innerHeight - 8;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - b.width / 2, window.innerWidth - b.width - 8));
    setPos({ left, top: up ? r.top - 8 - b.height : r.bottom + 8, up });
  }, [tip]);
  if (!tip) return null;
  return (
    <Portal>
      <div ref={box} className="tooltip" role="tooltip" style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden", left: 0, top: 0 }}>
        {tip.text}
      </div>
    </Portal>
  );
}

/** 앱 맨 바깥에 한 번만 둔다 (main.tsx) */
export function UiHosts() {
  return (
    <>
      <SelectEnhancer />
      <TooltipHost />
      <ConfirmHost />
    </>
  );
}
