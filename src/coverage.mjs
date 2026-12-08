// 取像可定位性校验 + 观察请求的覆盖台账。
// 核心原则：range 只是标杆参考坐标，不等于已批准面积；
// 只有“实际姿态自洽 + 基准柱/滑移校正 + 当时无遮挡矛盾 + 图块读回 + 去重”
// 的网格单元才能计为已实证；同一面的重复影像只算一次面积。

import { OPTICS } from './config.mjs';
import {
  normalizeInterval,
  normalizeIntervalList,
  midpoint,
  lengthOf,
  gridCells,
  cellsToRuns,
  intersects,
} from './interval.mjs';
import { chooseSupplementCamera } from './planner.mjs';

export const FACE_CAP = 'cap';

/**
 * 校验一条 cover 报文能证明哪些单元。返回逐单元结论与可计入的 proven 单元。
 * 不做持久化；证据记录由 Console 组装。
 */
export function evaluateCover(world, env) {
  const cover = env.body ?? {};
  const at = env.at ?? world.simTime;
  const step = OPTICS.cellStepM;
  const issues = [];
  const checks = {};

  const position = normalizeInterval(cover.position);
  const range = normalizeInterval(cover.range);
  const blind = normalizeIntervalList(cover.blind);
  const asset = world.assetAt(cover.asset, at) ?? world.assets.get(cover.asset) ?? null;

  // —— 视角/车位几何校核 ——
  const camCenter = midpoint(position);
  const rangeCenter = midpoint(range);
  const angle = Number(cover.angle);
  const predictedCenter = camCenter + OPTICS.angleGainMPerDeg * angle;
  const centerDelta = Math.abs(rangeCenter - predictedCenter);
  const half = lengthOf(range) / 2;
  const expectedHalf = Math.min(OPTICS.halfMaxM, Math.max(OPTICS.halfMinM, 2 + 0.05 * Math.abs(angle)));
  const geometry = {
    camCenter: Number(camCenter.toFixed(2)),
    angle,
    rangeCenter: Number(rangeCenter.toFixed(2)),
    predictedCenter: Number(predictedCenter.toFixed(2)),
    centerDelta: Number(centerDelta.toFixed(2)),
    half: Number(half.toFixed(2)),
    expectedHalf: Number(expectedHalf.toFixed(2)),
    centerOk: centerDelta <= OPTICS.centerToleranceM,
    widthOk: half >= OPTICS.halfMinM - 1e-9 && half <= OPTICS.halfMaxM + 1e-9,
  };
  checks.geometry = geometry;
  if (!geometry.centerOk) issues.push(`range 中心与位姿/视角投影偏差 ${geometry.centerDelta}m > ${OPTICS.centerToleranceM}m`);
  if (!geometry.widthOk) issues.push(`range 半宽 ${geometry.half}m 超出云台视野合理区间`);

  // 与该相机最新 pose 交叉核对（cover 自带位姿，允许字段相同但记录差异）。
  const car = world.cars[cover.camera];
  if (car?.sensorInterval) {
    const poseDelta = Math.abs(midpoint(car.sensorInterval) - camCenter);
    checks.poseConsistency = {
      latestPoseCenter: Number(midpoint(car.sensorInterval).toFixed(2)),
      coverCenter: camCenter,
      delta: Number(poseDelta.toFixed(2)),
      angleDelta: car.angle != null ? Number(Math.abs(car.angle - angle).toFixed(1)) : null,
    };
    if (poseDelta > OPTICS.markerToleranceM + 2) issues.push('cover 位姿与最新 pose 报告不一致');
  }
  if (car?.slip) checks.slip = car.slip;

  // —— 基准柱坐标框架校核：range 与 position 必须在同一轨道坐标系内 ——
  if (range.lo < world.fixture.rail.left - 1 || range.hi > world.fixture.rail.right + 1) {
    issues.push(`range ${JSON.stringify(range)} 越出轨道坐标框架`);
  }

  const geometryValid = geometry.centerOk && geometry.widthOk;

  // —— 逐网格单元：资产归属 / 明报盲区 / 实际遮挡 ——
  const cells = gridCells(range, step).map((cell) => {
    const result = { ...cell, state: 'proven', face: FACE_CAP, reasons: [] };
    if (!asset) {
      result.state = 'unknown-asset';
      result.reasons.push(`未知资产 ${cover.asset}（可能已换线槽）`);
      return result;
    }
    if (cell.center < asset.lo - 1e-9 || cell.center > asset.hi + 1e-9) {
      result.state = 'out-of-asset';
      result.reasons.push(`单元中心 ${cell.center} 不在资产 ${asset.id} [${asset.lo},${asset.hi}]`);
      return result;
    }
    if (blind.some((b) => cell.center >= b.lo - 1e-9 && cell.center <= b.hi + 1e-9)) {
      result.state = 'blind-reported';
      result.reasons.push('设备明报 blind（支架底面/遮挡缺像）');
    }
    const occ = world.occlusionAt({ lo: cell.lo, hi: cell.hi }, at);
    result.occlusion = occ.state;
    if (occ.state === 'covered') {
      result.state = 'occluded';
      result.reasons.push(`取像时刻 t=${at} 该单元处于 covered 遮挡窗口`);
    } else if (occ.state === 'unknown') {
      result.reasons.push('当时无遮挡记录，按设备取像接受但遮挡未独立佐证');
    }
    if (!geometryValid && result.state === 'proven') {
      result.state = 'geometry-invalid';
      result.reasons.push('位姿/视角几何校核未通过');
    }
    return result;
  });

  const provenCells = cells.filter((c) => c.state === 'proven').map((c) => c.i);
  const provenRuns = cellsToRuns(provenCells, step);
  const blindRuns = cellsToRuns(cells.filter((c) => c.state === 'blind-reported').map((c) => c.i), step);
  const occludedRuns = cellsToRuns(cells.filter((c) => c.state === 'occluded').map((c) => c.i), step);

  return {
    at,
    assetId: cover.asset,
    camera: cover.camera,
    step,
    checks,
    issues,
    geometryValid,
    cells,
    provenCells,
    provenRuns,
    provenLength: provenRuns.reduce((s, r) => s + lengthOf(r), 0),
    blindRuns,
    occludedRuns,
    rawRange: range,
    blind,
  };
}

/**
 * 对一个观察请求做台账分析。
 * 以轨道坐标网格为唯一计数空间：同一坐标单元即使落在两块资产的重叠登记里，
 * 或被多张同一面影像重复覆盖，也只计一次。只采用当前有效（未被换件取代）的
 * 资产版本；旧线槽证据保留在血缘里，但不满足新线槽范围的重算。
 */
export function analyzeRequest(world, request) {
  const step = OPTICS.cellStepM;
  const area = normalizeInterval(request.area);
  const at = request.analyzeAt ?? world.simTime;
  const cells = gridCells(area, step);

  const activeAssets = [...world.assets.values()].filter((a) => !a.supersededBy);
  const scopeAssets = activeAssets.filter((a) => intersects(area, { lo: a.lo, hi: a.hi }));
  const assetScopes = scopeAssets.length
    ? scopeAssets
    : [{ id: request.asset ?? 'unknown', lo: area.lo, hi: area.hi, version: null }];

  // 每个坐标单元找覆盖它的当前资产，以及这些资产名下的 cap 面 claim。
  const cellInfo = cells.map((cell) => {
    const covering = scopeAssets.filter((a) => cell.center >= a.lo - 1e-9 && cell.center <= a.hi + 1e-9);
    const assetIds = covering.map((a) => a.id);
    const claims = assetIds
      .map((id) => world.claims.get(`${id}|${cell.i}|${FACE_CAP}`))
      .filter(Boolean);
    return { cell, covering, assetIds, claims };
  });

  const runs = [];
  const stats = { targetLength: lengthOf(area), verifiedLength: 0, gapLength: 0, byStatus: {} };

  let group = null;
  const flush = () => {
    if (!group) return;
    const interval = { lo: group.indices[0] * step, hi: (group.indices[group.indices.length - 1] + 1) * step };
    runs.push(buildRun(world, request, interval, group.members, at, step));
    const run = runs[runs.length - 1];
    stats.byStatus[run.status] = (stats.byStatus[run.status] ?? 0) + lengthOf(interval);
    group = null;
  };
  for (const info of cellInfo) {
    const status = info.claims.length ? 'verified' : 'gap';
    if (group && group.status === status) {
      group.indices.push(info.cell.i);
      group.members.push(info);
    } else {
      flush();
      group = { status, indices: [info.cell.i], members: [info] };
    }
  }
  flush();

  for (const run of runs) {
    if (run.status === 'verified') stats.verifiedLength += run.interval.hi - run.interval.lo;
    else stats.gapLength += run.interval.hi - run.interval.lo;
  }

  const deadline = request.cutoff ?? request.latest ?? null;
  const windowClosed = deadline != null && at > deadline;

  return {
    requestId: request.id,
    title: request.title ?? request.id,
    area,
    at,
    deadline,
    windowClosed,
    step,
    assetScopes: assetScopes.map((a) => ({ id: a.id, version: a.version ?? 1, range: { lo: a.lo, hi: a.hi } })),
    runs,
    stats,
    canContinue: runs.some((r) => r.status === 'verified') || runs.some((r) => r.action?.kind !== 'none'),
  };
}

function buildRun(world, request, interval, members, at, step) {
  const allClaims = members.flatMap((m) => m.claims);
  const primaryAsset = members[0]?.covering[0]?.id ?? members[0]?.assetIds[0] ?? request.asset ?? 'unknown';
  const base = {
    assetId: primaryAsset,
    assetIds: [...new Set(members.flatMap((m) => m.assetIds))],
    interval,
    cells: members.map((m) => m.cell.i),
    length: Number(lengthOf(interval).toFixed(2)),
    status: 'gap',
    evidenceIds: [],
    cameras: [],
    action: null,
    reason: null,
  };
  if (allClaims.length) {
    base.status = 'verified';
    base.evidenceIds = [...new Set(allClaims.flatMap((c) => [c.evidenceId, ...(c.alsoBy ?? [])]))];
    base.cameras = [...new Set(allClaims.map((c) => c.camera))];
    base.reason = '已由实物相机造成可定位取像（位姿/遮挡/图块读回均通过，同一坐标面按去重计一次）';
    return base;
  }

  // 未实证段：找可行的补拍来源。
  const choice = chooseSupplementCamera(world, interval, { at });
  const deadline = request.cutoff ?? request.latest ?? null;
  const windowDeadlinePassed = deadline != null && at > deadline;
  const occ = world.occlusionAt(interval, at);

  if (windowDeadlinePassed) {
    base.status = 'handoff-next-shift';
    base.action = { kind: 'handoff', reason: `请求截止 ${deadline} 已过（当前 t=${at}），本时段不再安排取像` };
    base.reason = '观察窗口/请求截止已关闭，需要下一班重新开窗或续签请求';
    return base;
  }
  if (choice.recommended && choice.mode === 'aim-now') {
    base.status = 'supplement-camera';
    base.action = {
      kind: 'capture',
      camera: choice.recommended,
      mode: 'aim-now',
      feasibility: choice.candidates.find((c) => c.camera === choice.recommended)?.feas,
    };
    base.reason = `当前在轨相机 ${choice.recommended} 可直接转向覆盖该段（${occ.state === 'covered' ? '但当前有遮挡记录，需等遮挡窗口' : '几何与遮挡校核通过'}）`;
    if (occ.state === 'covered') {
      base.status = 'field-confirm';
      base.action = { kind: 'field', reason: `t=${at} 该段处于 covered 遮挡窗口：${occ.hits.map((h) => `${h.device}:${h.status}@${h.from}-${h.to}`).join('；')}` };
      base.reason = '遮挡中的段无法由图像证明，需现场确认挡板/支架状态';
    }
    return base;
  }
  if (choice.recommended && choice.mode === 'move-capture') {
    const mc = choice.candidates.find((c) => c.camera === choice.recommended)?.moveCheck;
    if (mc?.allowed) {
      base.status = 'supplement-camera';
      base.action = { kind: 'move-capture', camera: choice.recommended, target: choice.moveTarget, check: { code: mc.code, path: mc.path } };
      base.reason = `${choice.recommended} 需移动到 ${choice.moveTarget} 附近取得视角；移动校核通过（共同区/制动/吊装）`;
      return base;
    }
    base.status = 'field-confirm';
    base.action = {
      kind: 'field',
      camera: choice.recommended,
      reason: `补拍移动被规则拒绝：${mc?.reasons?.join('；') ?? '无可行移动'}`,
    };
    base.reason = '同轨占路/共同区/吊装约束使该段当前无法由相机实证，保留为现场确认项';
    return base;
  }
  base.status = 'field-confirm';
  base.action = { kind: 'field', reason: '两台相机在当前车位与云台范围内均无法取得该段可定位像' };
  base.reason = '实际证明不了的中央/盲区点继续挂“需要现场确认”，不做面积宣称';
  return base;
}

/** 汇总成维修台可直接展示的四类清单。 */
export function summarizeAnalysis(analysis) {
  const buckets = {
    verified: [],
    supplement: [],
    handoff: [],
    field: [],
  };
  for (const run of analysis.runs) {
    const item = { assetId: run.assetId, interval: run.interval, length: run.length, evidenceIds: run.evidenceIds, cameras: run.cameras, reason: run.reason, action: run.action };
    if (run.status === 'verified') buckets.verified.push(item);
    else if (run.status === 'supplement-camera') buckets.supplement.push(item);
    else if (run.status === 'handoff-next-shift') buckets.handoff.push(item);
    else buckets.field.push(item);
  }
  return buckets;
}

/** 把多段区间合并成简洁的坐标串（用于报告）。 */
export function describeRuns(runs) {
  return runs.map((r) => `[${r.interval.lo},${r.interval.hi}]`).join('、');
}
