// Line diff (LCS) for before/after Blueprint logic. Returns [{t: " "|"-"|"+", s: line}]
function lineDiff(a, b) {
  const A = a.split("\n"), B = b.split("\n");
  // trim common prefix/suffix so big Blueprints stay fast
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length, endB = B.length;
  while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) { endA--; endB--; }
  const a2 = A.slice(start, endA), b2 = B.slice(start, endB);
  const n = a2.length, m = b2.length;
  const out = [];
  for (let i = Math.max(0, start - 3); i < start; i++) out.push({ t: " ", s: A[i] });
  if (n * m > 4_000_000) { // too big for LCS: show as replace
    a2.forEach((s) => out.push({ t: "-", s }));
    b2.forEach((s) => out.push({ t: "+", s }));
  } else {
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) { out.push({ t: " ", s: a2[i] }); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) out.push({ t: "-", s: a2[i++] });
      else out.push({ t: "+", s: b2[j++] });
    }
    while (i < n) out.push({ t: "-", s: a2[i++] });
    while (j < m) out.push({ t: "+", s: b2[j++] });
  }
  for (let i = endA; i < Math.min(A.length, endA + 3); i++) out.push({ t: " ", s: A[i] });
  return out;
}
module.exports = { lineDiff };
