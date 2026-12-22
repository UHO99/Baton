import { type ReactNode, useLayoutEffect, useRef } from "react";

/**
 * 사라질 때의 움직임 (Mac 느낌: 겹창이 뚝 끊기지 않고 짧게 사라진다).
 *
 * React 는 닫힌 것을 바로 지운다. 그래서 지워지기 직전에 그 모습을 본떠 두었다가, 정말 지워졌으면
 * 같은 자리에 사본을 붙이고 .leaving 을 붙여 사라지는 움직임(styles.css)을 보여 준 뒤 지운다.
 * 감싸는 <div> 는 display:contents 라 상자를 만들지 않는다. 그래서 겹창의 위치 기준(position)은 예전과 같다.
 *
 * 사본은 누를 수 없고(pointer-events·inert) 화면 읽기에서도 빠진다(aria-hidden). 역할(role)·이름표도 지운다.
 * 글자는 CSS 가 그리는 글자(::before content)로 옮긴다. 보기에는 같지만 문서의 글자가 아니어서
 * 글자로 찾는 도구(화면 읽기·시험의 getByText)가 사라지는 중인 사본을 원본과 함께 잡지 않는다.
 * 개발 실행의 StrictMode 는 처음 열 때 정리(cleanup)를 한 번 흉내 낸다. 그때는 지워지지 않으므로 사본을 붙이지 않는다.
 */
export function Leave({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = box.current;
    return () => {
      const el = wrap?.firstElementChild as HTMLElement | null;
      const parent = wrap?.parentNode;
      if (!wrap || !el || !parent) return;
      const next = wrap.nextSibling;
      // 지워지기 전의 모습과 스크롤 위치를 본떠 둔다
      const ghost = el.cloneNode(true) as HTMLElement;
      const scrolls = [el, ...el.querySelectorAll<HTMLElement>("*")].map((n) => n.scrollTop);
      queueMicrotask(() => {
        // 아직 붙어 있으면 지운 게 아니다(StrictMode 흉내). 부모까지 사라졌으면(화면 전환 등) 남길 자리가 없다
        if (wrap.isConnected || !parent.isConnected) return;
        // 글자를 옮기면 span 이 늘어나므로, 스크롤 위치를 맞출 요소 목록은 그 전에 잡는다
        const targets = [ghost, ...ghost.querySelectorAll<HTMLElement>("*")];
        ghost.classList.add("leaving");
        ghost.setAttribute("aria-hidden", "true");
        ghost.setAttribute("inert", "");
        for (const n of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
          for (const a of ["role", "aria-label", "id", "title", "placeholder", "for", "name"]) n.removeAttribute(a);
        }
        const walker = document.createTreeWalker(ghost, NodeFilter.SHOW_TEXT);
        const texts: Text[] = [];
        while (walker.nextNode()) texts.push(walker.currentNode as Text);
        for (const t of texts) {
          if (!t.data.trim()) continue;
          const s = document.createElement("span");
          s.className = "ghost-text";
          s.dataset.t = t.data;
          t.replaceWith(s);
        }
        parent.insertBefore(ghost, next && next.parentNode === parent ? next : null);
        // 스크롤 위치는 화면에 붙인 뒤에야 먹는다 (목록이 맨 위로 튀지 않게)
        targets.forEach((n, i) => {
          if (scrolls[i]) n.scrollTop = scrolls[i];
        });
        let gone = false;
        const remove = () => {
          if (gone) return;
          gone = true;
          ghost.remove();
        };
        ghost.addEventListener("animationend", (e) => e.target === ghost && remove());
        // 움직임이 없거나 animationend 가 오지 않아도 지운다
        setTimeout(remove, 400);
      });
    };
  }, []);
  return (
    <div ref={box} style={{ display: "contents" }}>
      {children}
    </div>
  );
}
