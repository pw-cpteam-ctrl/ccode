/**
 * 링크로 게시물 하나씩 직접 읽어오기 — "⚔️ 게시글 맞대결"용 수집기.
 *
 * 기존 twitter.js/instagram.js는 **프로필 타임라인을 최신순으로 스크롤**해서 기간 안에
 * 들어오는 글을 걷어오는 방식이라, 몇 주 전 글 하나를 보려고 해도 그 사이 전부를 지나가야 함
 * (8월 20일 글 하나 보려다 3주치를 스크롤하게 되는 문제). 반대로 여기서는 볼 글의 주소를
 * 사람이 직접 알려주므로, 그 페이지만 열어서 읽으면 끝 — 링크 개수만큼만 걸림.
 *
 * 그래서 이 모듈엔 날짜 범위 개념이 아예 없음. "언제 올라온 글이냐"는 결과에 담아서
 * 리포트가 경과일을 계산하는 데만 씀(맞대결은 양쪽 게시일이 다른 게 정상이라 거르면 안 됨).
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { applyStealth, STEALTH_LAUNCH_ARGS, STEALTH_CONTEXT_OPTIONS } = require('./browser-stealth');
const { loadLinkCache, saveLinkResult, isFresh } = require('./link-cache');

const X_SESSION = './x-session.json';
const IG_SESSION = './instagram-session.json';

/**
 * 못 읽은 페이지를 파일로 남김. 실제 화면을 볼 수 없는 상태에서 셀렉터를 추측으로 고치다가
 * 여러 번 틀린 적이 있어서, 실패하면 실물을 남겨 다음에 한 번에 고치게 하려는 목적.
 */
function dumpPage(debugDir, fileName, html) {
  if (!debugDir || !html) return;
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    const dumpPath = path.join(debugDir, fileName);
    fs.writeFileSync(dumpPath, html);
    console.log(`[link] ⓘ 원인을 정확히 짚을 수 있게 이 페이지를 파일로 남겼습니다: ${dumpPath}`);
  } catch (e) {
    console.warn(`[link] 페이지 저장 실패: ${e.message}`);
  }
}

/**
 * 주소만 보고 어느 플랫폼 글인지 판단. 여기서 못 알아보는 주소는 수집 대상에서 빼고
 * "왜 못 읽었는지"를 리포트에 그대로 남김 — 조용히 빠지면 사람이 링크를 잘못 넣은 건지
 * 도구가 실패한 건지 구분할 수 없음.
 */
function classifyUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return { ok: false, error: '주소가 비어 있음' };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: '주소 형식이 아님 (http로 시작하는 링크를 넣어주세요)' };
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

  if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') {
    const m = parsed.pathname.match(/^\/([^/]+)\/status(?:es)?\/(\d+)/);
    if (!m) return { ok: false, error: 'X 게시물 주소가 아님 (…/status/숫자 형태여야 함)' };
    // 주소에 ?t=…&s=20 같은 공유용 추적 파라미터가 붙어 오는 게 흔한데, 그대로 열면
    // 리다이렉트가 한 번 더 붙어서 느려짐 — 필요한 부분만 남겨서 정규화.
    return { ok: true, platform: 'twitter', account: m[1], postId: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
  }

  if (host === 'instagram.com') {
    const m = parsed.pathname.match(/^\/(?:[^/]+\/)?(p|reel|tv)\/([^/]+)/);
    if (!m) return { ok: false, error: '인스타그램 게시물 주소가 아님 (…/p/… 또는 …/reel/… 형태여야 함)' };
    return { ok: true, platform: 'instagram', postId: m[2], url: `https://www.instagram.com/${m[1]}/${m[2]}/` };
  }

  return { ok: false, error: 'X(트위터)/인스타그램 링크만 읽을 수 있음' };
}

/**
 * X 게시물 페이지 **안에서** 실행되는 추출 함수(page.evaluate로 넘겨짐).
 * 별도 함수로 빼둔 이유: X 화면 구조를 흉내 낸 페이지에 이 함수를 그대로 돌려서
 * 검증할 수 있게 하려는 것 — 실제 X에 접속하지 않고도 셀렉터를 검증하기 위함
 * (인용 수를 감으로 짠 셀렉터로 두 번 틀렸어서 이렇게 바꿈).
 *
 * "1.2만", "3,456", "12K" 같은 표기를 그대로 문자열로 넘김 — 숫자 변환은 aggregate.parseCount가 담당.
 */
function readTwitterInPage(postId) {
    // 답글이 아니라 "이 주소의 글"을 집어야 함 — 글 안에 자기 자신의 status 링크(시각 링크)가
    // 들어 있다는 점을 이용해서 id가 일치하는 article만 고름. 못 찾으면 첫 번째 article로
    // 넘어가되(구조가 바뀐 경우 대비) 그 사실을 결과에 남김.
    const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
    let article = articles.find(a => a.querySelector(`a[href*="/status/${postId}"]`));
    const exact = Boolean(article);
    if (!article) article = articles[0];
    if (!article) return null;

    // ⚠️ X는 **내가 이미 누른** 버튼의 이름을 바꿔 달음: retweet→unretweet, like→unlike.
    // 우리는 자사 계정으로 로그인한 채 보기 때문에, 자사가 자기 이벤트 글을 리포스트해두면
    // retweet 버튼이 아예 없어서 리트윗 수가 '-'로 빠짐(실제로 겪음 — RT 이벤트인데
    // 리트윗이 안 나오면 리포트의 핵심이 빠지는 것). 두 이름을 다 보게 함.
    //
    // 숫자는 두 군데서 읽을 수 있음: 버튼 안 텍스트(app-text-transition-container)와
    // aria-label("좋아요 1,234개"). 텍스트 쪽이 비어 있는 경우가 있어서 aria-label로 보강.
    const countOf = (...testids) => {
      let btn = null;
      for (const id of testids) {
        btn = article.querySelector(`[data-testid="${id}"]`);
        if (btn) break;
      }
      if (!btn) return null;
      const span = btn.querySelector('span[data-testid="app-text-transition-container"]');
      const text = span ? span.innerText.trim() : '';
      if (text) return text;
      const label = btn.getAttribute('aria-label') || '';
      const m = label.match(/[\d,.]+[만천KM]?/);
      return m ? m[0] : '0';
    };

    // 인용(quote) 수는 액션 버튼이 아니라 상세 페이지의 통계 줄
    // ("리포스트 · 인용 · 마음에 들어요")에 있는 "…/status/<id>/quotes" 링크에 붙어 있음.
    //
    // ⚠️ 두 번 틀렸던 부분이라 방식을 바꿈:
    //  (1) 이 통계 줄은 article **밖**에 그려지는 경우가 있어서 article 안에서만 찾으면
    //      아예 안 걸림 → 문서 전체에서 이 글의 id로 찾는다.
    //  (2) 예전엔 링크를 못 찾으면 무조건 '0'으로 읽었는데, 그 바람에 셀렉터가 틀린
    //      상황이 전부 "정상적인 0"으로 위장돼서 버그가 안 보였음(실제로 겪음).
    //      그래서 같은 줄의 형제 링크(리포스트/마음에 들어요 목록)가 있는지로
    //      "줄은 찾았는데 인용 항목만 없다(= 진짜 0)"와 "줄 자체를 못 찾았다(= 못 읽음,
    //      null → 리포트에 '-')"를 구분한다. 못 읽은 건 못 읽었다고 보여야 고칠 수 있음.
    const statLink = suffix => document.querySelector(`a[href$="/${postId}/${suffix}"]`);
    const numberIn = s => {
      const m = String(s || '').match(/[\d,.]+\s*[만천KM]?/);
      return m ? m[0].replace(/\s+/g, '') : null;
    };

    const quoteOf = () => {
      // ① 이 글의 인용 목록 링크. href가 정확히 잡히면 가장 확실함.
      const q = statLink('quotes');
      if (q) {
        const n = numberIn(q.innerText) || numberIn(q.getAttribute('aria-label'));
        if (n) return n;
      }

      // ② 화면에 보이는 글자를 그대로 찾는다 — 구조(어느 div 안에 있는지)에 의존하지
      //    않으므로 X가 레이아웃을 바꿔도 안 깨짐. "37 인용" / "37 Quotes" / "인용 37".
      //
      //    ⚠️ 예전엔 "글자 노드만 가진 요소(children.length === 0)"로 제한했는데, X는
      //    숫자와 단어를 서로 다른 span에 나눠 그림
      //    (<a><span><span>37</span></span><span>인용</span></a>) — 그래서 한 덩어리로
      //    된 요소가 아예 없어서 못 찾았음. 지금은 자식이 있어도 되고, 대신 "합친 글자가
      //    짧은 것"만 후보로 봐서 페이지를 통째로 감싼 상위 요소가 걸리지 않게 한다.
      //    (여러 개가 걸리면 가장 짧은 = 가장 안쪽 것을 택함)
      const QUOTE_RES = [
        /^([\d,.]+\s*[만천KM]?)\s*(?:인용|Quotes?|引用)$/i,
        /^(?:인용|Quotes?|引用)\s*([\d,.]+\s*[만천KM]?)(?:개)?$/i,
      ];
      let best = null;
      for (const el of document.querySelectorAll('a, span, div')) {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 24) continue; // 상위 컨테이너 배제(숫자+단어면 넉넉히 24자 이내)
        for (const re of QUOTE_RES) {
          const m = t.match(re);
          if (m && (!best || t.length < best.len)) best = { n: m[1], len: t.length };
        }
      }
      if (best) return best.n.replace(/\s+/g, '');

      // ③ 액션바 aria-label에 들어오는 경우("… 인용 37개 …")
      const group = article.querySelector('[role="group"]');
      const label = group ? (group.getAttribute('aria-label') || '') : '';
      const fromGroup = label.match(/(?:인용|Quotes?)\s*([\d,.]+[만천KM]?)|([\d,.]+[만천KM]?)\s*(?:인용|Quotes?)/i);
      if (fromGroup) return (fromGroup[1] || fromGroup[2]);

      // 여기까지 못 찾았으면 0으로 단정하지 않는다 — 예전엔 '0'을 넣었다가, 셀렉터가
      // 틀린 상황이 전부 "정상적인 0"으로 위장돼서 버그가 안 보였음(실제로 겪음).
      // 통계 줄의 형제 링크가 있으면 "줄은 찾았는데 인용 항목만 없다 = 진짜 0"으로 본다.
      const rowFound = Boolean(statLink('retweets') || statLink('likes'));
      return rowFound ? '0' : null;
    };

    // 셀렉터를 실제 X 화면 없이 맞출 수 없어서 남기는 계측용 — 인용을 못 읽었을 때
    // 어떤 통계 링크들이 실제로 있었는지 로그로 보고 셀렉터를 고치기 위함.
    const statHrefs = [...document.querySelectorAll('a[href*="/status/"]')]
      .map(a => a.getAttribute('href'))
      .filter(h => h && /\/(quotes|retweets|likes|reposts)(\?|$)/.test(h))
      .slice(0, 10);
    // 텍스트 경로까지 실패했을 때 무엇이 있었는지 보기 위한 계측 — "숫자 + 단어" 꼴로
    // 화면에 있던 짧은 문구들(리포스트/인용/마음에 들어요/북마크/조회 등)
    const statTexts = [...document.querySelectorAll('a, span, div')]
      .filter(el => el.children.length === 0)
      .map(el => (el.textContent || '').trim())
      .filter(t => /^[\d,.]+\s*[만천KM]?\s*\S{1,8}$/.test(t))
      .slice(0, 12);

    const timeEl = article.querySelector('time[datetime]');
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const authorLink = article.querySelector('a[href*="/status/"]');
    const account = authorLink ? (authorLink.getAttribute('href').match(/^\/([^/]+)\//) || [])[1] || '' : '';

    return {
      exactMatch: exact,
      account,
      datetime: timeEl ? timeEl.getAttribute('datetime') : null,
      text: textEl ? textEl.innerText : '',
      likes: countOf('like', 'unlike'),
      retweets: countOf('retweet', 'unretweet'),
      quotes: quoteOf(),
      // 조회수는 버튼이 아니라 통계 줄에 글자로만 있다("1.2만 조회수"). 원본 응답이 1순위이고
      // 이건 그게 비었을 때의 대비책이라, 줄임 표기가 섞일 수 있다.
      views: (function () {
        for (const t of statTexts) {
          const m = String(t).match(/([\d.,]+\s*[만천KM]?)\s*(조회|views?)/i);
          if (m) return m[1].trim();
        }
        return null;
      })(),
      statHrefs, statTexts,
      comments: countOf('reply'),
    };
}

/**
 * X가 자기 서버에서 받아오는 원본 응답(GraphQL JSON)에서 이 글의 지표를 찾아낸다.
 *
 * 왜 이걸 주 경로로 쓰나: 화면(DOM)을 긁는 방식은 X가 마크업을 조금만 바꿔도 깨지고,
 * 특히 인용 수는 액션 버튼이 아니라 늦게 채워지는 통계 줄에 있어서 읽기가 계속 실패했음.
 * 반면 이 JSON에는 quote_count/retweet_count/favorite_count/reply_count가 **정확한 숫자로**
 * 들어있음(화면에 "1.2만"으로 축약돼 보이는 것도 여기선 12345처럼 그대로). 화면이 어떻게
 * 그려지든 무관하므로 훨씬 안정적임.
 *
 * 응답 구조(어느 키 밑에 있는지)는 X가 자주 바꾸므로 경로를 고정하지 않고, 객체 전체를
 * 훑어서 "rest_id가 이 글 id이고 legacy에 quote_count가 있는" 객체를 찾는다.
 */
function findTweetCountsInJson(root, postId) {
  const stack = [root];
  let steps = 0;
  while (stack.length && steps < 200000) {
    const node = stack.pop();
    steps++;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { for (const v of node) stack.push(v); continue; }

    const legacy = node.legacy;
    const idMatches = String(node.rest_id || (legacy && legacy.id_str) || '') === String(postId);
    if (idMatches && legacy && typeof legacy === 'object' && legacy.quote_count !== undefined) {
      return {
        quotes: legacy.quote_count,
        retweets: legacy.retweet_count,
        likes: legacy.favorite_count,
        comments: legacy.reply_count,
        // 조회수(노출). 글이 얼마나 퍼졌는지를 보는 유일한 직접 지표라, 반응 수와 나란히
        // 두면 "많이 퍼져서 반응이 많았나, 적게 퍼졌는데도 반응이 좋았나"를 가를 수 있다.
        // 문자열로 올 때가 있어 숫자로 바꿔둔다.
        views: node.views && node.views.count != null ? Number(node.views.count) : null,
      };
    }
    for (const k of Object.keys(node)) stack.push(node[k]);
  }
  return null;
}

/**
 * "화면에 숫자가 뜰 때까지" 기다리되, 원본 응답으로 이미 받았으면 즉시 그만둔다.
 *
 * 왜 필요했나 — X·인스타는 숫자를 두 경로로 준다. 하나는 화면에 그려지는 글자, 다른 하나는
 * 페이지가 주고받는 원본 응답이다. 원본 응답 쪽이 더 정확해서 그걸 우선 쓰는데, 정작
 * 기다리는 코드는 그 사실을 모른 채 화면만 쳐다보고 있었다. 그래서 숫자를 이미 다 받아놓고도
 * 제한 시간(X 10초·인스타 8초)을 꽉 채우는 일이 흔했다. 글이 스무 건이면 3분 가까이가
 * 아무것도 기다리지 않는 데 쓰인다.
 *
 * 두 기다림을 경주시켜서 먼저 끝나는 쪽을 따른다. 쓰는 값은 전과 똑같으므로 정확도는
 * 변하지 않고, 줄어드는 건 '이미 받은 뒤의 헛된 대기'뿐이다.
 *
 * @param {Function} alreadyGot 원본 응답으로 충분히 받았는지 판단 — 참이 되는 순간 그만둔다
 */
async function waitForScreenUnlessAlreadyGot(page, pageFn, arg, timeout, alreadyGot) {
  if (alreadyGot()) return 'already';           // 들어오기도 전에 이미 받은 경우
  const onScreen = (arg === undefined
    ? page.waitForFunction(pageFn, { timeout })
    : page.waitForFunction(pageFn, arg, { timeout })
  ).then(() => 'screen').catch(() => 'timeout');
  // 응답은 이 함수 밖(page.on('response'))에서 채워지므로, 짧게 되물어보는 수밖에 없다.
  const byResponse = (async () => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (alreadyGot()) return 'already';
      await new Promise(r => setTimeout(r, 100));
    }
    return 'timeout';
  })();
  const who = await Promise.race([onScreen, byResponse]);
  onScreen.catch(() => {});   // 진 쪽이 나중에 터져도 조용히 넘긴다
  return who;
}

async function readTwitterPost(page, target) {
  // ⚠️ 응답 가로채기는 goto **전에** 붙여야 함 — 페이지를 열고 나서 붙이면 이미 지나간
  // 응답을 놓침.
  const seen = { counts: null, graphqlUrls: [] };
  const onResponse = async (res) => {
    const url = res.url();
    if (!/\/(graphql|i\/api)\//.test(url)) return;
    seen.graphqlUrls.push(url.split('?')[0]);
    try {
      if (!/json/.test(res.headers()['content-type'] || '')) return;
      const json = await res.json();
      const found = findTweetCountsInJson(json, target.postId);
      if (found) seen.counts = found;
    } catch (e) { /* 응답 하나 못 읽는 건 무시 — 다른 응답에 또 들어옴 */ }
  };
  page.on('response', onResponse);

  try {
    await gotoStable(page, target.url);
    // 게시물 상세 페이지엔 답글도 같은 article로 렌더링됨 — 본문 글이 그려질 때까지만 기다림.
    await page.waitForSelector('article[data-testid="tweet"]', { timeout: 20000 });

    // 통계 줄("N 리포스트 · N 인용 · N 마음에 들어요")은 본문·버튼보다 늦게 채워짐.
    // 예전엔 1.5초 고정으로 기다리고 바로 읽어서, 좋아요·리트윗은 읽히는데 인용만 계속
    // 비어 있었음(인스타에서 겪은 것과 같은 레이스 컨디션). 이제 원본 응답이 오거나
    // 화면에 그 줄이 나타날 때까지 기다린다 — 안 나타나도 죽지 않고 그대로 진행.
    // 화면 밖 요소는 아예 안 그려질 수 있어서(가상 렌더링) 살짝 스크롤해 렌더링을 유도.
    await page.evaluate(() => window.scrollBy(0, 220)).catch(() => {});
    await waitForScreenUnlessAlreadyGot(
      page,
      (postId) => {
        if (document.querySelector(`a[href$="/${postId}/quotes"]`)) return true;
        if (document.querySelector(`a[href$="/${postId}/retweets"]`)) return true;
        return [...document.querySelectorAll('a, span, div')].some(el => {
          const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
          return t.length <= 24 && /(인용|Quotes?|引用)/i.test(t) && /[\d,.]/.test(t);
        });
      },
      target.postId,
      10000,
      // 화면을 기다리는 건 인용 수 때문이다. 원본 응답으로 이미 받았으면 기다릴 이유가 없다.
      () => seen.counts && seen.counts.quotes != null,
    );
    // 응답이 살짝 늦게 오는 경우가 있어 조금 더 기다림
    for (let i = 0; i < 10 && !seen.counts; i++) await page.waitForTimeout(400);

    const parsed = await page.evaluate(readTwitterInPage, target.postId);
    if (!parsed) return null;

    // 원본 응답에서 찾았으면 그 값이 화면 글자보다 정확함(축약 없음) — 우선 적용.
    // 화면에서 못 읽은 칸도 여기서 채워짐.
    if (seen.counts) {
      const pick = (v, fallback) => (typeof v === 'number' ? String(v) : fallback);
      parsed.quotes = pick(seen.counts.quotes, parsed.quotes);
    parsed.views = pick(seen.counts.views, parsed.views);
      parsed.retweets = pick(seen.counts.retweets, parsed.retweets);
      parsed.likes = pick(seen.counts.likes, parsed.likes);
      parsed.comments = pick(seen.counts.comments, parsed.comments);
      parsed.countsFrom = 'api';
    } else {
      parsed.countsFrom = 'dom';
    }
    parsed.graphqlUrls = seen.graphqlUrls.slice(0, 20);
    parsed.pageHtml = parsed.quotes === null ? await page.content() : null;
    return parsed;
  } finally {
    page.off('response', onResponse);
  }
}

/**
 * 인스타가 자기 서버에서 받아오는 원본 응답(JSON)에서 이 글의 지표를 찾아낸다.
 * X에서 인용 수를 세 번 연속 못 읽다가 이 방식으로 바꿔서 해결한 것과 같은 접근 —
 * 화면을 긁는 방식은 레이아웃이 바뀌면 그대로 깨지지만, 이 JSON은 화면과 무관하다.
 *
 * ⚠️ 릴스(/reel/)가 통째로 실패하던 이유가 정확히 그 화면 의존성이었음: 아래 화면 읽기는
 * `time[datetime]`이 없으면 무조건 null을 돌려주는데, 릴스 화면엔 그 요소가 없다.
 * 실데이터로 확인함 — 일반 게시물(/p/) 10건은 전부 성공, 릴스 2건은 전부 실패.
 * (그때 뜬 "삭제됐거나 비공개일 수 있음"은 틀린 안내였다. 글은 멀쩡히 공개돼 있었고,
 *  우리 쪽이 그 화면 구조를 몰랐을 뿐이다.)
 *
 * 응답의 키 경로는 인스타가 자주 바꾸므로 고정하지 않고 객체 전체를 훑는다. 다만 **이 글이
 * 확실한 것만** 채택한다(code/shortcode가 주소의 코드와 일치). 화면에는 추천 릴스 등 다른
 * 글의 지표도 같이 실려 오기 때문에, 아무거나 집으면 조용히 남의 숫자가 들어간다.
 */
function findInstagramCountsInJson(root, code) {
  const num = (...vals) => { for (const v of vals) if (typeof v === 'number') return v; return null; };
  const captionOf = node => {
    if (node.caption && typeof node.caption.text === 'string') return node.caption.text;
    const edges = node.edge_media_to_caption && node.edge_media_to_caption.edges;
    if (Array.isArray(edges) && edges[0] && edges[0].node) return edges[0].node.text || '';
    return null;
  };
  const stack = [root];
  let steps = 0;
  while (stack.length && steps < 200000) {
    const node = stack.pop(); steps++;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) { for (const v of node) stack.push(v); continue; }
    const codeMatches = node.code === code || node.shortcode === code;
    const likes = num(node.like_count,
      node.edge_media_preview_like && node.edge_media_preview_like.count,
      node.edge_liked_by && node.edge_liked_by.count);
    const comments = num(node.comment_count,
      node.edge_media_to_comment && node.edge_media_to_comment.count,
      node.edge_media_to_parent_comment && node.edge_media_to_parent_comment.count);
    if (codeMatches && (likes !== null || comments !== null)) {
      const ts = num(node.taken_at, node.taken_at_timestamp);
      return {
        likes, comments,
        datetime: ts ? new Date(ts * 1000).toISOString() : null,
        caption: captionOf(node),
        account: (node.user && node.user.username) || (node.owner && node.owner.username) || null,
      };
    }
    for (const k of Object.keys(node)) stack.push(node[k]);
  }
  return null;
}

async function readInstagramPost(page, target) {
  // ⚠️ goto 전에 붙여야 함 — 페이지를 여는 순간 오가는 응답을 놓치면 의미가 없음.
  const seen = { counts: null, apiUrls: [] };
  const onResponse = async (res) => {
    const url = res.url();
    if (!/\/(graphql|api\/v1)\//.test(url)) return;
    seen.apiUrls.push(url.split('?')[0]);
    try {
      if (!/json/.test(res.headers()['content-type'] || '')) return;
      const found = findInstagramCountsInJson(await res.json(), target.postId);
      if (found) seen.counts = found;
    } catch (e) { /* 응답 본문을 못 읽는 경우가 있어 조용히 넘어감 */ }
  };
  page.on('response', onResponse);
  try {
    return await readInstagramPostInner(page, target, seen);
  } finally {
    page.off('response', onResponse);
  }
}


/**
 * 글 하나를 연다. 앞 글이 남긴 화면 이동에 가로채이면 다시 시도한다.
 *
 * 왜 필요한가 — 인스타는 한 페이지 안에서 주소만 바꿔 끼우는 방식(SPA)이라, 앞 글을
 * 읽고 넘어간 뒤에도 그 글이 걸어둔 이동이 뒤늦게 실행될 때가 있다. 그러면 다음 글을
 * 여는 중에 끼어들어서
 *   Navigation to "...10월글" is interrupted by another navigation to "...9월글"
 * 로 실패한다. 링크가 잘못된 게 아니라 순서가 꼬인 것이라, 그 글만 읽히지 않고 리포트에서
 * 조용히 빠진다(실제로 10월 인스타 글 하나가 이렇게 빠졌다).
 *
 * 매번 빈 화면을 한 번 거쳐서 앞 글이 남긴 이동을 끊고 연다. 그래도 끼어들면 잠깐 기다렸다
 * 다시 연다 — 두 번째에는 앞 글의 이동이 이미 끝나 있다.
 */
async function gotoStable(page, url, options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await page.goto('about:blank').catch(() => {});
      return await page.goto(url, { waitUntil: 'domcontentloaded', ...options });
    } catch (err) {
      lastError = err;
      if (!/interrupted by another navigation/i.test(err.message)) throw err;
      console.warn(`   (앞 글이 남긴 이동에 가로채여 다시 엽니다 — ${attempt}번째)`);
      await page.waitForTimeout(800 * attempt);
    }
  }
  throw lastError;
}


// 인스타 글 주소의 짧은 글자를 글 번호로 되돌린다. 인스타가 쓰는 64글자 표기법이다.
const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function instagramShortcodeToMediaId(shortcode) {
  let n = 0n;
  for (const ch of String(shortcode || '')) {
    const i = IG_ALPHABET.indexOf(ch);
    if (i < 0) return null;          // 모르는 글자가 섞이면 번호를 못 만든다
    n = n * 64n + BigInt(i);
  }
  return n > 0n ? n.toString() : null;
}

/**
 * 정확한 좋아요·댓글 수를 인스타에 직접 물어본다. 못 받으면 null(그러면 화면 숫자를 쓴다).
 * 화면 글자와 달리 줄임이 없어서 달별 비교에 쓸 수 있는 값이다.
 */
async function readInstagramExactCounts(page, target) {
  const mediaId = instagramShortcodeToMediaId(target.postId);
  if (!mediaId) return null;
  const json = await page.evaluate(async (id) => {
    try {
      const res = await fetch(`/api/v1/media/${id}/info/`, {
        headers: { 'x-ig-app-id': '936619743392459' },   // 이 값이 없으면 인스타가 거절한다
        credentials: 'include',
      });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  }, mediaId).catch(() => null);

  const item = json && Array.isArray(json.items) ? json.items[0] : null;
  if (!item) return null;
  const likes = typeof item.like_count === 'number' ? item.like_count : null;
  const comments = typeof item.comment_count === 'number' ? item.comment_count : null;
  if (likes === null && comments === null) return null;
  return { likes, comments };
}

async function readInstagramPostInner(page, target, seen) {
  await gotoStable(page, target.url);
  // 인스타는 사진·캡션을 먼저 그리고 좋아요/댓글 숫자를 뒤늦게 채움 — 고정 대기로 읽으면
  // 게시물마다 성공/실패가 갈림(instagram.js에서 같은 문제를 겪고 대기 조건으로 바꿨음).
  // 안 나타나도 죽지 않고 그대로 진행(좋아요 숨긴 글 등).
  // 원본 응답으로 숫자를 이미 받았으면 화면을 기다리지 않는다 — 같은 값을 두 경로로
  // 얻는 것이라, 받아놓고도 8초를 더 기다리는 건 순수한 낭비였다.
  await waitForScreenUnlessAlreadyGot(page, () => {
    const numeric = /^[\d,.]+[만천KM]?$/;
    const byCoord = [...document.querySelectorAll('span')].some(el => {
      const r = el.getBoundingClientRect();
      return r.x > 700 && r.y > 400 && r.y < 580 && numeric.test(el.innerText.trim());
    });
    if (byCoord) return true;
    return [...document.querySelectorAll('span')].some(el => /명이 좋아합니다|likes$/.test(el.innerText));
  }, undefined, 8000, () => !!seen.counts);

  // 원본 응답이 화면보다 늦게 도착하는 경우가 있어 조금 더 기다려줌(X와 같은 처리).
  for (let i = 0; i < 10 && !seen.counts; i++) await page.waitForTimeout(400);

  const parsed = await page.evaluate(readInstagramInPage);

  // 화면에서 하나도 못 건졌고 원본 응답도 못 받았으면 그때만 실패로 본다.
  if (!parsed && !seen.counts) {
    return { failed: true, apiUrls: seen.apiUrls.slice(0, 20), pageHtml: await page.content() };
  }

  const out = parsed || { exactMatch: true, account: '', datetime: null, text: '', likes: null, comments: null, retweets: null };
  if (seen.counts) {
    // 원본 응답이 있으면 그쪽을 씀 — 화면 숫자는 "1.2만"처럼 반올림돼 있고 릴스에선 아예 없음.
    if (seen.counts.likes !== null) out.likes = String(seen.counts.likes);
    if (seen.counts.comments !== null) out.comments = String(seen.counts.comments);
    if (seen.counts.datetime) out.datetime = out.datetime || seen.counts.datetime;
    if (seen.counts.account) out.account = out.account || seen.counts.account;
    if (seen.counts.caption) out.text = out.text || seen.counts.caption;
    out.countsFrom = 'api';
  } else {
    // 원본 응답이 안 잡혔으면 직접 물어본다.
    //
    // 왜 필요한가 — 한국어 인스타는 1,000이 넘으면 화면에 '1.4천'처럼 줄여 적는다. 그걸
    // 되돌리면 1,400이 되는데 실제로는 1,350~1,449 사이 어떤 값이든 될 수 있다. 달마다
    // 비교하려고 모으는 숫자인데 ±50씩 흔들리면 추이를 못 본다. 실제로 6~9월 좋아요가
    // 전부 100 단위로 딱 떨어진 어림값으로 수집된 적이 있다(1,400/1,200/1,700/1,600).
    //
    // 글 주소의 짧은 글자(DeLv9twIGbD)에는 글 번호가 그대로 들어 있어서, 그걸 풀면 인스타에
    // 정확한 수를 물어볼 수 있다. 페이지 안에서 부르므로 로그인 상태가 그대로 따라간다.
    const exact = await readInstagramExactCounts(page, target);
    if (exact) {
      if (exact.likes !== null) out.likes = String(exact.likes);
      if (exact.comments !== null) out.comments = String(exact.comments);
      out.countsFrom = 'api-direct';
    } else {
      out.countsFrom = 'dom';
    }
  }
  out.apiUrls = seen.apiUrls.slice(0, 20);
  // 원본 응답을 못 받았으면(화면 읽기로 때웠으면) 무조건 페이지를 남긴다.
  // ⚠️ 예전엔 "좋아요·댓글 둘 다 null일 때만" 남겼는데, 화면 읽기가 **틀린 숫자를 성공처럼**
  //   돌려주는 경우엔(실제로 릴스에서 좋아요 295·댓글 295로 같은 값이 나왔음) 조건에 안 걸려서
  //   진단 재료가 하나도 안 남았다. 값이 나왔는지가 아니라 **어디서 나왔는지**로 판단해야 한다.
  // 정확한 수를 받아낸 경우(가로챘든 직접 물어봤든)는 진단할 게 없으니 페이지를 안 남긴다.
  out.pageHtml = (out.countsFrom === 'api' || out.countsFrom === 'api-direct') ? null : await page.content();
  return out;
}

// 화면(DOM)에서 읽기 — 원본 응답을 못 받았을 때의 대비책.
// ⚠️ 예전엔 `time[datetime]`이 없으면 통째로 null을 돌려줬는데, 릴스엔 그 요소가 없어서
//    릴스가 전부 "못 읽음"으로 떨어졌다. 이제 없는 항목은 null로 두고 나머지는 살린다 —
//    "하나라도 없으면 전부 버린다"가 실패 원인을 숨기던 지점이었음.
function readInstagramInPage() {
    const timeEl = document.querySelector('time[datetime]');

    const numeric = /^[\d,.]+[만천KM]?$/;

    // ── 액션 줄(좋아요·댓글 아이콘과 숫자 묶음)을 아이콘 기준으로 찾는다 ──
    // ⚠️ 예전엔 화면 좌표(x>700, y 400~580)로 숫자를 주웠다. 일반 게시물에선 우연히 맞았지만
    //    릴스는 세로 막대라 엉뚱한 걸 집었고, 무엇보다 **릴스 페이지엔 다음 릴스가 같이 실려
    //    있어서** 좌표가 조금만 어긋나면 남의 릴스 숫자를 우리 것으로 읽는다(실제 덤프에
    //    우리 릴스 295·100 바로 아래에 다른 릴스 5689·13이 있었음).
    //    아이콘의 <title>(좋아요/댓글)은 레이아웃이 바뀌어도 그대로라 이걸 기준점으로 쓴다.
    //    실제로 받아온 덤프 2개(일반 게시물 /p/, 릴스 /reel/)로 검증함.
    const titleText = t => (t.textContent || '').trim();
    const isLikeIcon = t => /^(좋아요|Like)$/i.test(titleText(t));
    const isCmtIcon = t => /^(댓글\s*달기|댓글|Comment)$/i.test(titleText(t));
    const leafNums = root => [...root.querySelectorAll('*')]
      .filter(e => !e.children.length && numeric.test((e.textContent || '').trim()))
      .map(e => (e.textContent || '').trim());

    let likes = null, comments = null;
    const svgTitles = [...document.querySelectorAll('svg title')];
    for (const t of svgTitles) {
      if (!isLikeIcon(t)) continue;
      // 좋아요 아이콘에서 위로 올라가며 **댓글 아이콘까지 함께 품는 가장 좁은 칸**을 찾는다.
      // 가장 좁은 칸이라야 아래에 붙은 다른 릴스가 섞여 들어오지 않는다.
      let node = t.closest('svg');
      for (let up = 0; up < 10 && node; up++) {
        node = node.parentElement;
        if (!node) break;
        const hasCmt = [...node.querySelectorAll('svg title')].some(isCmtIcon);
        if (!hasCmt) continue;
        const nums = leafNums(node);
        if (nums.length) { likes = nums[0]; comments = nums[1] || null; }
        break;
      }
      if (likes) break; // 댓글창의 하트처럼 숫자가 안 붙는 좋아요는 그냥 다음 후보로 넘어감
    }

    // 좋아요를 숨긴 게시물 등 — 문장으로만 적힌 경우
    if (!likes) {
      const el = [...document.querySelectorAll('span')].find(s => /명이 좋아합니다|likes$/.test(s.textContent || ''));
      const m = el && (el.textContent || '').match(/[\d,]+/);
      if (m) likes = m[0];
    }

    // 링크만 받았을 땐 계정 핸들을 주소에서 알 수 없어서(…/p/코드 형태) 페이지에서 읽어냄.
    // header 안에 못 찾는 레이아웃이 있어서(실제로 계정명이 빈칸으로 나옴) 대체 경로를 둠:
    // 시각 링크(/계정/p/코드)의 첫 칸, 그다음 og:title("… on Instagram" 앞부분).
    let account = '';
    const headerLink = document.querySelector('header a[href^="/"]');
    if (headerLink) account = headerLink.getAttribute('href').replace(/\//g, '');
    if (!account) {
      // /p/ 만 보던 것을 릴스(/reel/)·IGTV(/tv/)까지 넓힘 — 릴스 화면엔 /p/ 링크가 없어서
      // 이 경로가 통째로 헛돌고 계정명이 빈칸으로 나갔음.
      const permalink = [...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]')]
        .map(a => (a.getAttribute('href').match(/^\/([^/]+)\/(?:p|reel|tv)\//) || [])[1])
        .find(Boolean);
      if (permalink) account = permalink;
    }
    if (!account) {
      // og:title은 언어에 따라 "계정 on Instagram: …" 또는 "Instagram의 계정님: …" 두 형태다.
      // 예전엔 맨 앞 단어를 그냥 집어서 한국어 페이지에서 계정명이 "Instagram의"로 나왔음.
      // 한국어 표기의 이름에는 띄어쓰기가 들어간다("Instagram의 메가하우스 공식몰님 : …") —
      // 공백에서 끊으면 이름이 잘리거나 아예 못 잡는다. 님 앞까지 통째로 가져온다.
      const og = document.querySelector('meta[property="og:title"]');
      const c = og ? (og.getAttribute('content') || '') : '';
      const ko = c.match(/Instagram의\s+(.+?)님\s*[:：]/);
      const en = c.match(/^([^\s(•|]+)\s+on\s+Instagram/i);
      const pick = ((ko && ko[1]) || (en && en[1]) || '').trim();
      // 여기서 나오는 건 핸들이 아니라 표시 이름일 수 있지만, 빈칸보다는 낫다.
      if (pick && !/^Instagram/i.test(pick)) account = pick.replace(/^@/, '');
    }

    const spans = [...document.querySelectorAll('span[dir="auto"]')].sort((a, b) => b.innerText.length - a.innerText.length);
    let caption = '';
    if (account) {
      const re = new RegExp(`${account}\\s*\\n\\s*\\n?\\s*(?:수정됨\\s*)?(?:•\\s*)?\\d+[\\w가-힣]+\\s*\\n([\\s\\S]+)`);
      for (const span of spans) {
        const m = span.innerText.match(re);
        if (m) { caption = m[1]; break; }
      }
    }
    if (!caption && spans[0]) caption = spans[0].innerText;

    // 아무것도 못 건졌으면 null — 있지도 않은 값을 빈 껍데기로 돌려주면 "성공했는데 다 빈칸"이
    // 돼서 실패 원인을 숨긴다(X 인용 수 때 겪은 것과 같은 함정).
    if (!timeEl && likes === null && comments === null && !caption) return null;

    return {
      exactMatch: true, account,
      datetime: timeEl ? timeEl.getAttribute('datetime') : null,
      text: caption, likes, comments, retweets: null,
    };
}

/**
 * 주소 목록을 받아 각 게시물의 지표를 읽어옴. 실패한 건도 배열에서 빼지 않고 error를 담아
 * 그대로 돌려줌 — 리포트에서 "왜 이 글은 숫자가 없는지"를 보여줘야 하기 때문.
 *
 * @param {object} opts
 * @param {string[]} opts.urls 게시물 주소 목록
 * @param {boolean} [opts.headless=true] 링크 몇 개만 여는 작업이라 기본은 창 없이
 * @param {string} [opts.cacheFile] 읽은 결과를 한 건씩 적어둘 파일. 다시 돌리면 이미 읽은
 *   주소는 건너뛴다 — 중간에 끊겨도 앞의 것을 버리지 않으려는 것.
 * @param {number} [opts.maxAgeHours=0] 기록이 이보다 오래됐으면 다시 읽는다(0이면 안 따짐)
 * @param {boolean} [opts.refresh=false] 기록을 무시하고 전부 다시 읽는다
 * @returns {Promise<Array<{url,platform,ok,error?,datetime?,likes?,retweets?,comments?,text?,account?}>>}
 */
async function collectPostsByLink({ urls, headless = true, xSessionFile = X_SESSION, igSessionFile = IG_SESSION, debugDir = null, cacheFile = null, maxAgeHours = 0, refresh = false } = {}) {
  const targets = (urls || []).map(u => ({ raw: u, ...classifyUrl(u) }));
  const results = targets.map(t => ({
    url: t.ok ? t.url : t.raw,   // 못 알아본 주소는 사람이 넣은 원문 그대로 보여줘야 고칠 수 있음
    raw: t.raw,
    platform: t.platform || null,
    ok: false,
    error: t.error || null,
  }));

  // 이미 읽어둔 것은 건너뛴다. 글 하나당 10초쯤 걸리므로, 48개짜리에서 다시 읽지 않는 것만으로
  // 몇 분이 빠진다. 끊겨서 다시 돌리는 경우가 이 기능의 본래 목적이다.
  const cache = cacheFile && !refresh ? loadLinkCache(cacheFile) : { entries: {} };
  let reused = 0;
  targets.forEach((t, i) => {
    if (!t.ok) return;
    const hit = cache.entries[t.url];
    if (!isFresh(hit, maxAgeHours)) return;
    Object.assign(results[i], hit.result, { url: t.url, raw: t.raw, fromCache: true });
    t.done = true;
    reused += 1;
  });
  if (reused > 0) {
    console.log(`📁 이미 읽어둔 ${reused}건은 건너뜁니다 — 남은 ${targets.filter(t => t.ok && !t.done).length}건만 읽습니다.`);
  }

  const needTwitter = targets.some(t => t.ok && !t.done && t.platform === 'twitter');
  const needInstagram = targets.some(t => t.ok && !t.done && t.platform === 'instagram');
  if (!needTwitter && !needInstagram) return results;

  const browser = await chromium.launch({ headless, args: STEALTH_LAUNCH_ARGS });
  try {
    let twitterPage = null;
    let instagramPage = null;

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (!t.ok || t.done) continue;
      try {
        let parsed;
        if (t.platform === 'twitter') {
          if (!twitterPage) {
            // 화면을 크게 잡음 — X는 화면 밖 요소를 아예 안 그리는 경우가 있어서(가상 렌더링)
            // 창이 작으면 게시물 아래 통계 줄(인용 수가 있는 곳)이 렌더링되지 않을 수 있음.
            // stealth도 같이 적용 — 인스타에만 쓰고 있었는데, X도 자동화 브라우저로 보이면
            // 마크업을 줄여서 주는 경우가 있어 원인 후보를 하나 없앰.
            const ctx = await browser.newContext({
              storageState: xSessionFile,
              ...STEALTH_CONTEXT_OPTIONS,
              viewport: { width: 1400, height: 1800 },
            });
            await applyStealth(ctx);
            twitterPage = await ctx.newPage();
          }
          parsed = await readTwitterPost(twitterPage, t);
        } else {
          if (!instagramPage) {
            const ctx = await browser.newContext({ storageState: igSessionFile, ...STEALTH_CONTEXT_OPTIONS });
            await applyStealth(ctx);
            instagramPage = await ctx.newPage();
          }
          parsed = await readInstagramPost(instagramPage, t);
        }

        // 인스타는 실패해도 진단 재료(받아온 응답 주소·페이지)를 같이 돌려줌 — 예전엔 그냥
        // null이라 "삭제됐거나 비공개"라고 단정했는데, 실제 원인은 릴스 화면 구조였다.
        if (parsed && parsed.failed) {
          results[i].error = '페이지는 열렸는데 게시물 내용을 못 읽음 (로그인이 풀렸거나, 삭제·비공개일 수 있음)';
          console.warn(`[link] ❌ ${t.url} — 내용을 못 읽음 / 받아온 응답: ${JSON.stringify(parsed.apiUrls || [])}`);
          dumpPage(debugDir, `_debug-ig-${t.postId}.html`, parsed.pageHtml);
          continue;
        }
        if (!parsed) {
          results[i].error = '페이지는 열렸는데 게시물 내용을 못 읽음 (삭제됐거나 비공개일 수 있음)';
          continue;
        }
        const pageHtml = parsed.pageHtml; // 결과에 담아 리포트로 흘려보내지 않게 여기서 빼둠
        delete parsed.pageHtml;
        Object.assign(results[i], parsed, { ok: true, error: null });
        if (parsed.exactMatch === false) {
          results[i].warning = '주소의 글을 정확히 못 집어서 페이지 첫 번째 글을 읽었음 — 숫자가 맞는지 확인 필요';
        }
        console.log(`[link] ✅ ${t.platform} ${t.url} — 좋아요 ${parsed.likes ?? '-'} · 리트윗 ${parsed.retweets ?? '-'} · 인용 ${parsed.quotes ?? '-'} · 댓글 ${parsed.comments ?? '-'} · 조회 ${parsed.views ?? '-'}${parsed.countsFrom ? ` (출처: ${parsed.countsFrom === 'api' ? `${t.platform === 'instagram' ? '인스타' : 'X'} 원본 응답` : parsed.countsFrom === 'api-direct' ? '인스타에 직접 물어봄' : '화면'})` : ''}`);

        // 인용을 못 읽었으면 **추측을 반복하지 않기 위해** 그 페이지를 파일로 남긴다.
        // 그 파일만 있으면 실제 구조를 보고 한 번에 고칠 수 있음(지금까지 실제 X 화면을
        // 볼 수 없어서 셀렉터를 추측으로 짰고 그래서 두 번 틀렸음).
        // 인스타 지표를 원본 응답에서 못 받고 화면 읽기로 때웠으면 페이지를 남긴다.
        // 화면 읽기는 레이아웃이 조금만 달라도 **틀린 숫자를 성공처럼** 내놓기 때문에
        // (릴스에서 좋아요·댓글이 같은 값으로 나온 적 있음) 값의 유무가 아니라 출처로 판단한다.
        // 같은 '화면에서 읽음'이라도 위험도가 다르다. 전부 같은 문구로 알리면 멀쩡한 건까지
        // 의심하게 되고(실제로 "그래서 된 거냐"는 되물음이 왔다), 정작 위험한 건이 묻힌다.
        // 세 경우를 갈라서 알리고, 수상할 때만 페이지를 남긴다.
        if (t.platform === 'instagram' && parsed.countsFrom !== 'api' && parsed.countsFrom !== 'api-direct') {
          const txt = v => String(v ?? '');
          const shortened = [parsed.likes, parsed.comments].some(v => /[만천억KkMmBb]/.test(txt(v)));
          // 좋아요와 댓글이 똑같이 읽히는 건 엉뚱한 칸을 집었을 때 나오는 전형적인 증상이다
          // (릴스에서 실제로 겪었음). 우연히 같을 수도 있지만 확인시키는 편이 안전하다.
          const sameValue = parsed.likes != null && txt(parsed.likes) === txt(parsed.comments);
          if (sameValue) {
            console.log(`[link] ⚠️ 좋아요와 댓글이 ${txt(parsed.likes)}로 똑같이 읽혔습니다 — 화면에서 엉뚱한 칸을 집었을 때 나오는 증상입니다. 이 글은 직접 확인해주세요.`);
          } else if (shortened) {
            console.log(`[link] ⚠️ 화면에 줄여 적힌 숫자(1.2만 등)를 되돌린 값이라 실제와 차이가 납니다 — 추이 비교에는 쓰지 마세요.`);
          } else {
            console.log(`[link] ⓘ 원본 응답 대신 화면에서 읽었습니다. 줄임 없이 그대로 적힌 숫자라 값은 맞을 가능성이 높습니다(인스타는 1만 미만을 줄이지 않습니다).`);
          }
          if (sameValue || shortened) {
            console.log(`[link] ⓘ 받아온 응답 주소: ${JSON.stringify(parsed.apiUrls || [])}`);
            dumpPage(debugDir, `_debug-ig-${t.postId}.html`, pageHtml);
          }
        }

        if (t.platform === 'twitter' && parsed.quotes === null) {
          console.log(`[link] ⓘ 인용 수를 못 읽었음 — 통계 링크: ${JSON.stringify(parsed.statHrefs || [])} / 통계 문구: ${JSON.stringify(parsed.statTexts || [])}`);
          console.log(`[link] ⓘ 받아온 X 응답 주소: ${JSON.stringify(parsed.graphqlUrls || [])}`);
          if (debugDir && pageHtml) {
            try {
              fs.mkdirSync(debugDir, { recursive: true });
              const dumpPath = path.join(debugDir, `_debug-x-${t.postId}.html`);
              fs.writeFileSync(dumpPath, pageHtml);
              console.log(`[link] ⓘ 원인을 정확히 짚을 수 있게 이 페이지를 파일로 남겼습니다: ${dumpPath}`);
              console.log('[link] ⓘ 인용 수가 계속 안 나오면 이 파일을 개발자에게 보내주세요.');
            } catch (e) {
              console.warn(`[link] 페이지 저장 실패: ${e.message}`);
            }
          }
        }
      } catch (e) {
        results[i].error = `읽기 실패: ${e.message}`;
        console.warn(`[link] ❌ ${t.url} — ${e.message}`);
      }
      // 한 건 끝날 때마다 바로 적어둔다. 다음 건에서 끊겨도 여기까지는 남는다.
      saveLinkResult(cacheFile, t.url, results[i]);
    }
  } finally {
    await browser.close();
  }

  return results;
}

module.exports = {
  gotoStable,
  instagramShortcodeToMediaId,
  collectPostsByLink, classifyUrl,
  readTwitterInPage, findTweetCountsInJson, readTwitterPost,
  readInstagramInPage, findInstagramCountsInJson, readInstagramPost,
};
