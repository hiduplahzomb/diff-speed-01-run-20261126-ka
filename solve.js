// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns make.fun's own patch of input { old, new }, two texts,
// byte-identical to makefun-diff 1.0.0's diffPatch for every input. The rule,
// from the reference's header: a text is cut into lines after every "\n"
// (a "\r" is part of its line; a last line with no "\n" is a line too; the
// empty text has no lines); two lines are equal only when their code units
// match, the "\n" or its absence included. The edit script keeps the common
// prefix of lines, then the common suffix of what is left; between them
// Myers's greedy search runs from the first lines — on each diagonal the
// path reaching furthest into the old text wins, the deletion winning when
// deletion and insertion reach the same point, never moving past either
// text's end, pruning no edge diagonal, and following every run of equal
// lines as far as it goes; the first path to reach both ends is the script.
// The patch: a first line "makefun-diff/1 old=N new=M hunks=H deleted=D
// inserted=I", then each hunk's "@ os ol ns nl" line and one line per line
// it covers ("=" kept, "-" deleted, "+" inserted). Each change run lists its
// deletions before its insertions and shows up to 3 kept lines before and
// after it; runs at most 6 kept lines apart share a hunk. A line ending its
// text with no newline is written with one and followed by a line "%".
// Identical texts are the first line alone.
//
// Speed: lines are interned to small integers once, so every comparison in
// the search is one integer compare; the search keeps the furthest old-line
// count of only the two rows it is working on, holding exactly the diagonals
// a depth can reach (d+1 of them, indexed densely, the unreachable
// parities never visited), and records each step's direction — deletion or
// insertion — as a single bit in one flat trace, so the script is rebuilt by
// walking those bits backwards and replaying the snakes forwards. The patch
// is rendered with a single join at the end.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds: kept, deleted, inserted. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text, intern) {
  const lines = [];
  const ids = [];
  let start = 0;
  const len = text.length;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) {
      const line = text.slice(start);
      lines.push(line);
      ids.push(intern(line));
      break;
    }
    const line = text.slice(start, nl + 1);
    lines.push(line);
    ids.push(intern(line));
    start = nl + 1;
  }
  return { lines, ids };
}

/**
 * The edit runs of the middle slices A (old, N lines) into B (new, M lines):
 * [{ kind, count }] in order, kind 0 keep, 1 delete, 2 insert. The search is
 * Myers's greedy search with make.fun's tie-break; the runs are rebuilt by
 * walking the direction trace backwards and replaying the snakes forwards.
 */
function myersRuns(A, B, N, M) {
  // Two working rows, compact parity indexing: row d holds exactly its d+1
  // reachable diagonals, index j = 0..d, diagonal k = 2*j - d. A diagonal's
  // neighbours in the previous row are j-1 (diagonal k-1) and j (diagonal
  // k+1); the two ends have one neighbour each. -1 means no path there.
  const maxD = N + M;
  let prev = new Int32Array(maxD + 1);
  let cur = new Int32Array(maxD + 1);
  // The direction trace: one bit per (depth, reachable diagonal), in flat
  // triangular order, bit t = d*(d+1)/2 + j. Set means the step into that
  // diagonal was a deletion, clear an insertion. Depth 0's bit is never
  // read, but it still occupies its slot so the later bits land where the
  // backward walk expects them. Bits are packed into 32-bit words by a
  // running accumulator, so the hot loop never touches the trace array.
  let trace = new Uint32Array(4096);
  let acc = 0;
  let accN = 0;
  let wpos = 0;
  const growTrace = () => {
    const bigger = new Uint32Array(trace.length * 2);
    bigger.set(trace);
    trace = bigger;
  };
  // Depth 0: the snake from the first lines, diagonal k = 0.
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  cur[0] = x;
  accN = 1; // depth 0's bit (clear) occupies slot 0
  let tmp = prev;
  prev = cur;
  cur = tmp;
  let D = 0;
  let kF = 0;
  if (x !== N || y !== M) {
    let done = false;
    for (let d = 1; d <= maxD && !done; d++) {
      // The two edge diagonals have one neighbour each; the inner ones have
      // both, so the hot loop reads them with no guards.
      let j = 0;
      let k = -d;
      let xa = prev[0];
      let x0 = -1;
      let isDel = 0;
      if (xa >= 0 && xa + d <= M) {
        x0 = xa;
        let y0 = x0 - k;
        while (x0 < N && y0 < M && A[x0] === B[y0]) {
          x0++;
          y0++;
        }
      }
      cur[0] = x0;
      acc |= isDel << accN;
      if (++accN === 32) {
        if (wpos === trace.length) growTrace();
        trace[wpos++] = acc;
        acc = 0;
        accN = 0;
      }
      if (x0 === N && x0 - k === M) {
        D = d;
        kF = k;
        done = true;
      } else {
        for (j = 1; j < d && !done; j++) {
          k = 2 * j - d;
          const xr = prev[j - 1];
          xa = prev[j];
          const canRemove = xr >= 0 && xr < N;
          const canAdd = xa >= 0 && xa - k <= M;
          isDel = 0;
          x0 = -1;
          if (canRemove || canAdd) {
            if (canRemove && (!canAdd || xr + 1 >= xa)) {
              isDel = 1;
              x0 = xr + 1;
            } else {
              x0 = xa;
            }
            let y0 = x0 - k;
            while (x0 < N && y0 < M && A[x0] === B[y0]) {
              x0++;
              y0++;
            }
          }
          cur[j] = x0;
          acc |= isDel << accN;
          if (++accN === 32) {
            if (wpos === trace.length) growTrace();
            trace[wpos++] = acc;
            acc = 0;
            accN = 0;
          }
          if (x0 === N && x0 - k === M) {
            D = d;
            kF = k;
            done = true;
          }
        }
        if (!done) {
          // j = d, diagonal k = d: only a deletion, from prev[d-1].
          k = d;
          const xr = prev[d - 1];
          isDel = 0;
          x0 = -1;
          if (xr >= 0 && xr < N) {
            isDel = 1;
            x0 = xr + 1;
            let y0 = x0 - k;
            while (x0 < N && y0 < M && A[x0] === B[y0]) {
              x0++;
              y0++;
            }
          }
          cur[d] = x0;
          acc |= isDel << accN;
          if (++accN === 32) {
            if (wpos === trace.length) growTrace();
            trace[wpos++] = acc;
            acc = 0;
            accN = 0;
          }
          if (x0 === N && x0 - k === M) {
            D = d;
            kF = k;
            done = true;
          }
        }
      }
      tmp = prev;
      prev = cur;
      cur = tmp;
    }
  }
  if (accN > 0) {
    if (wpos === trace.length) growTrace();
    trace[wpos++] = acc;
  }

  // Walk the trace backwards from the end, collecting the edits in
  // reverse: each depth contributes its one edit, deletion or insertion.
  const revOps = [];
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const j = (k + d) / 2;
    const t = (d * (d + 1)) / 2 + j;
    const word = (t / 32) | 0;
    const isDel = (trace[word] >>> (t - word * 32)) & 1;
    if (isDel) {
      revOps.push(DELETE);
      k--;
    } else {
      revOps.push(INSERT);
      k++;
    }
  }

  // Replay the recorded edits forward from the first lines: each edit is
  // preceded by the snake of kept lines from where the previous step left
  // off, and the last snake runs to the ends. The snakes are the same runs
  // the search followed, so the runs are the search's runs.
  const kinds = [];
  const counts = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    if (kinds.length > 0 && kinds[kinds.length - 1] === kind) counts[counts.length - 1] += count;
    else {
      kinds.push(kind);
      counts.push(count);
    }
  };
  x = 0;
  y = 0;
  for (let i = revOps.length - 1; i >= 0; i--) {
    let s = 0;
    while (x < N && y < M && A[x] === B[y]) {
      x++;
      y++;
      s++;
    }
    if (s > 0) pushRun(KEEP, s);
    if (revOps[i] === DELETE) {
      pushRun(DELETE, 1);
      x++;
    } else {
      pushRun(INSERT, 1);
      y++;
    }
  }
  let s = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
    s++;
  }
  if (s > 0) pushRun(KEEP, s);
  return { kinds, counts };
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // One integer per distinct line, shared by both texts, so equal lines are
  // equal integers and the search never compares strings.
  const interned = new Map();
  let nextId = 0;
  const intern = (line) => {
    const found = interned.get(line);
    if (found !== undefined) return found;
    const id = nextId++;
    interned.set(line, id);
    return id;
  };
  const oldT = tokenize(oldText, intern);
  const newT = tokenize(newText, intern);
  const oldLines = oldT.lines;
  const newLines = newT.lines;
  const n = oldT.ids.length;
  const m = newT.ids.length;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) a[i] = oldT.ids[i];
  const b = new Int32Array(m);
  for (let i = 0; i < m; i++) b[i] = newT.ids[i];

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // The runs: the kept prefix, the middle's edit runs, the kept suffix.
  const mid = myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix);
  const kinds = [];
  const counts = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    if (kinds.length > 0 && kinds[kinds.length - 1] === kind) counts[counts.length - 1] += count;
    else {
      kinds.push(kind);
      counts.push(count);
    }
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < mid.kinds.length; i++) pushRun(mid.kinds[i], mid.counts[i]);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    const count = counts[i];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldLines[at]));
  }
  return out.join('');
}
