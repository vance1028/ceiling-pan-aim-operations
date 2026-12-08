// 共轨运动与取证可行性的纯规则校核。
// 不变量：同一轨道上 C1 永远在 C2 西侧，车体不能互相越过；
// 共同区 [shared.lo, shared.hi] 同一时刻只能容一台；
// 靠近共同区/邻车必须保留 brakeM 制停余量；吊装包络与实际扫过路径相交才拒绝。

import {
  OPTICS,
} from './config.mjs';
import {
  normalizeInterval,
  midpoint,
  lengthOf,
  intersects,
  intersection,
  unionRanges,
} from './interval.mjs';

export const PLAN_CODES = {
  OK: 'ok',
  OFFLINE: 'device-offline',
  RAIL_BOUNDS: 'rail-bounds',
  ORDERING: 'ordering-violation',
  SHARED_OCCUPIED: 'shared-zone-occupied',
  BRAKE_MARGIN: 'brake-margin',
  LIFT_INTERFERENCE: 'lift-interference',
  WINDOW_CLOSED: 'window-closed',
  ANGLE_LIMIT: 'angle-limit',
  OCCLUSION: 'occlusion',
};

export function carOf(world, camera) {
  return world.cars[camera] ?? null;
}

/** 把移动目标（坐标或区间）解析为目标车体占路区间。 */
export function resolveTargetInterval(world, camera, target) {
  const car = carOf(world, camera);
  const length = car?.length ?? 3;
  if (Array.isArray(target) || (target && typeof target === 'object' && (target.lo != null || target.from != null))) {
    const r = normalizeInterval(target);
    if (r.hi - r.lo > 1e-9) return r; // 显式车体区间
    // 退化点：按车长以参考点居中展开。
    return { lo: r.lo - length / 2, hi: r.lo + length / 2 };
  }
  const x = Number(target);
  if (!Number.isFinite(x)) throw new RangeError(`移动目标非法: ${JSON.stringify(target)}`);
  return { lo: x - length / 2, hi: x + length / 2 };
}

/** 移动的实际扫过路径 = 当前占路与目标占路的外包络（车体经过的整段）。 */
export function sweptPath(current, target) {
  return {
    lo: Math.min(current.lo, target.lo),
    hi: Math.max(current.hi, target.hi),
  };
}

function otherCamera(camera) {
  return camera === 'C1' ? 'C2' : 'C1';
}

/**
 * 校核一次移动是否允许。返回结构化结论；allowed=false 时 reasons 非空，
 * 调用方不得下发移动命令。
 */
export function checkMove(world, camera, target, options = {}) {
  const at = options.at ?? world.simTime;
  const car = carOf(world, camera);
  const fixture = world.fixture;
  const rail = fixture.rail;
  const brakeM = fixture.railControl?.brakeM ?? 2;
  const result = {
    allowed: true,
    code: PLAN_CODES.OK,
    reasons: [],
    camera,
    at,
    current: car ? { ...car.occupied } : null,
    target: null,
    path: null,
    conflicts: [],
    warnings: [],
  };
  if (!car) {
    result.allowed = false;
    result.code = PLAN_CODES.OFFLINE;
    result.reasons.push(`未知相机 ${camera}`);
    return result;
  }
  const device = world.devices.get(car.deviceId);
  if (options.requireOnline !== false && device && !device.online && options.ignoreOnline !== true) {
    result.allowed = false;
    result.code = PLAN_CODES.OFFLINE;
    result.reasons.push(`${camera} 的摄像台 ${car.deviceId} 当前不在线（断接/重启代次未恢复）`);
    return result;
  }

  const planned = resolveTargetInterval(world, camera, target);
  result.target = planned;
  const path = sweptPath(car.occupied, planned);
  result.path = path;

  // 1) 轨道端点余量。
  if (planned.lo < rail.left - 1e-9 || planned.hi > rail.right + 1e-9) {
    result.allowed = false;
    result.code = PLAN_CODES.RAIL_BOUNDS;
    result.reasons.push(`目标占路 ${fmt(planned)} 超出轨道 [${rail.left},${rail.right}]`);
  }

  // 2) 共轨顺序：C1 恒西于 C2，不能互相越过。
  const otherId = otherCamera(camera);
  const other = carOf(world, otherId);
  if (other) {
    const oc = other.occupied;
    if (camera === 'C1') {
      if (planned.hi > oc.lo + 1e-9) {
        result.allowed = false;
        result.code = PLAN_CODES.ORDERING;
        result.conflicts.push({ type: 'ordering', with: otherId, other: { ...oc } });
        result.reasons.push(`C1 目标东缘 ${planned.hi.toFixed(2)} 越过 C2 西缘 ${oc.lo.toFixed(2)}，同轨不能互相越过`);
      }
    } else if (planned.lo < oc.hi - 1e-9) {
      result.allowed = false;
      result.code = PLAN_CODES.ORDERING;
      result.conflicts.push({ type: 'ordering', with: otherId, other: { ...oc } });
      result.reasons.push(`C2 目标西缘 ${planned.lo.toFixed(2)} 越过 C1 东缘 ${oc.hi.toFixed(2)}，同轨不能互相越过`);
    }
    // 车际制动余量（正间隙不足 brakeM 时预警/拒绝）。
    const gap = camera === 'C1' ? oc.lo - planned.hi : planned.lo - oc.hi;
    if (gap < brakeM - 1e-9 && gap >= -1e-9) {
      result.allowed = false;
      result.code = PLAN_CODES.BRAKE_MARGIN;
      result.conflicts.push({ type: 'car-gap', with: otherId, gap, required: brakeM });
      result.reasons.push(`与 ${otherId} 的车距 ${gap.toFixed(2)}m 小于制动余量 ${brakeM}m`);
    }
  }

  // 3) 共同区单占：移动后只有一台的车体与 shared 有正长度重叠。
  const shared = rail.shared;
  const moverInShared = intersects(planned, shared);
  const otherInShared = other && intersects(other.occupied, shared);
  if (moverInShared && otherInShared) {
    result.allowed = false;
    result.code = PLAN_CODES.SHARED_OCCUPIED;
    result.conflicts.push({ type: 'shared', shared: { ...shared }, other: { ...other.occupied } });
    result.reasons.push(`共同区 ${fmt(shared)} 已被 ${otherId} 占用，同区只能容一台`);
  }

  // 4) 制停边界：若本车进入共同区，另一台在区外必须保住距边界 brakeM 的制停阈值。
  if (moverInShared && other) {
    if (otherId === 'C2') {
      const threshold = shared.hi + brakeM; // 东端既有共同区阈值 = 24 + 2 = 26
      if (other.occupied.lo < threshold - 1e-9 && !otherInShared) {
        result.allowed = false;
        result.code = PLAN_CODES.BRAKE_MARGIN;
        result.reasons.push(`C2 西缘 ${other.occupied.lo.toFixed(2)} 未保住东端制停阈值 ${threshold}`);
      }
    } else {
      const threshold = shared.lo - brakeM; // 西端阈值 = 16 - 2 = 14
      if (other.occupied.hi > threshold + 1e-9 && !otherInShared) {
        result.allowed = false;
        result.code = PLAN_CODES.BRAKE_MARGIN;
        result.reasons.push(`C1 东缘 ${other.occupied.hi.toFixed(2)} 未保住西端制停阈值 ${threshold}`);
      }
    }
  }

  // 5) 吊装干涉：用实际扫过路径与吊装包络（含 clearance）求交。
  if (!options.ignoreLift) {
    for (const lift of world.activeLifts(at)) {
      const zone = normalizeInterval(lift.zone);
      const clearance = Number(lift.clearance ?? 0);
      const envelope = { lo: zone.lo - clearance, hi: zone.hi + clearance };
      const hit = intersection(path, envelope);
      if (hit) {
        result.allowed = false;
        result.code = PLAN_CODES.LIFT_INTERFERENCE;
        result.conflicts.push({
          type: 'lift', liftId: lift.id, lift: lift.note ?? lift.id,
          zone: { ...zone }, envelope, overlap: { ...hit },
        });
        result.reasons.push(`吊装 ${lift.id}（${lift.note ?? '在轨旁'}）包络 ${fmt(envelope)} 与扫过路径 ${fmt(path)} 实际相交于 ${fmt(hit)}`);
      }
    }
  }

  if (car.slip) {
    result.warnings.push(`C${camera.slice(1)} 最近滑移校正 ${car.slip.delta}m（${car.slip.marker}），扫过判定已按标杆坐标修正`);
  }
  return result;
}

/**
 * 估算某相机在当前车位与云台可达范围内，能否对目标段造成可定位取像。
 * 只做几何/遮挡可行性判断，不执行命令。
 */
export function captureFeasibility(world, camera, targetRange, options = {}) {
  const at = options.at ?? world.simTime;
  const target = normalizeInterval(targetRange);
  const car = carOf(world, camera);
  const out = { camera, target: { ...target }, feasible: false, kind: null, reasons: [], requiredAngle: null, projection: null, occlusion: null };
  if (!car) {
    out.reasons.push('相机不存在');
    return out;
  }
  const ref = car.reference ?? midpoint(car.occupied);
  const targetCenter = midpoint(target);
  const requiredAngle = (targetCenter - ref) / OPTICS.angleGainMPerDeg;
  out.requiredAngle = Number(requiredAngle.toFixed(1));
  const angleLimit = options.angleLimitDeg ?? 60;
  if (Math.abs(requiredAngle) > angleLimit) {
    out.reasons.push(`当前车位 ${ref.toFixed(1)} 到目标中心 ${targetCenter.toFixed(1)} 需云台角 ${requiredAngle.toFixed(1)}°，超出 ±${angleLimit}°`);
  }
  // 用可用云台角（优先实际角，否则需求角）投影出覆盖跨度。
  const aimAngle = Math.abs(requiredAngle) <= angleLimit ? requiredAngle : Math.sign(requiredAngle) * angleLimit;
  const center = ref + OPTICS.angleGainMPerDeg * aimAngle;
  const half = 3;
  const projected = { lo: center - half, hi: center + half };
  out.projection = { ref, aimAngle: Number(aimAngle.toFixed(1)), center: Number(center.toFixed(2)), span: projected };
  if (!intersects(projected, target)) {
    out.reasons.push(`当前车位投影 ${fmt(projected)} 不能覆盖目标 ${fmt(target)}`);
  }
  const occ = world.occlusionAt(target, at);
  out.occlusion = occ.state;
  if (occ.state === 'covered') {
    out.reasons.push(`目标在 t=${at} 被挡板/遮挡物覆盖（${occ.hits.map((h) => h.status).join(',')}）`);
  }
  const geometryOk = Math.abs(requiredAngle) <= angleLimit && intersects(projected, target);
  const losOk = occ.state !== 'covered';
  if (geometryOk && losOk) {
    out.feasible = true;
    out.kind = 'aim-now';
  } else if (geometryOk && occ.state === 'unknown') {
    out.feasible = true;
    out.kind = 'aim-now-unverified-los';
  }
  return out;
}

/** 为缺口挑选补拍相机：优先当前即可转向取像的相机，其次需要移动的相机。 */
export function chooseSupplementCamera(world, gapRange, { excludeCamera = null, at } = {}) {
  const candidates = ['C1', 'C2'].map((camera) => {
    const feas = captureFeasibility(world, camera, gapRange, { at });
    const moveCheck = feas.feasible ? null : checkMove(world, camera, suggestMoveTarget(world, camera, gapRange), { at });
    return { camera, feas, moveCheck };
  });
  const immediate = candidates.filter((c) => c.feas.feasible && c.camera !== excludeCamera);
  if (immediate.length) {
    // 若被排除的相机也能拍，优先选另一台（同轨另一台补拍/独立视证）。
    immediate.sort((a, b) => Number(b.camera === excludeCamera) - Number(a.camera === excludeCamera));
    return { recommended: immediate[0].camera, mode: 'aim-now', candidates };
  }
  const movable = candidates.filter((c) => c.moveCheck?.allowed);
  if (movable.length) {
    return { recommended: movable[0].camera, mode: 'move-capture', candidates, moveTarget: suggestMoveTarget(world, movable[0].camera, gapRange) };
  }
  return { recommended: null, mode: 'none', candidates };
}

/** 给出让相机投影中心对准缺口中心所需的车体参考目标。 */
export function suggestMoveTarget(world, camera, gapRange) {
  const gap = normalizeInterval(gapRange);
  const car = carOf(world, camera);
  // 让车位参考点落到缺口中心附近，并预留 K*典型角 的前向偏移：目标参考 ≈ 缺口中心。
  return midpoint(gap);
}

export function fmt(r) {
  return `[${Number(r.lo.toFixed(2))},${Number(r.hi.toFixed(2))}]`;
}

export function pathLength(ranges) {
  return unionRanges(ranges).reduce((s, r) => s + lengthOf(r), 0);
}
