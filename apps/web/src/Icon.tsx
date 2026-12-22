/** 작은 선 아이콘 (Herdr처럼 가늘고 단순하게). 글자 이름에는 들어가지 않는다(aria-hidden) */
const P: Record<string, string> = {
  board: "M3 4h5v16H3zM10 4h5v10h-5zM17 4h4v7h-4z",
  doc: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  tree: "M12 4v5M12 9H6v4M12 9h6v4M4 13h4v4H4zM16 13h4v4h-4zM10 2h4v4h-4z",
  erd: "M3 4h7v6H3zM14 14h7v6h-7zM10 7h4v10h0M14 17h0",
  rocket: "M12 3c3 2 5 6 4 11l-4 3-4-3c-1-5 1-9 4-11zM9 17l-2 4M15 17l2 4M12 9.5a1.5 1.5 0 1 0 0 .01",
  logs: "M4 5h16v14H4zM7 9l3 3-3 3M12 15h5",
  key: "M14 10a4 4 0 1 0-3.5 4L4 20.5V22h3v-2h2v-2h2l1.5-1.5A4 4 0 0 0 14 10z",
  db: "M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3zM5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3",
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1",
  flag: "M5 21V4M5 4h11l-2 4 2 4H5",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
  rows: "M4 6h16M4 12h16M4 18h16",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
  close: "M6 6l12 12M18 6L6 18",
  report: "M5 3h14v18H5zM8 16v-3M12 16V9M16 16v-5M8 6h8",
  plus: "M12 5v14M5 12h14",
  import: "M12 3v12M7 10l5 5 5-5M4 17v3h16v-3",
  sidebar: "M4 4h16v16H4zM9 4v16",
};

export function Icon({ name, size = 15 }: { name: keyof typeof P | string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[name] ?? ""} />
    </svg>
  );
}
