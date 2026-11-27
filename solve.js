// Fast exact drop-in for makefun-diff 1.0.0 (diff-speed-01-run-20261126). v2.2.
//
// Same answers as vendor/makefun-diff/index.js on every input, by the same rule:
// common prefix, then common suffix, then Myers greedy with the deletion-on-tie
// break and no edge pruning; first path to reach both ends wins. The difference
// is only how the search runs:
//   - lines are interned to integer ids (one Map lookup per line), so the snake
//     walks compare ints, never strings;
//   - the search keeps TWO rolling V rows (cache-hot) plus a checkpoint row every
//     K depths; the winning path is rebuilt segment by segment, recomputing each
//     segment's rows from its checkpoint with the reference's own forward choice
//     rule, so the chosen path is identical. (v1 kept every V row in one 67 MB
//     buffer; the snapshot writes missed the cache and cost most of the win.)
//   - snakes end on sentinels (a[n] = -1, b[m] = -2), so the inner walk has no
//     bounds checks.
//   - tokenize stores split parts directly (no per-line '\n' copy); the patch
//     builder adds the newline, and only the last line of a text can be bare.
// Everything else (prefix/suffix trim, change-run grouping, hunks, output) follows
// the reference line for line. Deterministic: no randomness, no clock, no I/O.

const BARE = 0x40000000; // mark on the last line's id when it has no trailing \n
const K = 64; // checkpoint every K depths

/** Tokenize + intern one text. Returns { lines, ids, n, bare }.
 *  lines: the split parts (no '\n'); the last line is bare iff bare is true.
 *  ids:   Int32Array(n+1) of interned content ids; the bare last line carries
 *         BARE; ids[n] is a spare slot for the snake sentinel. */
function tokenizeIds(text, map) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const n = bare ? parts.length : last;
  const ids = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const content = parts[i];
    let id = map.get(content);
    if (id === undefined) {
      id = map.size;
      map.set(content, id);
    }
    ids[i] = id;
  }
  if (bare && n > 0) ids[n - 1] |= BARE;
  return { lines: parts, ids, n, bare };
}

/** One Myers row from the previous: cur[k] for k in [-d, d] step 2, indexed at
 *  k + off. prev holds row d-1 the same way. a, b carry sentinels at a[n], b[m]
 *  (distinct, so the snake stops at either end with no bounds checks).
 *  No-path is stored as NO (0x7fffffff): it fails the boundary guards on its
 *  own, so the loop needs no separate -1 checks. Iterates by index, so the
 *  two candidates are the adjacent slots prev[idx-1] / prev[idx+1].
 *  Returns the winning index (k + off, always >= 2) when some k reaches
 *  both ends, else -1. The index, not k, because k = -1 is a legitimate
 *  winning diagonal and would collide with the -1 no-win sentinel (v2.2
 *  fix: the search looped forever on any input whose win is k = -1). */
const NO = 0x7fffffff;
function stepRow(d, prev, cur, a, n, b, m, off) {
  const hi = off + d;
  let idx = off - d;
  // k = -d: insertion only, from (d-1, -d+1).
  {
    const xp = prev[idx + 1];
    if (xp - (-d + 1) < m) {
      let xx = xp;
      let yy = xx + d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      cur[idx] = xx;
      if (xx >= n && yy >= m) return idx;
    } else {
      cur[idx] = NO;
    }
  }
  // Interior k: both candidates, indices always in range.
  for (idx = off - d + 2; idx < hi; idx += 2) {
    const k = idx - off;
    const xm = prev[idx - 1];
    const xp = prev[idx + 1];
    const delOK = xm < n;
    const insOK = xp - (k + 1) < m;
    if (!delOK && !insOK) {
      cur[idx] = NO;
      continue;
    }
    let xx;
    if (delOK && (!insOK || xm + 1 >= xp)) xx = xm + 1;
    else xx = xp;
    let yy = xx - k;
    while (a[xx] === b[yy]) { xx++; yy++; }
    cur[idx] = xx;
    if (xx >= n && yy >= m) return idx;
  }
  // k = d: deletion only, from (d-1, d-1).
  {
    const xm = prev[idx - 1];
    if (xm < n) {
      let xx = xm + 1;
      let yy = xx - d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      cur[idx] = xx;
      if (xx >= n && yy >= m) return idx;
    } else {
      cur[idx] = NO;
    }
  }
  return -1;
}

/** Myers on trimmed id arrays (with sentinels at a[n], b[m]).
 *  Returns the edit runs [{kind, count}] in order (0 = keep, 1 = delete,
 *  2 = insert). */
function myersRuns(a, n, b, m) {
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ kind: 2, count: m }];
  if (m === 0) return [{ kind: 1, count: n }];

  const off = n + m + 2; // |k| <= d <= n + m, so k + off stays in range
  const width = 2 * off + 1;
  let prev = new Int32Array(width);
  let cur = new Int32Array(width);

  // d = 0: the initial snake from (0,0).
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) { x++; y++; }
  prev[off] = x;
  if (x >= n && y >= m) return x > 0 ? [{ kind: 0, count: x }] : [];
  const checkpoints = [prev.slice(off, off + 1)]; // row 0, entry k = 0

  let D = -1;
  let Kwin = 0;
  for (let d = 1; ; d++) {
    const win = stepRow(d, prev, cur, a, n, b, m, off);
    if (d % K === 0) {
      // Checkpoint row d (entries k = -d..d step 2, stored at index k + d).
      const cp = new Int32Array(2 * d + 1);
      for (let k = -d; k <= d; k += 2) cp[k + d] = cur[k + off];
      checkpoints.push(cp);
    }
    const t = prev;
    prev = cur;
    cur = t;
    if (win !== -1) {
      D = d;
      Kwin = win - off; // stepRow returns the winning index (k + off)
      break;
    }
  }
  // prev now holds row D (swapped after the winning stepRow).

  // Backtrack segment by segment. Segment s covers rows [s*K, min((s+1)*K, D)].
  // Recompute a segment's rows from its checkpoint into a flat buffer (row d at
  // offset (d - s*K) * width, indexed by k + off), then walk it downward.
  const ops = []; // reversed ops {kind, count}
  let k = Kwin;
  let cx = prev[k + off]; // X at (D, Kwin); cx === n
  // Segment rows are only as wide as the search actually went (|k| <= D).
  const off2 = D;
  const width2 = 2 * D + 1;
  const segBuf = new Int32Array((K + 1) * width2);
  for (let s = Math.floor(D / K); s >= 0; s--) {
    const segStart = s * K;
    const segEnd = Math.min((s + 1) * K, D);
    // Seed the segment buffer with the checkpoint row segStart.
    const cp = checkpoints[s];
    const base0 = 0;
    for (let kk = -segStart; kk <= segStart; kk += 2) {
      segBuf[base0 + kk + off2] = cp[kk + segStart];
    }
    // Recompute rows segStart+1 .. segEnd into the segment buffer.
    for (let d = segStart + 1; d <= segEnd; d++) {
      const pBase = (d - 1 - segStart) * width2;
      const cBase = (d - segStart) * width2;
      // stepRow works on full-width rows; adapt by passing views offset so
      // that index k+off lands in the right row slice.
      stepRowInto(d, segBuf, pBase, cBase, a, n, b, m, off2);
    }
    // Walk this segment downward from (segEnd or D, k) to row segStart.
    const top = s === Math.floor(D / K) ? D : segEnd;
    for (let d = top; d > segStart; d--) {
      const pBase = (d - 1 - segStart) * width2;
      const xm = k - 1 >= -(d - 1) ? segBuf[pBase + (k - 1) + off2] : NO;
      const xp = k + 1 <= d - 1 ? segBuf[pBase + (k + 1) + off2] : NO;
      const canR = xm < n;
      const canA = xp - (k + 1) < m;
      const isDel = canR && (!canA || xm + 1 >= xp);
      const xPre = isDel ? xm + 1 : xp;
      const snake = cx - xPre;
      if (snake > 0) ops.push({ kind: 0, count: snake });
      if (isDel) {
        ops.push({ kind: 1, count: 1 });
        k = k - 1;
        cx = xm;
      } else {
        ops.push({ kind: 2, count: 1 });
        k = k + 1;
        cx = xp;
      }
    }
    // cx is now X at (segStart, k) — the next segment's entry point.
  }
  // The d = 0 initial snake.
  if (cx > 0) ops.push({ kind: 0, count: cx });

  // Reverse and merge consecutive runs of one kind.
  const runs = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === o.kind) last.count += o.count;
    else runs.push({ kind: o.kind, count: o.count });
  }
  return runs;
}

/** stepRow writing into a flat segment buffer: row d-1 at pBase, row d at cBase. */
function stepRowInto(d, buf, pBase, cBase, a, n, b, m, off) {
  const hi = off + d;
  let idx = off - d;
  {
    const xp = buf[pBase + idx + 1];
    if (xp - (-d + 1) < m) {
      let xx = xp;
      let yy = xx + d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cBase + idx] = xx;
    } else {
      buf[cBase + idx] = NO;
    }
  }
  for (idx = off - d + 2; idx < hi; idx += 2) {
    const k = idx - off;
    const xm = buf[pBase + idx - 1];
    const xp = buf[pBase + idx + 1];
    const delOK = xm < n;
    const insOK = xp - (k + 1) < m;
    if (!delOK && !insOK) {
      buf[cBase + idx] = NO;
      continue;
    }
    let xx;
    if (delOK && (!insOK || xm + 1 >= xp)) xx = xm + 1;
    else xx = xp;
    let yy = xx - k;
    while (a[xx] === b[yy]) { xx++; yy++; }
    buf[cBase + idx] = xx;
  }
  {
    const xm = buf[pBase + idx - 1];
    if (xm < n) {
      let xx = xm + 1;
      let yy = xx - d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cBase + idx] = xx;
    } else {
      buf[cBase + idx] = NO;
    }
  }
}

/** A line as the patch writes it: op + content + newline, and "%" on a line of
 *  its own when the line had no trailing newline. */
function written(op, content, bare) {
  return bare ? `${op}${content}\n%\n` : `${op}${content}\n`;
}

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** make.fun's own patch of input.old into input.new — identical to
 *  makefun-diff 1.0.0's diffPatch on every input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const A = tokenizeIds(input.old, map);
  const B = tokenizeIds(input.new, map);
  const a = A.lines;
  const b = B.lines;
  const ai = A.ids;
  const bi = B.ids;
  const n = A.n;
  const m = B.n;
  const aBareIdx = A.bare ? n - 1 : -1;
  const bBareIdx = B.bare ? m - 1 : -1;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  // The trimmed middles, copied into fresh arrays with a snake sentinel in
  // the spare slot (a[N] = -1, b[M] = -2; distinct, so a snake stops at
  // either end. A subarray view would hide the sentinel past its length —
  // out-of-bounds typed-array reads are `undefined`, and undefined ===
  // undefined would run the snake forever.)
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  const aMid = new Int32Array(N + 1);
  aMid.set(ai.subarray(prefix, n - suffix));
  aMid[N] = -1;
  const bMid = new Int32Array(M + 1);
  bMid.set(bi.subarray(prefix, m - suffix));
  bMid[M] = -2;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = myersRuns(aMid, N, bMid, M);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept
  // lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at], at === aBareIdx));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i], c.o + i === aBareIdx));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i], c.p + i === bBareIdx));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at], at === aBareIdx));
  }
  return out.join('');
}
