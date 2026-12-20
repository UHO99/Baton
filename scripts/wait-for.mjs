// 사용: node scripts/wait-for.mjs <url> [<url> ...]
// 모든 주소가 응답할 때까지 기다린다(최대 180초). Electron과 같은 Node 네트워크 스택을 써서
// PowerShell 프록시·IPv6 차이로 인한 오탐을 피하고, 어떤 주소가 안 뜨는지 10초마다 보여 준다.
// --once: 한 번만 확인하고 바로 결과를 돌려준다(이미 떠 있는 서버 감지용).
const once = process.argv.includes("--once");
const urls = process.argv.slice(2).filter((a) => a !== "--once");
const deadline = Date.now() + 180_000;
const ok = new Set();
let lastReport = 0;

async function probe(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return res.status < 500 ? null : `HTTP ${res.status}`;
  } catch (e) {
    return e.cause?.code ?? e.name ?? String(e);
  }
}

if (once) {
  const results = await Promise.all(urls.map(probe));
  process.exit(results.every((r) => r === null) ? 0 : 1);
}

while (Date.now() < deadline) {
  const waiting = [];
  for (const url of urls) {
    if (ok.has(url)) continue;
    const err = await probe(url);
    if (err === null) {
      ok.add(url);
      console.log(`  준비됨: ${url}`);
    } else waiting.push(`${url} (${err})`);
  }
  if (waiting.length === 0) process.exit(0);
  if (Date.now() - lastReport > 10_000) {
    console.log(`  기다리는 중: ${waiting.join(", ")}`);
    lastReport = Date.now();
  }
  await new Promise((r) => setTimeout(r, 1000));
}
console.error(`\n시간 초과: ${urls.filter((u) => !ok.has(u)).join(", ")} 가 응답하지 않습니다.`);
process.exit(1);
