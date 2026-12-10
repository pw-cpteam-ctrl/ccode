/**
 * 📅 1년치 월별 링크를 채워 넣을 빈 틀을 만들어준다.
 *
 * 왜 만들었나 — 1~12월 × 2종(예고·마토메) × 2플랫폼(X·인스타) = 48개 링크를 손으로 JSON에
 * 적으면 쉼표 하나 빠져서 통째로 안 열린다(실제로 그 일이 있었다). 틀을 만들어 주고 빈칸만
 * 채우게 하면 그 사고가 안 난다.
 *
 * 쌍(pair) 하나가 한 줄이다 — 왼쪽에 X, 오른쪽에 인스타를 넣는다. 그래서 24줄만 채우면 된다.
 * 한쪽만 있는 달은 그 칸을 빈 채로 두면 된다(빈 칸은 그냥 건너뛴다).
 *
 * 사용법:
 *   node make-year-input.js 2026                 — 2026년 1~12월 틀
 *   node make-year-input.js 2026 out=올해.json    — 파일 이름 지정
 *   node make-year-input.js 2026 kinds=예고,마토메,이벤트  — 종류를 바꿔서
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_KINDS = ['신규 예고', '마토메'];

function buildYearInput(year, kinds = DEFAULT_KINDS) {
  const pairs = [];
  for (let m = 1; m <= 12; m += 1) {
    for (const kind of kinds) {
      pairs.push({
        label: `${String(m).padStart(2, '0')}월 ${kind}`,
        pw: '',   // X 게시물 주소
        bh: '',   // 인스타 게시물 주소
      });
    }
  }
  return { title: `${year}년 신규 예고 · 마토메 반응 추이`, pairs };
}

function main() {
  const args = process.argv.slice(2);
  const year = (args.find(a => /^\d{4}$/.test(a)) || new Date().getFullYear());
  const outArg = args.find(a => /^out=/.test(a));
  const kindsArg = args.find(a => /^kinds=/.test(a));
  const kinds = kindsArg
    ? kindsArg.slice(6).split(',').map(s => s.trim()).filter(Boolean)
    : DEFAULT_KINDS;

  const outPath = path.resolve(outArg ? outArg.slice(4) : `year-${year}.json`);
  if (fs.existsSync(outPath)) {
    // 이미 채워 넣은 파일을 덮어쓰면 채운 링크가 통째로 날아간다. 그 사고만은 막는다.
    console.error(`❌ 이미 있는 파일입니다: ${outPath}`);
    console.error('   채워둔 링크를 지우지 않으려고 덮어쓰지 않습니다 — 다른 이름을 쓰거나 그 파일을 옮겨주세요.');
    console.error(`   예: node make-year-input.js ${year} out=year-${year}-2.json`);
    process.exit(1);
  }

  const input = buildYearInput(year, kinds);
  fs.writeFileSync(outPath, JSON.stringify(input, null, 2));

  console.log(`✅ 빈 틀을 만들었습니다: ${outPath}`);
  console.log(`   ${input.pairs.length}줄 (${kinds.join(' · ')} × 12개월)`);
  console.log('');
  console.log('다음 순서로 하시면 됩니다:');
  console.log(`   1) ${path.basename(outPath)} 를 메모장으로 열어서 "pw"에 X 주소, "bh"에 인스타 주소를 넣으세요.`);
  console.log('      · 따옴표 안에만 붙여넣고, 없는 달은 빈 칸("")으로 두세요.');
  console.log('      · 한글 입력 상태에서 따옴표를 치면 모양이 달라져 파일이 안 열립니다 — 붙여넣기만 하세요.');
  console.log(`   2) node run-matchup.js input=${path.basename(outPath)}`);
  console.log('      · 한 번 읽은 글은 기록해둡니다. 중간에 끊기면 같은 명령을 다시 치세요 —');
  console.log('        이미 읽은 건 건너뛰고 남은 것만 읽습니다. 나눠서 돌려도 됩니다.');
}

if (require.main === module) main();

module.exports = { buildYearInput };
