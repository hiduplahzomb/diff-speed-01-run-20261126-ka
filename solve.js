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
// Speed: the common prefix and suffix are cut first by direct string
// comparison, so only the middle lines are interned to small integers; the
// search keeps the furthest old-line count of only the two rows it is
// working on, holding exactly the diagonals a depth can reach (d+1 of them,
// indexed densely, the unreachable parities never visited), and records
// each step's direction — deletion or insertion — as a single bit in one
// flat trace, so the script is rebuilt by walking those bits backwards and
// replaying the snakes forwards. The patch is rendered with a single join
// at the end. Every helper is a top-level function taking its inputs as
// arguments — no per-call closures — so the hot loops stay optimised.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds: kept, deleted, inserted. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The direction trace's starting size, in 32-bit words (131072 words = 512 KiB). */
const TRACE_INIT_WORDS = 131072;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const lines = [];
  let start = 0;
  const len = text.length;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

/**
 * The lines lines[lo..hi) interned to small integers in a fresh Int32Array,
 * sharing one map across both texts so equal lines are equal integers.
 * Returns the ids and the next free id, so the caller can chain the second
 * text onto the same numbering.
 */
function internRange(lines, lo, hi, map, nextId) {
  const ids = new Int32Array(hi - lo);
  for (let i = lo; i < hi; i++) {
    const line = lines[i];
    const found = map.get(line);
    if (found !== undefined) ids[i - lo] = found;
    else {
      ids[i - lo] = nextId;
      map.set(line, nextId);
      nextId++;
    }
  }
  return { ids, nextId };
}

/** A trace grown to twice its size, its words carried over. */
function growTrace(trace) {
  const bigger = new Uint32Array(trace.length * 2);
  bigger.set(trace);
  return bigger;
}

/** A run appended to a kinds/counts pair, merging with the previous run of the same kind. */
function pushRun(kinds, counts, kind, count) {
  if (count <= 0) return;
  if (kinds.length > 0 && kinds[kinds.length - 1] === kind) counts[counts.length - 1] += count;
  else {
    kinds.push(kind);
    counts.push(count);
  }
}

/**
 * Myers's greedy search over the middle slices A (old, N lines) into B
 * (new, M lines), with make.fun's tie-break. Returns the shortest edit
 * distance D, the final diagonal kF, and the direction trace: one bit per
 * (depth, reachable diagonal), in flat triangular order, bit
 * t = d*(d+1)/2 + j, set when the step into that diagonal was a deletion,
 * clear for an insertion. Depth 0's bit is never read, but it still occupies
 * its slot so the later bits land where the backward walk expects them.
 * Bits are packed into 32-bit words by a running accumulator, so the hot
 * loop never touches the trace array.
 */
function myersSearch(A, B, N, M) {
  // Two working rows, compact parity indexing: row d holds exactly its d+1
  // reachable diagonals, index j = 0..d, diagonal k = 2*j - d. A diagonal's
  // neighbours in the previous row are j-1 (diagonal k-1) and j (diagonal
  // k+1); the two ends have one neighbour each. -1 means no path there.
  const maxD = N + M;
  let prev = new Int32Array(maxD + 1);
  let cur = new Int32Array(maxD + 1);
  let trace = new Uint32Array(TRACE_INIT_WORDS);
  let acc = 0;
  let accN = 0;
  let wpos = 0;
  // The end (N, M) sits on diagonal N - M, so only that diagonal can ever
  // finish the search; the check below is skipped everywhere else.
  const kT = N - M;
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
    search:
    for (let d = 1; d <= maxD; d++) {
      // k runs through the row's diagonals in steps of 2, starting at -d.
      let k = -d;
      // j = 0, diagonal k = -d: only an insertion, from prev[0].
      // xa carries prev[j] into the next iteration, where it is the
      // left neighbour prev[j-1] — so each row value is read once.
      let xa = prev[0];
      let x0 = -1;
      let isDel = 0;
      if (xa >= 0 && xa + d <= M) {
        x0 = xa;
        let y0 = x0 + d;
        while (x0 < N && y0 < M && A[x0] === B[y0]) {
          x0++;
          y0++;
        }
      }
      cur[0] = x0;
      acc |= isDel << accN;
      if (++accN === 32) {
        if (wpos === trace.length) trace = growTrace(trace);
        trace[wpos++] = acc;
        acc = 0;
        accN = 0;
      }
      if (k === kT && x0 === N) {
        D = d;
        kF = k;
        break search;
      }
      for (let j = 1; j < d; j++) {
        k += 2;
        const xr = xa;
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
          if (wpos === trace.length) trace = growTrace(trace);
          trace[wpos++] = acc;
          acc = 0;
          accN = 0;
        }
        if (k === kT && x0 === N) {
          D = d;
          kF = k;
          break search;
        }
      }
      // j = d, diagonal k = d: only a deletion, from prev[d-1] (carried in xa).
      k += 2;
      const xr = xa;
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
        if (wpos === trace.length) trace = growTrace(trace);
        trace[wpos++] = acc;
        acc = 0;
        accN = 0;
      }
      if (k === kT && x0 === N) {
        D = d;
        kF = k;
        break search;
      }
      tmp = prev;
      prev = cur;
      cur = tmp;
    }
  }
  if (accN > 0) {
    if (wpos === trace.length) trace = growTrace(trace);
    trace[wpos++] = acc;
  }
  return { D, kF, trace };
}

/**
 * The edit runs of the middle slices A (old, N lines) into B (new, M lines):
 * [{ kind, count }] in order, kind 0 keep, 1 delete, 2 insert. The runs are
 * rebuilt from a search's trace by walking its direction bits backwards
 * and replaying the snakes forwards.
 */
function reconstructRuns(A, B, N, M, D, kF, trace) {
  // Walk the trace backwards from the end, collecting the edits in
  // reverse: each depth contributes its one edit, deletion or insertion.
  const revOps = [];
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const j = (k + d) / 2;
    const t = (d * (d + 1)) / 2 + j;
    const word = Math.floor(t / 32);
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
  let x = 0;
  let y = 0;
  for (let i = revOps.length - 1; i >= 0; i--) {
    let s = 0;
    while (x < N && y < M && A[x] === B[y]) {
      x++;
      y++;
      s++;
    }
    if (s > 0) pushRun(kinds, counts, KEEP, s);
    if (revOps[i] === DELETE) {
      pushRun(kinds, counts, DELETE, 1);
      x++;
    } else {
      pushRun(kinds, counts, INSERT, 1);
      y++;
    }
  }
  let s = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
    s++;
  }
  if (s > 0) pushRun(kinds, counts, KEEP, s);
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

  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const n = oldLines.length;
  const m = newLines.length;

  // The common prefix, then the common suffix of what is left — by direct
  // string comparison, so only the middle lines ever reach the intern map.
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) suffix++;

  // One integer per distinct middle line, shared by both texts, so equal
  // lines are equal integers and the search never compares strings.
  const interned = new Map();
  const aRes = internRange(oldLines, prefix, n - suffix, interned, 0);
  const bRes = internRange(newLines, prefix, m - suffix, interned, aRes.nextId);
  const a = aRes.ids;
  const b = bRes.ids;

  // The runs: the kept prefix, the middle's edit runs, the kept suffix.
  const found = myersSearch(a, b, n - prefix - suffix, m - prefix - suffix);
  const mid = reconstructRuns(a, b, n - prefix - suffix, m - prefix - suffix, found.D, found.kF, found.trace);
  const kinds = [];
  const counts = [];
  pushRun(kinds, counts, KEEP, prefix);
  for (let i = 0; i < mid.kinds.length; i++) pushRun(kinds, counts, mid.kinds[i], mid.counts[i]);
  pushRun(kinds, counts, KEEP, suffix);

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
