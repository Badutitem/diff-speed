// Fast exact drop-in for makefun-diff 1.0.0 (diff-speed-01-run-20261126). v2.4.1.
//
// Same answers as vendor/makefun-diff/index.js on every input, by the same rule:
// common prefix, then common suffix, then Myers greedy with the deletion-on-tie
// break and no edge pruning; first path to reach both ends wins. The difference
// is only how the search runs:
//   - lines are interned to integer ids (one Map lookup per line), so the snake
//     walks compare ints, never strings;
//   - the search writes EVERY V row into one triangular store (row d at
//     buf[d*d], entry k at buf[d*d + k + d]; the buffer is reused across
//     run() calls and grows by doubling), and the backtrack reads the stored
//     rows directly — no segment recompute. (v2.2 recomputed every row once
//     in the backtrack, which cost as much as the forward pass; v1 kept all
//     rows in one 67 MB full-width buffer whose writes missed the cache.)
//   - v2.4: the triangular store is Uint16Array (x <= 65534 covers the
//     spec's 20k-40k-line cases; halves V traffic vs Int32, ~1.08-1.10x).
//     Inputs above 65534 lines fall back to the verbatim v2.3 Int32 path
//     (v2.4.1: wired up — v2.4 shipped it unreachable with a self-calling
//     guard, and the shared NO=0xFFFF sentinel was invalid above 65534;
//     the Int32 path now uses NO32=0x7fffffff, v2.3's sentinel).
//   - snakes end on sentinels (a[n] = -1, b[m] = -2), so the inner walk has no
//     bounds checks.
//   - tokenize stores split parts directly (no per-line '\n' copy); the patch
//     builder adds the newline, and only the last line of a text can be bare.
// Everything else (prefix/suffix trim, change-run grouping, hunks, output) follows
// the reference line for line. Deterministic: no randomness, no clock, no I/O.

const BARE = 0x40000000; // mark on the last line's id when it has no trailing \n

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
const NO = 0xFFFF;
const NO32 = 0x7fffffff; // no-path sentinel for the Int32 path (v2.3's NO).
// Reusable triangular V store: row d occupies buf[d*d .. d*d+2d], entry k at
// buf[d*d + k + d]. Grows by doubling; reused across run() calls in a process
// (every slot a backtrack reads was written by the forward pass of that run).
let VBUF = new Uint16Array(1 << 20);
function ensureV(d) {
  const need = d * (d + 2) + 1;
  if (VBUF.length < need) {
    let cap = VBUF.length;
    while (cap < need) cap *= 2;
    const nb = new Uint16Array(cap);
    nb.set(VBUF);
    VBUF = nb;
  }
}
let VBUF32 = new Int32Array(1 << 20);
function ensureV32(d) {
  const need = d * (d + 2) + 1;
  if (VBUF32.length < need) {
    let cap = VBUF32.length;
    while (cap < need) cap *= 2;
    const nb = new Int32Array(cap);
    nb.set(VBUF32);
    VBUF32 = nb;
  }
}
function stepRowTri32(d, buf, a, n, b, m) {
  const pB = (d - 1) * (d - 1);
  const cB = d * d;
  // k = -d: insertion only, from prev k = -d+1 (prev index 0).
  {
    const xp = buf[pB];
    if (xp - (-d + 1) < m) {
      let xx = xp;
      let yy = xx + d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cB] = xx;
      if (xx >= n && yy >= m) return 0;
    } else {
      buf[cB] = NO32;
    }
  }
  // Interior k: cur index j = k + d runs 2, 4, ... 2d-2; del from prev j-2,
  // ins from prev j.
  for (let j = 2; j < 2 * d; j += 2) {
    const k = j - d;
    const xm = buf[pB + j - 2];
    const xp = buf[pB + j];
    const delOK = xm < n;
    const insOK = xp - (k + 1) < m;
    if (!delOK && !insOK) {
      buf[cB + j] = NO32;
      continue;
    }
    let xx;
    if (delOK && (!insOK || xm + 1 >= xp)) xx = xm + 1;
    else xx = xp;
    let yy = xx - k;
    while (a[xx] === b[yy]) { xx++; yy++; }
    buf[cB + j] = xx;
    if (xx >= n && yy >= m) return j;
  }
  // k = d: deletion only, from prev k = d-1 (prev index 2d-2).
  {
    const xm = buf[pB + 2 * d - 2];
    if (xm < n) {
      let xx = xm + 1;
      let yy = xx - d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cB + 2 * d] = xx;
      if (xx >= n && yy >= m) return 2 * d;
    } else {
      buf[cB + 2 * d] = NO32;
    }
  }
  return -1;
}

function myersRuns32(a, n, b, m) {
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ kind: 2, count: m }];
  if (m === 0) return [{ kind: 1, count: n }];

  // Int32 path (v2.3 verbatim, NO32 sentinel): reached only via run()
  // dispatch for trimmed middles above 65534 lines. v2.4.1 fix: this
  // function was dead code with a self-calling guard; see run().

  // d = 0: the initial snake from (0,0); row 0 is the single entry buf[0].
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) { x++; y++; }
  VBUF32[0] = x;
  if (x >= n && y >= m) return x > 0 ? [{ kind: 0, count: x }] : [];

  let D = -1;
  let Kwin = 0;
  for (let d = 1; ; d++) {
    ensureV32(d);
    const win = stepRowTri32(d, VBUF32, a, n, b, m);
    if (win !== -1) {
      D = d;
      Kwin = win - d;
      break;
    }
  }

  // Backtrack straight down the stored rows, d = D .. 1.
  const ops = []; // reversed ops {kind, count}
  let k = Kwin;
  let cx = VBUF32[D * D + Kwin + D]; // X at (D, Kwin); cx === n
  for (let d = D; d >= 1; d--) {
    const pB = (d - 1) * (d - 1);
    const xm = k - 1 >= -(d - 1) ? VBUF32[pB + (k - 1) + (d - 1)] : NO32;
    const xp = k + 1 <= d - 1 ? VBUF32[pB + (k + 1) + (d - 1)] : NO32;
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

/** One Myers row into the triangular V store: row d at buf[d*d], entry k at
 *  buf[d*d + k + d]; row d-1 at buf[(d-1)*(d-1)], entry k at buf[pB + k + d-1].
 *  Returns the winning j = k + d (>= 0) when some k reaches both ends, else -1.
 *  Same choice rule as the reference (deletion wins ties, no edge pruning). */
function stepRowTri(d, buf, a, n, b, m) {
  const pB = (d - 1) * (d - 1);
  const cB = d * d;
  // k = -d: insertion only, from prev k = -d+1 (prev index 0).
  {
    const xp = buf[pB];
    if (xp - (-d + 1) < m) {
      let xx = xp;
      let yy = xx + d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cB] = xx;
      if (xx >= n && yy >= m) return 0;
    } else {
      buf[cB] = NO;
    }
  }
  // Interior k: cur index j = k + d runs 2, 4, ... 2d-2; del from prev j-2,
  // ins from prev j.
  for (let j = 2; j < 2 * d; j += 2) {
    const k = j - d;
    const xm = buf[pB + j - 2];
    const xp = buf[pB + j];
    const delOK = xm < n;
    const insOK = xp - (k + 1) < m;
    if (!delOK && !insOK) {
      buf[cB + j] = NO;
      continue;
    }
    let xx;
    if (delOK && (!insOK || xm + 1 >= xp)) xx = xm + 1;
    else xx = xp;
    let yy = xx - k;
    while (a[xx] === b[yy]) { xx++; yy++; }
    buf[cB + j] = xx;
    if (xx >= n && yy >= m) return j;
  }
  // k = d: deletion only, from prev k = d-1 (prev index 2d-2).
  {
    const xm = buf[pB + 2 * d - 2];
    if (xm < n) {
      let xx = xm + 1;
      let yy = xx - d;
      while (a[xx] === b[yy]) { xx++; yy++; }
      buf[cB + 2 * d] = xx;
      if (xx >= n && yy >= m) return 2 * d;
    } else {
      buf[cB + 2 * d] = NO;
    }
  }
  return -1;
}

/** Myers on trimmed id arrays (with sentinels at a[n], b[m]).
 *  Returns the edit runs [{kind, count}] in order (0 = keep, 1 = delete,
 *  2 = insert). Forward pass writes every V row into the triangular store;
 *  backtrack reads the stored rows — no recompute. */
function myersRuns(a, n, b, m) {
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ kind: 2, count: m }];
  if (m === 0) return [{ kind: 1, count: n }];

  // d = 0: the initial snake from (0,0); row 0 is the single entry buf[0].
  let x = 0;
  let y = 0;
  while (a[x] === b[y]) { x++; y++; }
  VBUF[0] = x;
  if (x >= n && y >= m) return x > 0 ? [{ kind: 0, count: x }] : [];

  let D = -1;
  let Kwin = 0;
  for (let d = 1; ; d++) {
    ensureV(d);
    const win = stepRowTri(d, VBUF, a, n, b, m);
    if (win !== -1) {
      D = d;
      Kwin = win - d;
      break;
    }
  }

  // Backtrack straight down the stored rows, d = D .. 1.
  const ops = []; // reversed ops {kind, count}
  let k = Kwin;
  let cx = VBUF[D * D + Kwin + D]; // X at (D, Kwin); cx === n
  for (let d = D; d >= 1; d--) {
    const pB = (d - 1) * (d - 1);
    const xm = k - 1 >= -(d - 1) ? VBUF[pB + (k - 1) + (d - 1)] : NO;
    const xp = k + 1 <= d - 1 ? VBUF[pB + (k + 1) + (d - 1)] : NO;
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
  const mid = (N > 65534 || M > 65534)
    ? myersRuns32(aMid, N, bMid, M)
    : myersRuns(aMid, N, bMid, M);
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
