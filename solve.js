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
// count of every diagonal of every edit depth in flat Int32Arrays (no object
// per step, no per-step allocation in the hot loop), and the script is
// rebuilt by walking that table backwards from the end. The patch is
// rendered with a single join at the end.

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
 * walking the table of furthest points backwards from the end.
 */
function myersRuns(A, B, N, M) {
  // Vs[d] is the furthest old-line count reached on each diagonal k of depth
  // d, at index i = k + d + 2 (i = 2..2d+2); the two slots at each end are
  // padding held at -1, so the hot loop reads its two (d-1)-neighbours with
  // no bounds guards: diagonal k-1 at prev[i-2], diagonal k+1 at prev[i].
  // -1 means no path on that diagonal.
  const Vs = [];
  // Depth 0: the snake from the first lines.
  const v0 = new Int32Array(6);
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  v0[0] = -1;
  v0[1] = -1;
  v0[2] = x;
  v0[3] = -1;
  v0[4] = -1;
  v0[5] = -1;
  Vs.push(v0);
  let D = 0;
  let kF = 0;
  if (x !== N || y !== M) {
    let done = false;
    for (let d = 1; d <= N + M && !done; d++) {
      const prev = Vs[d - 1];
      const cur = new Int32Array(2 * d + 6);
      cur[0] = -1;
      cur[1] = -1;
      cur[2 * d + 3] = -1;
      cur[2 * d + 4] = -1;
      cur[2 * d + 5] = -1;
      Vs.push(cur);
      for (let i = 2; i <= 2 * d + 2; i++) {
        const k = i - d - 2;
        // The (d-1)-points on diagonals k-1 (index i-2) and k+1 (index i).
        const xr = prev[i - 2];
        const xa = prev[i];
        // A move past the end of either text is no candidate.
        const canRemove = xr >= 0 && xr < N;
        const canAdd = xa >= 0 && xa - k <= M;
        if (!canRemove && !canAdd) {
          cur[i] = -1;
          continue;
        }
        // The candidate further into the old text, the deletion on a tie.
        let x0 = canRemove && (!canAdd || xr + 1 >= xa) ? xr + 1 : xa;
        let y0 = x0 - k;
        // Follow every run of equal lines as far as it goes.
        while (x0 < N && y0 < M && A[x0] === B[y0]) {
          x0++;
          y0++;
        }
        cur[i] = x0;
        if (x0 === N && y0 === M) {
          D = d;
          kF = k;
          done = true;
          break;
        }
      }
    }
  }

  // Walk the table backwards from the end, collecting the runs in reverse:
  // each depth contributes its snake of kept lines, then its one edit.
  const revKind = [];
  const revCount = [];
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const prev = Vs[d - 1];
    const i = k + d + 2;
    const xEnd = Vs[d][i];
    const xr = prev[i - 2];
    const xa = prev[i];
    const canRemove = xr >= 0 && xr < N;
    const canAdd = xa >= 0 && xa - k <= M;
    if (canRemove && (!canAdd || xr + 1 >= xa)) {
      const keep = xEnd - (xr + 1);
      if (keep > 0) {
        revKind.push(KEEP);
        revCount.push(keep);
      }
      revKind.push(DELETE);
      revCount.push(1);
      k--;
    } else {
      const keep = xEnd - xa;
      if (keep > 0) {
        revKind.push(KEEP);
        revCount.push(keep);
      }
      revKind.push(INSERT);
      revCount.push(1);
      k++;
    }
  }
  // The depth-0 snake, from the first lines.
  const keep0 = Vs[0][2];
  if (keep0 > 0) {
    revKind.push(KEEP);
    revCount.push(keep0);
  }
  // Reverse, merging runs of one kind.
  const kinds = [];
  const counts = [];
  for (let i = revKind.length - 1; i >= 0; i--) {
    const kind = revKind[i];
    const count = revCount[i];
    if (kinds.length > 0 && kinds[kinds.length - 1] === kind) counts[counts.length - 1] += count;
    else {
      kinds.push(kind);
      counts.push(count);
    }
  }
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
  const a = Int32Array.from(oldT.ids);
  const b = Int32Array.from(newT.ids);
  const n = a.length;
  const m = b.length;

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
