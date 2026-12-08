// 移动确认后的“必要段是否真的扫过”校验。
// 新台有连续位置区间帧，可做并集覆盖 + 帧间空洞检查；
// 老台只有端点实到标记，只能用基准柱两端标记证明边界到达，结论等级不同。

import { OPTICS, MARKERS } from './config.mjs';
import { midpoint, unionRanges, subtractRanges } from './interval.mjs';

export function verifySweep(world, move) {
  const car = world.cars[move.camera];
  const startIndex = move.reportCountAtStart ?? 0;
  const reports = (car?.reports ?? []).slice(startIndex);
  const fromRef = move.fromRef ?? (move.from ? midpoint(move.from) : null);
  const toRef = move.targetRef ?? (move.target ? midpoint(move.target) : null);
  const required = { lo: Math.min(fromRef ?? 0, toRef ?? 0), hi: Math.max(fromRef ?? 0, toRef ?? 0) };

  const intervalSpans = [];
  // 移动发起时已有的起点基准柱标记也算必要段的起点边界证据。
  const markerPoints = move.fromMarker ? [{ ...move.fromMarker, at: move.simAt }] : [];
  for (const r of reports) {
    if (r.interval && r.interval.hi - r.interval.lo > 1e-9) {
      intervalSpans.push({ ...r.interval });
    } else if (r.seenMarker) {
      // 标记点已在 World.applyPose 中按标杆坐标校正；这里用 MARKERS 坐标复核。
      const m = MARKERS[r.seenMarker];
      if (m) markerPoints.push({ x: m.x, marker: r.seenMarker, at: r.at });
      else if (r.interval) markerPoints.push({ x: midpoint(r.interval), marker: r.seenMarker, at: r.at });
    } else if (r.interval) {
      markerPoints.push({ x: midpoint(r.interval), marker: null, at: r.at });
    }
  }

  const covered = unionRanges(intervalSpans);
  const tol = OPTICS.sweepToleranceM;
  const missing = subtractRanges(required, covered).map((r) => ({
    lo: r.lo + tol,
    hi: r.hi - tol,
  })).filter((r) => r.hi - r.lo > 0);

  const endMarkers = markerPoints.filter((p) =>
    Math.abs(p.x - required.lo) <= tol + 0.5 || Math.abs(p.x - required.hi) <= tol + 0.5,
  );
  const hasStartMarker = markerPoints.some((p) => Math.abs(p.x - required.lo) <= tol + 0.5);
  const hasEndMarker = markerPoints.some((p) => Math.abs(p.x - required.hi) <= tol + 0.5);

  let status;
  let confidence;
  let detail;
  const continuous = intervalSpans.length >= 2;
  if (missing.length === 0 && intervalSpans.length >= 1) {
    status = 'swept';
    confidence = continuous ? 'high' : 'medium';
    detail = continuous ? '连续位置帧的占路并集覆盖必要段' : '位置区间报告覆盖必要段';
  } else if (car?.generation === 'old' && hasStartMarker && hasEndMarker) {
    status = 'marker-boundary';
    confidence = 'endpoint';
    detail = `老台仅端点标记：起点 ${required.lo} 与终点 ${required.hi} 均有基准柱实到标记（${[...new Set(endMarkers.map((p) => p.marker))].join('/')}），可证明必要段两端到达，但无连续帧`;
  } else if (intervalSpans.length || markerPoints.length) {
    status = 'incomplete';
    confidence = 'low';
    detail = `实际轨迹未能覆盖必要段 ${JSON.stringify(required)}；缺失 ${JSON.stringify(missing)}；标记点 ${JSON.stringify(markerPoints)}`;
  } else {
    status = 'unknown';
    confidence = 'none';
    detail = '重连读回后没有该移动之后的位姿记录（可能代次 gap 或记录被淘汰）';
  }

  return {
    moveId: move.id,
    camera: move.camera,
    required,
    covered,
    missing,
    markerPoints,
    hasStartMarker,
    hasEndMarker,
    reportCount: reports.length,
    continuousFrames: intervalSpans.length,
    status,
    confidence,
    detail,
    verifiedAt: world.simTime,
  };
}
