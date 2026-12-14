/**
 * 📈 1년 반응 추이 리포트 — 달마다 올린 글(예고·마토메)의 반응이 어떻게 달라졌는지.
 *
 * 왜 맞대결 리포트로는 안 되나 — 맞대결은 '당사 글 하나 vs 경쟁사 글 하나'를 나란히 놓는
 * 화면이다. 여기서는 양쪽이 당사·경쟁사가 아니라 **같은 계정의 X와 인스타**이고, 보고 싶은
 * 것도 한 쌍의 승패가 아니라 1년치 흐름이다. 24쌍이 그냥 나열되니 추이가 안 보였다.
 *
 * 입력은 이미 읽어둔 결과를 그대로 쓴다(다시 수집하지 않는다).
 */
const fs = require('fs');
const path = require('path');

const KINDS = ['신규 예고', '마토메'];
// 예전에 저장해둔 입력에는 '마또메'로 적혀 있다. 이름만 바꾸고 끝내면 그 파일들이
// 통째로 '알 수 없는 줄'로 빠져 1년치가 사라진다 — 옛 이름도 계속 받아준다.
const KIND_ALIAS = { '마또메': '마토메' };
function kindIndex(name) {
  const n = String(name || '').trim();
  return KINDS.indexOf(KIND_ALIAS[n] || n);
}
const SERIES = [
  { key: 'pw-0', label: '예고 · X', color: '#1d4ed8', kind: 0, side: 'pw' },
  { key: 'bh-0', label: '예고 · 인스타', color: '#be185d', kind: 0, side: 'bh' },
  { key: 'pw-1', label: '마토메 · X', color: '#60a5fa', kind: 1, side: 'pw', dash: true },
  { key: 'bh-1', label: '마토메 · 인스타', color: '#f9a8d4', kind: 1, side: 'bh', dash: true },
];
// 'total'(총 반응)은 수집 항목이 아니라 아래 세 지표를 더해 만든 값이다. 지표별로 그래프가
// 셋이면 "그래서 전체적으로 늘었나 줄었나"를 한눈에 못 본다는 피드백이 있어, 합계 그래프를
// 맨 앞에 둔다. 플랫폼마다 있는 지표가 다르므로(X엔 리트윗, 인스타엔 댓글) 그 점을 제목에 적는다.
const TOTAL_METRIC = { key: 'total', label: '총 반응', icon: '📊', note: '좋아요 + 댓글 + 리트윗을 더한 값 — X는 좋아요·리트윗, 인스타는 좋아요·댓글이 들어갑니다' };
const METRICS = [
  { key: 'likes', label: '좋아요', icon: '❤️' },
  { key: 'comments', label: '댓글', icon: '💬' },
  { key: 'retweets', label: '리트윗', icon: '🔁', xOnly: true },
];

function esc(t) {
  return String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
/** '1,227' 같은 글자도 숫자로. 못 읽은 값은 0이 아니라 null — 0으로 치면 '안 올린 달'과 섞인다. */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}
const comma = n => (n === null || n === undefined ? '-' : Number(n).toLocaleString('ko-KR'));

/**
 * 쌍 목록을 '월 × 종류' 격자로 바꾼다. 라벨이 '03월 마토메-2'처럼 생겼다는 것을 이용한다.
 * 나눠 올린 달(-1·-2)은 같은 칸에 합산한다 — 한 종류를 두 번에 나눠 올린 것이므로
 * 그 달의 반응은 둘을 더한 것이 맞다.
 */
function buildGrid(pairs) {
  const grid = {};   // grid[month][kind] = { pw: {likes..}, bh: {...}, posts: [] }
  const unknown = [];
  (pairs || []).forEach(p => {
    const m = /^(\d{1,2})월\s*(.+?)(?:-\d+)?$/.exec(String(p.label || '').trim());
    if (!m) { unknown.push(p); return; }
    const month = Number(m[1]);
    const kind = kindIndex(m[2]);
    if (!(month >= 1 && month <= 12) || kind < 0) { unknown.push(p); return; }
    grid[month] = grid[month] || {};
    const cell = grid[month][kind] = grid[month][kind] || { pw: {}, bh: {}, posts: [] };
    ['pw', 'bh'].forEach(side => {
      const r = p[side];
      if (!r || !r.ok) return;
      METRICS.forEach(mt => {
        const v = num(r[mt.key]);
        if (v === null) return;
        cell[side][mt.key] = (cell[side][mt.key] || 0) + v;
        // 하나라도 읽힌 지표가 있으면 합계를 만든다. 셋 다 못 읽은 달은 total도 없는
        // 상태로 남아야 그래프가 그 달을 0으로 떨어뜨리지 않는다.
        cell[side].total = (cell[side].total || 0) + v;
      });
      cell.posts.push({ side, url: r.url, label: p.label });
    });
  });
  return { grid, unknown };
}

function valueAt(grid, month, kind, side, metric) {
  const cell = ((grid[month] || {})[kind] || {})[side];
  return cell && cell[metric] !== undefined ? cell[metric] : null;
}

/** 월별 꺾은선 하나. 달마다 값이 없는 구간은 선을 잇지 않는다(없는 달을 0으로 떨어뜨리지 않음). */
function linePath(values, min, max, w, h) {
  const span = (max - min) || 1;
  const x = i => (i / 11) * w;
  const y = v => h - ((v - min) / span) * h;
  let d = '', pen = false;
  values.forEach((v, i) => {
    if (v === null) { pen = false; return; }
    d += (pen ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1) + ' ';
    pen = true;
  });
  return d.trim();
}

function chart(grid, metric) {
  const series = SERIES.filter(s => !(metric.xOnly && s.side === 'bh'));
  let data = series.map(s => ({
    ...s,
    values: Array.from({ length: 12 }, (_, i) => valueAt(grid, i + 1, s.kind, s.side, metric.key)),
  }));
  // 1년 내내 0~2건에 머무는 선은 바닥에 붙은 평평한 줄로만 보여서 자리만 차지한다
  // (X 댓글이 그랬다). 빼고, 뺐다는 사실은 제목 옆에 적어 조용히 사라지지 않게 한다.
  const FLAT = 2;
  const flat = data.filter(s => {
    const vs = s.values.filter(v => v !== null);
    return vs.length > 0 && Math.max(...vs) <= FLAT;
  });
  const shown = data.filter(s => !flat.includes(s));
  const flatNote = flat.length && shown.length
    ? ` <span class="sub2">(${flat.map(s => esc(s.label)).join(', ')}는 연중 ${FLAT}건 이하로 제외)</span>` : '';
  if (shown.length) data = shown;

  const all = data.flatMap(s => s.values).filter(v => v !== null);
  if (all.length === 0) return '';
  const max = Math.max(...all), min = 0;
  const W = 720, H = 180;

  const grids = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const y = H - f * H;
    return `<line x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}" stroke="#eef0f4" stroke-width="1"/>`
      + `<text x="-6" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="#9099a6">${comma(Math.round(min + f * (max - min)))}</text>`;
  }).join('');
  const months = Array.from({ length: 12 }, (_, i) =>
    `<text x="${((i / 11) * W).toFixed(1)}" y="${H + 14}" text-anchor="middle" font-size="9" fill="#9099a6">${i + 1}</text>`).join('');
  const lines = data.map(s => {
    const d = linePath(s.values, min, max, W, H);
    if (!d) return '';
    const dots = s.values.map((v, i) => v === null ? ''
      : `<circle cx="${((i / 11) * W).toFixed(1)}" cy="${(H - ((v - min) / ((max - min) || 1)) * H).toFixed(1)}" r="2.6" fill="${s.color}"><title>${i + 1}월 ${s.label} ${comma(v)}</title></circle>`).join('');
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${s.dash ? ' stroke-dasharray="4 3"' : ''}/>${dots}`;
  }).join('');
  const legend = data.filter(s => s.values.some(v => v !== null)).map(s =>
    `<span class="lg"><i style="background:${s.color}${s.dash ? ';opacity:.75' : ''}"></i>${esc(s.label)}</span>`).join('');

  return `<section class="card">
    <h3>${metric.icon} 월별 ${esc(metric.label)}${metric.xOnly ? ' <span class="sub2">(X만 해당)</span>' : ''}${metric.note ? ` <span class="sub2">(${esc(metric.note)})</span>` : ''}${flatNote}</h3>
    <div class="legend">${legend}</div>
    <div class="chart-wrap"><svg viewBox="-42 -8 ${W + 60} ${H + 34}" preserveAspectRatio="none" class="chart">
      ${grids}${months}${lines}
    </svg></div>
  </section>`;
}

/**
 * 달마다 실제 글을 펼쳐 보는 자리 — 숫자만 보고는 "왜 그 달이 튀었나"를 알 수 없다.
 *
 * 처음부터 펼쳐두지 않는 이유: 48개를 한꺼번에 띄우면 X·인스타 쪽에 48번 요청이 나가
 * 문서가 열리는 데만 한참 걸린다. 접어두고, 펼칠 때 그 달만 그린다.
 */
function embeds(grid) {
  const isIG = p => /instagram\.com/i.test(String(p.url || '')) || p.side === 'bh';
  // 같은 글이 두 칸에 들어가면 그 달 숫자가 이중으로 더해진다(실제로 9·10월에 있었다).
  // 주소 뒤의 물음표 이후는 추적용 꼬리표라 떼고 비교한다.
  const bare = u => String(u || '').split('?')[0];
  const seen = {};
  for (let m = 1; m <= 12; m++) KINDS.forEach((_, k) => {
    const c = (grid[m] || {})[k];
    if (c) c.posts.forEach(p => { if (p.url) seen[bare(p.url)] = (seen[bare(p.url)] || 0) + 1; });
  });
  const months = [];
  let hasX = false, hasIG = false, dupTotal = 0;
  for (let m = 1; m <= 12; m++) {
    const cols = [];
    KINDS.forEach((kindName, kind) => {
      const cell = (grid[m] || {})[kind];
      if (!cell) return;
      cell.posts.forEach(p => {
        if (!p.url) return;
        const ig = isIG(p);
        ig ? (hasIG = true) : (hasX = true);
        const quote = ig
          ? `<blockquote class="instagram-media" data-instgrm-permalink="${esc(p.url)}" data-instgrm-version="14"><a href="${esc(p.url)}">${esc(p.url)}</a></blockquote>`
          : `<blockquote class="twitter-tweet" data-dnt="true"><a href="${esc(p.url)}">${esc(p.url)}</a></blockquote>`;
        const dup = seen[bare(p.url)] > 1;
        if (dup) dupTotal++;
        cols.push(`<div class="ecol"><div class="ehd"><b class="${ig ? 'ig' : 'x'}">${ig ? 'Instagram' : 'X'}</b> ${esc(kindName)}`
          + (dup ? ' <span class="edup">⚠ 다른 칸과 같은 글</span>' : '') + `</div>`
          + `<div class="ebox">${quote}</div>`
          + `<a class="elink" href="${esc(p.url)}" target="_blank" rel="noopener">원문 열기 ↗</a></div>`);
      });
    });
    if (cols.length === 0) continue;
    const dupN = (cols.join('').match(/edup/g) || []).length;
    months.push(`<details class="emon"><summary>${m}월 <span class="sub2">게시물 ${cols.length}건</span>`
      + (dupN ? ` <span class="edup">⚠ 중복 ${dupN}건</span>` : '') + `</summary>`
      + `<div class="embeds">${cols.join('')}</div></details>`);
  }
  if (months.length === 0) return { html: '', hasX: false, hasIG: false };
  const html = `<section class="card">
    <h3>🔗 게시물 보기 <span class="sub2">(달을 누르면 그 달 글이 펼쳐집니다)</span></h3>
    ${dupTotal ? `<p class="edupnote">⚠ 같은 글이 두 칸에 들어간 곳이 ${dupTotal}건 있습니다 — 그 달 숫자가 이중으로 더해졌으니 주소를 확인해 주세요.</p>` : ''}
    <div class="ebar"><button type="button" onclick="eAll(true)">모두 펼치기</button>
      <button type="button" onclick="eAll(false)">모두 접기</button></div>
    ${months.join('')}
  </section>`;
  return { html, hasX, hasIG };
}

/** 전체 수치 표 — 그래프로 본 뒤 정확한 숫자를 확인하는 자리. */
function table(grid) {
  const head = `<tr><th rowspan="2">월</th>`
    + KINDS.map(k => `<th colspan="3">${esc(k)}</th>`).join('')
    + `</tr><tr>` + KINDS.map(() => `<th>X 좋아요</th><th>X 리트윗</th><th>인스타 좋아요</th>`).join('') + `</tr>`;
  const rows = Array.from({ length: 12 }, (_, i) => {
    const m = i + 1;
    const cells = [0, 1].map(kind => [
      valueAt(grid, m, kind, 'pw', 'likes'),
      valueAt(grid, m, kind, 'pw', 'retweets'),
      valueAt(grid, m, kind, 'bh', 'likes'),
    ].map(v => `<td>${comma(v)}</td>`).join('')).join('');
    const empty = !grid[m];
    return `<tr${empty ? ' class="empty-row"' : ''}><td class="mo">${m}월</td>${cells}</tr>`;
  }).join('');
  return `<section class="card"><h3>📋 전체 수치</h3>
    <div class="table-wrap"><table>${head}${rows}</table></div>
    <div class="foot">※ 한 종류를 두 번에 나눠 올린 달(-1·-2)은 두 글을 더한 값입니다.
    ※ "-"는 그 달에 글이 없거나 숫자를 못 읽은 것입니다 — 0이 아닙니다.</div>
  </section>`;
}

/** 한 해 전체를 한 줄로 요약. 표를 읽기 전에 결론이 보이게. */
function summary(grid) {
  const sum = (kind, side, metric) => {
    let t = null;
    for (let m = 1; m <= 12; m++) {
      const v = valueAt(grid, m, kind, side, metric);
      if (v !== null) t = (t || 0) + v;
    }
    return t;
  };
  const count = kind => Array.from({ length: 12 }, (_, i) => grid[i + 1] && grid[i + 1][kind]).filter(Boolean).length;
  const avg = (kind, side, metric) => {
    const t = sum(kind, side, metric), c = count(kind);
    return t === null || c === 0 ? null : Math.round(t / c);
  };
  const cards = [
    { k: '예고 평균 좋아요 (X)', v: avg(0, 'pw', 'likes'), s: count(0) + '개월' },
    { k: '마토메 평균 좋아요 (X)', v: avg(1, 'pw', 'likes'), s: count(1) + '개월' },
    { k: '예고 평균 좋아요 (인스타)', v: avg(0, 'bh', 'likes'), s: count(0) + '개월' },
    { k: '마토메 평균 좋아요 (인스타)', v: avg(1, 'bh', 'likes'), s: count(1) + '개월' },
  ];
  return `<div class="cards">` + cards.map(c =>
    `<div class="kpi"><div class="k">${esc(c.k)}</div><div class="v">${comma(c.v)}</div><div class="s">${esc(c.s)} 평균</div></div>`).join('') + `</div>`;
}

function buildYearReportHtml({ title, collectedAt, pairs, brandLabel }) {
  const { grid, unknown } = buildGrid(pairs);
  const failed = (pairs || []).flatMap(p => ['pw', 'bh']
    .filter(side => p[side] && !p[side].ok)
    .map(side => ({ label: p.label, side, url: p[side].url, error: p[side].error })));

  const failBlock = failed.length === 0 ? '' : `<section class="card"><h3>⚠️ 못 읽은 글 ${failed.length}건</h3>
    <div class="foot">이 글들은 위 숫자에 빠져 있습니다. 같은 버튼을 다시 누르면 이것만 다시 읽습니다.</div>
    <ul class="fails">${failed.map(f => `<li><b>${esc(f.label)}</b> · ${f.side === 'pw' ? 'X' : '인스타'} — ${esc(f.error || '알 수 없음')}<br><span class="u">${esc(f.url)}</span></li>`).join('')}</ul></section>`;
  const emb = embeds(grid);
  const unknownBlock = unknown.length === 0 ? '' : `<section class="card"><h3>ⓘ 월을 못 알아본 줄 ${unknown.length}건</h3>
    <div class="foot">이름이 "03월 마토메" 모양이 아니면 추이에 넣을 수 없습니다.</div></section>`;

  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title || '1년 반응 추이')}</title><style>
*{box-sizing:border-box}body{margin:0;font-family:'Malgun Gothic',system-ui,sans-serif;background:#f4f6f9;color:#111827}
.wrap{max-width:900px;margin:0 auto;padding:26px 18px 40px}
h1{font-size:22px;margin:0 0 4px}
.sub{color:#4b5563;font-size:13px;margin-bottom:20px}
.card{background:#fff;border:1px solid #e6e9ef;border-radius:12px;padding:16px 18px;margin-bottom:16px;box-shadow:0 1px 3px rgba(16,24,40,.07)}
.card h3{font-size:14px;margin:0 0 10px;color:#be185d}
.sub2{color:#8b91a1;font-weight:400;font-size:11px}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:#4b5563;margin-bottom:8px}
.lg{display:flex;align-items:center;gap:5px}.lg i{width:12px;height:3px;border-radius:2px;display:inline-block}
.chart-wrap{overflow-x:auto}.chart{width:100%;height:210px;min-width:560px}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.kpi{background:#fff;border:1px solid #e6e9ef;border-radius:12px;padding:13px 16px;flex:1 1 180px;box-shadow:0 1px 3px rgba(16,24,40,.07)}
.kpi .k{font-size:11px;color:#4b5563}.kpi .v{font-size:21px;font-weight:700;color:#be185d;margin-top:2px}
.kpi .s{font-size:10px;color:#8b91a1;margin-top:2px}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;white-space:nowrap;font-size:12px}
th{background:#be185d;color:#fff;font-size:11px;padding:7px 8px}
td{padding:7px 8px;border-bottom:1px solid #eef1f5;text-align:right;font-variant-numeric:tabular-nums}
td.mo{text-align:left;font-weight:700}
tr.empty-row td{color:#c9ced8}
tr:hover{background:#fdf2f8}
.foot{margin-top:10px;font-size:11px;color:#6b7280;line-height:1.7}
.fails{margin:8px 0 0;padding-left:18px;font-size:11px;color:#6b7280;line-height:1.8}
.fails .u{color:#9099a6;font-size:10px;word-break:break-all}
/* 게시물 펼쳐보기 — 열 하나가 문서 폭의 30%(둘이면 60%), 나머지는 여백으로 둔다.
   임베드는 원래 폭이 제멋대로여서, 바깥 상자로 폭을 잡고 안쪽을 100%로 눌러 맞춘다. */
.ebar{display:flex;gap:8px;margin:0 0 12px}
.ebar button{font:inherit;font-size:11.5px;padding:6px 13px;border:1px solid #e6e9ef;background:#fff;color:#4b5563;border-radius:7px;cursor:pointer}
.ebar button:hover{background:#fdf2f8;border-color:#f3c6da;color:#be185d}
details.emon{border-top:1px solid #eef1f5}
details.emon>summary{cursor:pointer;padding:11px 2px;font-size:13px;font-weight:700;color:#111827;list-style:none;display:flex;align-items:center;gap:8px}
details.emon>summary::-webkit-details-marker{display:none}
details.emon>summary::before{content:'▸';color:#be185d;font-size:11px}
details.emon[open]>summary::before{content:'▾'}
details.emon>summary:hover{color:#be185d}
.embeds{display:grid;grid-template-columns:30% 30%;gap:18px;padding:6px 0 18px;align-items:start}
.ecol{min-width:0}
.ehd{font-size:11px;color:#6b7280;margin-bottom:6px;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.edup{background:#fbe5e2;color:#b3261e;border-radius:5px;padding:2px 7px;font-size:10.5px;font-weight:700}
.edupnote{background:#fbe5e2;border-left:3px solid #b3261e;border-radius:0 8px 8px 0;padding:10px 14px;margin:0 0 12px;font-size:12px;color:#8c1d18;line-height:1.7}
.ehd b{color:#fff;border-radius:4px;padding:2px 6px;font-size:10px}
.ehd b.x{background:#1d4ed8}.ehd b.ig{background:#be185d}
/* 임베드가 뜨기 전에는 주소가 그대로 보이는데, 주소가 길어 칸 밖으로 비어져 나갔다. */
.ebox{max-width:100%;overflow:hidden}
.ebox blockquote a{word-break:break-all;font-size:11px}
.ebox blockquote{width:100%!important;max-width:100%!important;min-width:0!important;margin:0!important}
.ebox iframe{width:100%!important;max-width:100%!important;min-width:0!important;margin:0!important}
.elink{display:inline-block;margin-top:6px;font-size:11px;color:#be185d;text-decoration:none}
.elink:hover{text-decoration:underline}
/* 좁은 화면에서는 30% 두 칸이 글자도 안 들어갈 만큼 좁아지므로 한 칸씩 쌓는다. */
@media (max-width:760px){.embeds{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<h1>📈 ${esc(title || '1년 반응 추이')}</h1>
<div class="sub">${esc(brandLabel || '')}${brandLabel ? ' · ' : ''}수집 ${esc(String(collectedAt || '').slice(0, 16).replace('T', ' '))} ·
  <b>실선 = 신규 예고</b> · 점선 = 마토메 &nbsp;|&nbsp; <b style="color:#1d4ed8">파랑 = X</b> · <b style="color:#be185d">분홍 = Instagram</b><br>
  <span style="color:#6b7280">※ n월 신규 예고는 n−1월 말에, n월 마토메는 n월 초에 게시된 글입니다.</span></div>
${summary(grid)}
${[TOTAL_METRIC, ...METRICS].map(mt => chart(grid, mt)).join('')}
${table(grid)}
${failBlock}${unknownBlock}
${emb.html}
</div>
<script>
// 접힌 채로 두면 X·인스타 위젯이 자기 자리를 못 잡는다 — 펼치는 순간 그 달만 그린다.
function eDraw(el) {
  if (el.dataset.drawn) return;
  el.dataset.drawn = '1';
  try { if (window.twttr && twttr.widgets) twttr.widgets.load(el); } catch (e) {}
  try { if (window.instgrm && instgrm.Embeds) instgrm.Embeds.process(); } catch (e) {}
}
function eAll(open) {
  var list = document.querySelectorAll('details.emon');
  for (var i = 0; i < list.length; i++) { list[i].open = open; if (open) eDraw(list[i]); }
}
document.addEventListener('toggle', function (ev) {
  if (ev.target.classList && ev.target.classList.contains('emon') && ev.target.open) eDraw(ev.target);
}, true);
</script>
${emb.hasX ? '<script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script>' : ''}
${emb.hasIG ? '<script async src="https://www.instagram.com/embed.js"></script>' : ''}
</body></html>`;
}

function saveYearReport(opts, outputPath) {
  fs.writeFileSync(outputPath, buildYearReportHtml(opts));
  return outputPath;
}

/** 라벨이 '03월 마토메'처럼 생겼으면 1년 추이용으로 본다. */
function looksLikeYearInput(pairs) {
  const labels = (pairs || []).map(p => String(p.label || ''));
  if (labels.length === 0) return false;
  const hit = labels.filter(l => /^\d{1,2}월\s/.test(l)).length;
  return hit >= Math.max(2, Math.floor(labels.length * 0.6));
}

module.exports = { buildYearReportHtml, saveYearReport, looksLikeYearInput, buildGrid };
