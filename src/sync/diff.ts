// Minimal zero-dependency unified diff generator for sync_diff.

type Op = { kind: "=" | "-" | "+"; line: string };

/** Compute line-level diff operations (LCS for small/medium files, prefix/suffix fallback for huge files). */
function diffLines(a: string[], b: string[]): Op[] {
  // Trim common prefix & suffix first to keep DP tiny on typical edits.
  let pre = 0;
  const minLen = Math.min(a.length, b.length);
  while (pre < minLen && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);

  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: "=", line: a[i] });

  const m = aMid.length;
  const n = bMid.length;

  if (m === 0) {
    for (const line of bMid) ops.push({ kind: "+", line });
  } else if (n === 0) {
    for (const line of aMid) ops.push({ kind: "-", line });
  } else if (m * n > 400_000) {
    // Huge file changed extensively: emit clean replace hunk rather than burning memory.
    for (const line of aMid) ops.push({ kind: "-", line });
    for (const line of bMid) ops.push({ kind: "+", line });
  } else {
    // Standard LCS dynamic programming table using flat Int32Array.
    const w = n + 1;
    const dp = new Int32Array((m + 1) * w);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * w + j] = aMid[i] === bMid[j]
          ? dp[(i + 1) * w + (j + 1)] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: "=", line: aMid[i] });
        i++; j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
        ops.push({ kind: "-", line: aMid[i] });
        i++;
      } else {
        ops.push({ kind: "+", line: bMid[j] });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "-", line: aMid[i++] });
    while (j < n) ops.push({ kind: "+", line: bMid[j++] });
  }

  for (let i = a.length - suf; i < a.length; i++) ops.push({ kind: "=", line: a[i] });
  return ops;
}

/** Produce a compact unified diff between `oldText` (Studio) and `newText` (Local). Empty string if identical. */
export function unifiedDiff(oldLabel: string, newLabel: string, oldText: string, newText: string, context = 3): string {
  if (oldText === newText) return "";
  const a = oldText === "" ? [] : oldText.split("\n");
  const b = newText === "" ? [] : newText.split("\n");
  const ops = diffLines(a, b);

  // Locate changed op indices.
  const changed: number[] = [];
  for (let i = 0; i < ops.length; i++) if (ops[i].kind !== "=") changed.push(i);
  if (!changed.length) return "";

  // Group into hunks with `context` lines around changes.
  const hunks: [number, number][] = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    if (hunks.length && start <= hunks[hunks.length - 1][1] + 1) {
      hunks[hunks.length - 1][1] = Math.max(hunks[hunks.length - 1][1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  // Precompute old/new 1-based line numbers for each op.
  const oldPos: number[] = [];
  const newPos: number[] = [];
  let oi = 1, ni = 1;
  for (const op of ops) {
    oldPos.push(oi);
    newPos.push(ni);
    if (op.kind !== "+") oi++;
    if (op.kind !== "-") ni++;
  }

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const [start, end] of hunks) {
    let oldCount = 0, newCount = 0;
    const body: string[] = [];
    for (let k = start; k <= end; k++) {
      const op = ops[k];
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
      body.push((op.kind === "=" ? " " : op.kind) + op.line);
    }
    const oldStart = oldCount ? oldPos[start] : Math.max(0, oldPos[start] - 1);
    const newStart = newCount ? newPos[start] : Math.max(0, newPos[start] - 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out.join("\n");
}
