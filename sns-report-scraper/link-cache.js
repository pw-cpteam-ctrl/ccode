/**
 * 주소로 읽은 게시물 결과를 주소별로 쌓아두는 저장소.
 *
 * 왜 필요했나 — 링크를 여러 개 넣고 한 번에 읽을 때, 지금까지는 전부 메모리에만 있었다.
 * 40번째에서 끊기면 앞의 39개도 같이 날아가서 처음부터 다시 읽어야 했다. 글 하나당 10초쯤
 * 걸리니 48개짜리면 8분을 통째로 버리는 셈이고, 인스타는 중간에 막히는 일이 드물지 않다.
 *
 * 한 건 읽을 때마다 바로 적어두면, 다시 돌렸을 때 남은 것만 읽으면 된다. 48개를 한 번에
 * 돌리지 않고 12개씩 나눠 돌려도 마지막에 전부 모인다.
 *
 * 지표는 시간이 갈수록 늘어나므로, 같은 주소를 다시 읽으면 나중 값으로 덮어쓴다.
 */
const fs = require('fs');
const path = require('path');

/** 저장된 기록을 읽는다. 없거나 깨졌으면 빈 것으로 시작한다(기록 때문에 수집이 막히면 안 된다). */
function loadLinkCache(cachePath) {
  if (!cachePath) return { entries: {} };
  try {
    const data = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    return data && typeof data.entries === 'object' ? data : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

/**
 * 한 건을 적어둔다. 읽을 때마다 바로 부르는 용도라 통째로 다시 쓴다 —
 * 48건 남짓이라 파일이 작고, 중간에 멈춰도 파일이 깨지지 않는 쪽이 더 중요하다.
 */
function saveLinkResult(cachePath, url, result) {
  if (!cachePath || !url) return;
  try {
    const cache = loadLinkCache(cachePath);
    cache.entries[url] = { readAt: new Date().toISOString(), result };
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    // 쓰다가 멈춰도 원본이 남게 옆에 쓰고 바꿔치운다.
    const tmp = `${cachePath}.writing`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
    fs.renameSync(tmp, cachePath);
  } catch (e) {
    console.warn(`⚠️ 읽은 결과를 기록하지 못했습니다(수집은 계속됩니다): ${e.message}`);
  }
}

/**
 * 다시 읽지 않아도 되는 주소인지. maxAgeHours가 지난 기록은 낡은 것으로 본다.
 * 0이면 기간을 따지지 않는다(한 번 읽었으면 그대로 쓴다).
 */
function isFresh(entry, maxAgeHours) {
  if (!entry || !entry.result || entry.result.ok !== true) return false;
  if (!maxAgeHours) return true;
  const age = (Date.now() - new Date(entry.readAt).getTime()) / 3600000;
  return Number.isFinite(age) && age <= maxAgeHours;
}

module.exports = { loadLinkCache, saveLinkResult, isFresh };
