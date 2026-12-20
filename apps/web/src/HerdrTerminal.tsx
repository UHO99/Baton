/**
 * Control Plane 안에서 보기 (데스크톱 앱 전용): 티켓의 Herdr 터미널을 xterm.js로 그린다.
 * 입력은 그대로 그 터미널로 간다 (Claude에게 답하기·승인하기). 닫으면 붙기만 끝나고 에이전트는 Herdr에서 계속 돈다.
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";

export function HerdrTerminal({ projectId, ticketId, userId, ticketKey, onClose }: { projectId: string; ticketId: string; userId: string; ticketKey: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string>("붙는 중…");
  const [error, setError] = useState<string>();

  useEffect(() => {
    const cp = window.cp?.term;
    if (!cp || !box.current) return;
    const term = new Terminal({ fontFamily: "Cascadia Mono, Consolas, monospace", fontSize: 13, cursorBlink: true, convertEol: false, theme: { background: "#0f1013", foreground: "#e6e7ea", cursor: "#76a8ff", selectionBackground: "#76a8ff55" } /* Herdr graphite 터미널 실측 */ });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    // Windows 습관대로: Ctrl+V(·Ctrl+Shift+V)는 붙여넣기, 고른 글이 있을 때 Ctrl+C(·Ctrl+Shift+C)는 복사.
    // (그냥 두면 xterm이 ^V·^C 제어 글자로 터미널에 보낸다. 고른 글이 없을 때 Ctrl+C는 그대로 "중단"으로 간다)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown" || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return true;
      const k = ev.key.toLowerCase();
      if (k === "v") return false; // 브라우저 기본 붙여넣기 → xterm이 받아 터미널로
      if (k === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      return true;
    });
    fit.fit();
    let id: string | null = null;
    let closed = false;
    const offData = cp.onData((tid, d) => {
      if (tid === id) term.write(d);
    });
    const offExit = cp.onExit((tid) => {
      if (tid === id) setStatus("Herdr 터미널에서 떨어졌습니다 (에이전트는 계속 돕니다)");
    });
    const input = term.onData((d) => {
      if (id) cp.write(id, d);
    });
    const onResize = () => {
      fit.fit();
      if (id) cp.resize(id, term.cols, term.rows);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(box.current);
    cp.open({ projectId, ticketId, userId, cols: term.cols, rows: term.rows })
      .then((r) => {
        if (closed) return void cp.close(r.id);
        id = r.id;
        setStatus(`${r.key} · Herdr 터미널 ${r.terminal}에 붙음`);
        term.focus();
      })
      .catch((e: Error) => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")));
    return () => {
      closed = true;
      ro.disconnect();
      input.dispose();
      offData();
      offExit();
      if (id) void cp.close(id);
      term.dispose();
    };
  }, [projectId, ticketId, userId]);

  return createPortal(
    <div className="term-overlay" role="dialog" aria-label={`${ticketKey} Herdr 터미널`}>
      <div className="term-head">
        <strong>{ticketKey}</strong> <span className="hint">{error ?? status}</span>
        <span className="hint">입력은 이 터미널로 갑니다. 닫아도 에이전트는 Herdr에서 계속 돕니다.</span>
        <button onClick={onClose}>닫기</button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div ref={box} className="term-box" />
    </div>,
    document.body,
  );
}
