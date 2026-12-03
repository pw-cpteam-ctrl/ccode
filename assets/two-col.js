// 줄 목록을 2열로 나누기 / 다시 1열로 합치기 — 특정 도구에 묶이지 않은 범용 함수들.
// 화면이나 저장소를 건드리지 않고 "글자 → 글자"만 다루므로 어느 프로젝트에나 그대로 쓸 수 있다.
//
// 쓰는 방법:
//   <script src="/assets/two-col.js"></script>
//
//   const r = splitTwoCol(text);            // 줄이 min개 이상이면 { left, right, split:true }
//   if (r.split) { 좌열칸.value = r.left; 우열칸.value = r.right; }
//
//   const one = mergeTwoCol(좌열칸.value, 우열칸.value);   // 2열 → 1열 (우열 내용이 사라지지 않게)
//
// 설계 원칙 두 가지 — 둘 다 실제로 사고가 났던 지점이다.
//   ① 합칠 때 우열을 버리지 않는다. 2열 체크를 끄면 그냥 아래로 이어 붙인다.
//   ② 나눌지 말지는 이 함수가 정하지 않는다(split 값으로 알려만 준다). "사용자가 직접 끈
//      경우엔 다시 나누지 않기" 같은 건 쓰는 쪽 사정이라 여기서 기억하면 안 된다.

// 글자 덩어리를 줄 목록으로 — 빈 줄과 앞뒤 공백은 버린다
function twoColLines(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
}

// 2열로 나눈다.
//   min     : 이 줄 수 이상일 때만 나눈다 (기본 2)
//   balance : true면 줄 수가 아니라 글자 수가 비슷하게 나눈다 (기본 false = 줄 수 반반)
// 돌려주는 값: { left, right, lines, split }  — split이 false면 left에 원래 내용이 그대로 있다
function splitTwoCol(text, { min = 2, balance = false } = {}) {
  const lines = twoColLines(text);
  if (lines.length < min || lines.length < 2) {
    return { left: lines.join('\n'), right: '', lines: lines.length, split: false };
  }
  let cut = Math.ceil(lines.length / 2);        // 홀수면 왼쪽이 한 줄 더 많게 (위쪽이 길어 보이는 쪽이 자연스럽다)
  if (balance) {
    const len = lines.map(l => l.length);
    const total = len.reduce((a, b) => a + b, 0);
    let run = 0, best = Infinity;
    for (let i = 1; i < lines.length; i++) {    // 좌우 글자 수 차이가 가장 작은 자리를 찾는다
      run += len[i - 1];
      const diff = Math.abs(run - (total - run));
      if (diff < best) { best = diff; cut = i; }
    }
  }
  return {
    left: lines.slice(0, cut).join('\n'),
    right: lines.slice(cut).join('\n'),
    lines: lines.length,
    split: true,
  };
}

// 1열로 되돌린다 — 좌열 뒤에 우열을 이어 붙인다. 우열을 버리면 사용자가 쓴 내용이 사라진다
function mergeTwoCol(left, right) {
  return twoColLines(left).concat(twoColLines(right)).join('\n');
}

// 이미 2열인지 묻는 간단한 도우미 (우열에 내용이 있으면 2열로 본다)
function isTwoCol(left, right) {
  return twoColLines(right).length > 0;
}
