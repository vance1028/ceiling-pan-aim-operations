// 一维轨道坐标的区间与网格运算。所有坐标均为本地模拟坐标（米）。

export function normalizeInterval(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    if (value.length !== 2) throw new RangeError(`区间需要两个端点: ${JSON.stringify(value)}`);
    const lo = Number(value[0]);
    const hi = Number(value[1]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new RangeError(`非法区间: ${JSON.stringify(value)}`);
    return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) };
  }
  if (typeof value === 'object') {
    const lo = Number(value.lo ?? value.from ?? value[0]);
    const hi = Number(value.hi ?? value.to ?? value[1]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      throw new RangeError(`非法区间: ${JSON.stringify(value)}`);
    }
    return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) };
  }
  const x = Number(value);
  if (!Number.isFinite(x)) throw new RangeError(`非法坐标: ${JSON.stringify(value)}`);
  return { lo: x, hi: x };
}

export const midpoint = (r) => (r.lo + r.hi) / 2;
export const lengthOf = (r) => Math.max(0, r.hi - r.lo);
export const contains = (r, x) => r.lo - 1e-9 <= x && x <= r.hi + 1e-9;

/**
 * 归一化“区间或区间列表”字段：
 * [31,32]（两个数的端点对）-> 单个区间；[[31,32],[40,42]] -> 多个区间。
 */
export function normalizeIntervalList(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) return [normalizeInterval(value)];
  if (value.length === 0) return [];
  if (value.every((v) => typeof v === 'number' || typeof v === 'bigint')) {
    return [normalizeInterval(value)];
  }
  return value.map(normalizeInterval);
}

export function intersects(a, b) {
  return Math.max(a.lo, b.lo) < Math.min(a.hi, b.hi) - 1e-9;
}

export function intersection(a, b) {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  return hi - lo > 1e-9 ? { lo, hi } : null;
}

/** 合并相交或首尾相接（间隙 <= touch）的区间。 */
export function unionRanges(ranges, touch = 0) {
  const list = ranges
    .map(normalizeInterval)
    .filter(Boolean)
    .sort((a, b) => a.lo - b.lo || a.hi - b.hi);
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && r.lo <= last.hi + touch + 1e-9) {
      last.hi = Math.max(last.hi, r.hi);
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/** 从区间 a 中减去 cuts（任意多个区间），返回剩余段。 */
export function subtractRanges(a, cuts) {
  const base = normalizeInterval(a);
  let pieces = [base];
  for (const raw of cuts) {
    const cut = normalizeInterval(raw);
    const next = [];
    for (const piece of pieces) {
      if (!intersects(piece, cut)) {
        next.push(piece);
        continue;
      }
      if (cut.lo > piece.lo + 1e-9) next.push({ lo: piece.lo, hi: Math.min(piece.hi, cut.lo) });
      if (cut.hi < piece.hi - 1e-9) next.push({ lo: Math.max(piece.lo, cut.hi), hi: piece.hi });
    }
    pieces = next.filter((r) => lengthOf(r) > 1e-9);
  }
  return pieces;
}

/**
 * 把区间切到固定网格（默认 1m，网格从 0 对齐）。
 * 一个网格单元以其中心是否落在区间内为准，保证 [28,34] 减 [31,32]
 * 这类整数资料得到整齐的 [28,31] 与 [32,34] 两段。
 */
export function gridCells(range, step = 1) {
  const r = normalizeInterval(range);
  const cells = [];
  const first = Math.floor((r.lo + 1e-9) / step);
  const last = Math.ceil((r.hi - 1e-9) / step) - 1;
  for (let i = first; i <= last; i += 1) {
    const c0 = i * step;
    const c1 = (i + 1) * step;
    const center = (c0 + c1) / 2;
    if (center >= r.lo - 1e-9 && center <= r.hi + 1e-9) {
      cells.push({ i, lo: c0, hi: c1, center });
    }
  }
  return cells;
}

/** 把连续网格单元索引合并成坐标段。 */
export function cellsToRuns(indices, step = 1) {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const runs = [];
  for (const i of sorted) {
    const last = runs[runs.length - 1];
    if (last && i === last.end + 1) last.end = i;
    else runs.push({ start: i, end: i });
  }
  return runs.map((r) => ({ lo: r.start * step, hi: (r.end + 1) * step }));
}

export function formatRange(r) {
  const a = Number(r.lo.toFixed(2));
  const b = Number(r.hi.toFixed(2));
  return `[${a},${b}]`;
}

/** 两个坐标段之间的最大空隙（用于连续帧扫过校验）。 */
export function maxGap(ranges) {
  const sorted = unionRanges(ranges);
  let gap = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    gap = Math.max(gap, sorted[i].lo - sorted[i - 1].hi);
  }
  return { gap, merged: sorted };
}

export function overlapLength(a, b) {
  const x = intersection(a, b);
  return x ? lengthOf(x) : 0;
}
