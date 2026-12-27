import { diff3Merge, mergeDiff3 } from "node-diff3";

export interface MergeOutcome {
  clean: boolean;
  text: string;
}

export type MergeStyle = "markers" | "mdFence";

// node-diff3 ships `any` types for diff3Merge; the actual chunk shape:
type Diff3Chunk =
  | { ok: string[] }
  | { conflict: { a: string[]; aIndex: number; o: string[]; oIndex: number; b: string[]; bIndex: number } };

/**
 * Three-way merge of local vs remote with the last-synced base.
 * Clean merge → merged text. Overlapping edits:
 * - "markers": git-style conflict markers (<<<<<<< local / ||||||| base / ======= / >>>>>>> remote)
 * - "mdFence": local lines stay inline, remote version follows in a ```new fenced block
 */
export function threeWayMerge(
  localText: string,
  baseText: string,
  remoteText: string,
  style: MergeStyle = "markers"
): MergeOutcome {
  const out: string[] = [];
  let clean = true;
  for (const [local, base, remote] of splitAtAnchors(splitLines(localText), splitLines(baseText), splitLines(remoteText))) {
    const piece = mergePiece(local, base, remote, style);
    clean = clean && piece.clean;
    for (const line of piece.lines) out.push(line);
  }
  return { clean, text: out.join("\n") };
}

type Piece = [local: string[], base: string[], remote: string[]];

/** Above this many line pairs a piece is merged as one block; the diff would take seconds. */
const MAX_DIFF_PAIRS = 1_000_000;

/**
 * Cut the texts at lines that occur once in each of them, in the same order. The diff is far
 * worse than quadratic when lines repeat: the blank lines of a 77 KB note froze it for minutes.
 */
function splitAtAnchors(local: string[], base: string[], remote: string[]): Piece[] {
  const inLocal = uniqueLines(local);
  const inRemote = uniqueLines(remote);
  const shared: { l: number; b: number; r: number }[] = [];
  for (const [line, b] of uniqueLines(base)) {
    const l = inLocal.get(line) ?? -1;
    const r = inRemote.get(line) ?? -1;
    if (l >= 0 && b >= 0 && r >= 0) shared.push({ l, b, r });
  }
  const anchors = longestIncreasing(longestIncreasing(shared, (a) => a.l), (a) => a.r);

  const pieces: Piece[] = [];
  const add = (...piece: Piece) => {
    const large = piece[1].length * Math.max(piece[0].length, piece[2].length) > MAX_DIFF_PAIRS;
    pieces.push(large ? (piece.map((p) => (p.length ? [p.join("\n")] : [])) as Piece) : piece);
  };
  let from = { l: 0, b: 0, r: 0 };
  for (const at of anchors) {
    add(local.slice(from.l, at.l), base.slice(from.b, at.b), remote.slice(from.r, at.r));
    const line = [base[at.b]];
    pieces.push([line, line, line]);
    from = { l: at.l + 1, b: at.b + 1, r: at.r + 1 };
  }
  add(local.slice(from.l), base.slice(from.b), remote.slice(from.r));
  return pieces;
}

/** Line → index, or -1 for a line that occurs more than once. */
function uniqueLines(lines: string[]): Map<string, number> {
  const at = new Map<string, number>();
  lines.forEach((line, i) => at.set(line, at.has(line) ? -1 : i));
  return at;
}

function longestIncreasing<T>(items: T[], value: (item: T) => number): T[] {
  const tails: number[] = []; // tails[n]: index of the smallest item ending a run of n + 1
  const previous: number[] = [];
  items.forEach((item, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (value(items[tails[mid]]) < value(item)) lo = mid + 1;
      else hi = mid;
    }
    previous[i] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = i;
  });
  const run: T[] = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = previous[i]) run.push(items[i]);
  return run.reverse();
}

function mergePiece(
  local: string[],
  base: string[],
  remote: string[],
  style: MergeStyle
): { clean: boolean; lines: string[] } {
  if (style === "markers") {
    const res = mergeDiff3(local, base, remote, {
      excludeFalseConflicts: true,
      label: { a: "local", o: "base", b: "remote" },
    });
    return { clean: !res.conflict, lines: res.result };
  }

  const chunks = diff3Merge(local, base, remote, { excludeFalseConflicts: true }) as Diff3Chunk[];
  const out: string[] = [];
  let clean = true;
  for (const chunk of chunks) {
    if ("ok" in chunk) {
      out.push(...chunk.ok);
      continue;
    }
    clean = false;
    const { a, b } = chunk.conflict;
    out.push(...a);
    if (a.length > 0 && a[a.length - 1] !== "") out.push("");
    const fence = fenceFor(b.join("\n"));
    out.push(fence + "new");
    out.push(...b);
    out.push(fence);
  }
  return { clean, lines: out };
}

/** Fence longer than any backtick fence opener inside the content (markdown fences may be indented up to 3 spaces). */
function fenceFor(text: string): string {
  let longest = 0;
  for (const fence of text.match(/^ {0,3}`{3,}/gm) ?? []) longest = Math.max(longest, fence.trim().length);
  return "`".repeat(Math.max(3, longest + 1));
}

function splitLines(s: string): string[] {
  return s.split(/\r\n|\r|\n/);
}

/** "notes/idea.md" → "notes/idea (conflict 2026-07-27 1532).md" (counter suffix if taken). */
export function conflictCopyName(path: string, when: Date, exists: (p: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const file = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";

  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(
    when.getHours()
  )}${pad(when.getMinutes())}`;

  let candidate = `${dir}${stem} (conflict ${stamp})${ext}`;
  let counter = 2;
  while (exists(candidate)) {
    candidate = `${dir}${stem} (conflict ${stamp} ${counter})${ext}`;
    counter++;
  }
  return candidate;
}

/**
 * A conflict where one side is a 0-byte file: keep the side with content.
 * Nothing is lost, since the empty side has none. This also covers the remote
 * file a failed PUT leaves behind (Koofr truncates before storing the body),
 * which would otherwise be merged in as "remote deleted everything".
 */
export function emptySideWinner(localLen: number, remoteLen: number): "local" | "remote" | null {
  if (localLen > 0 && remoteLen === 0) return "local";
  if (localLen === 0 && remoteLen > 0) return "remote";
  return null;
}

export function buffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  for (let i = 0; i < va.length; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}
