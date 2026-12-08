// 本地坐标模拟的参数与基准柱 Survey。
// fixtures/station.json 给出轨道、资产、窗口、请求与设备端口模式；
// 这里补充基准柱坐标和光学位姿校核常量，全部是合成资料，不接真实硬件。

import { readFile } from 'node:fs/promises';
import { normalizeInterval } from './interval.mjs';

export const HOST = '127.0.0.1';

// 设备名 -> 相机/老新能力。fixture.devices 的顺序与 docs/device.md 对应。
export const CAMERA_BY_DEVICE = {
  'rail-old': { camera: 'C1', generation: 'old', label: '老台 C1（仅端点实到标记）' },
  'rail-new': { camera: 'C2', generation: 'new', label: '新台 C2（位置区间/实际朝向/连续帧）' },
};

export const DEVICE_BY_CAMERA = Object.fromEntries(
  Object.entries(CAMERA_BY_DEVICE).map(([device, info]) => [info.camera, device]),
);

/**
 * 基准柱（标杆）坐标表。坐标约定与 fixture 首批 pose 自洽：
 * - west=9   ：C1 初始区间 [9,15] 的西缘对齐西端柱；
 * - midwest=16：共同区 [16,24] 西界柱，C1 在 t=28 的端点标记就是 [16,16]；
 * - mideast=24：共同区东界柱；
 * - east=29  ：C2 初始区间 [26,29] 的东缘对齐东端柱；
 * - central=20：中央窗口 [18,22] 中心柱，用于 C1 进入中央后的端点复核。
 * align 表示该标记对齐车体的哪个参考边，老台退化位置报告据此还原占路区间。
 */
export const MARKERS = {
  west: { x: 9, align: 'lo', label: '西端基准柱' },
  midwest: { x: 16, align: 'leading-east', label: '共同区西界基准柱' },
  mideast: { x: 24, align: 'point', label: '共同区东界基准柱' },
  central: { x: 20, align: 'point', label: '中央窗口基准柱' },
  east: { x: 29, align: 'hi', label: '东端基准柱' },
};

// 光学位姿一致性模型（本地标定常数）：
// 报告 range 的中心应等于 车位中心 + K * 实际云台角（度，向东为正）。
// K 用 fixture 中唯一完整 cover 标定：C2 车位中心 27.5、angle 22、range 中心 31 -> K≈0.159。
export const OPTICS = {
  angleGainMPerDeg: 0.16,
  centerToleranceM: 2.5, // range 中心与位姿投影的允许偏差
  halfMinM: 1.2,
  halfMaxM: 6.0,
  markerToleranceM: 1.0, // 标记坐标与报告位置的允许偏差
  slipWarnM: 0.35, // 超过即记录滑移校正
  sweepToleranceM: 0.6, // 扫过段覆盖端点容差
  sweepMaxGapM: 1.2, // 连续帧之间允许的最大空洞
  cellStepM: 1,
  safetyGapM: 0, // 车与车之间的最小正间隙（制动余量另按 brakeM 校验）
};

export const DEFAULT_DATA_DIR = 'data/console';

export async function loadFixture(path = new URL('../fixtures/station.json', import.meta.url)) {
  const text = typeof path === 'string' ? await readFile(path, 'utf8') : await readFile(path, 'utf8');
  return parseFixture(JSON.parse(text));
}

export function parseFixture(raw) {
  const p = raw.parameters ?? {};
  const rail = {
    left: p.rail?.left ?? 0,
    right: p.rail?.right ?? 45,
    shared: normalizeInterval(p.rail?.shared ?? [16, 24]),
    cars: Object.fromEntries(Object.entries(p.rail?.cars ?? {}).map(([id, v]) => [id, normalizeInterval(v)])),
  };
  const assets = Object.fromEntries(
    Object.entries(p.assets ?? {}).map(([id, v]) => [id, { id, from: v.from, to: v.to, ...normalizeInterval([v.from, v.to]) }]),
  );
  const window_ = p.window ?? {};
  const requests = p.requests ?? {};
  const railControl = p.railControl ?? { brakeM: 2, retreatM: 5, dwellAtMiddle: 2 };
  const devices = (raw.devices ?? []).map(([id, mode, boot]) => ({ id, mode, boot }));
  const events = raw.events ?? [];
  return {
    raw,
    rail,
    assets,
    window: {
      open: window_.open ?? 16,
      close: window_.close ?? 41,
      centralTravel: window_.centralTravel ?? 16,
      eastTrial: window_.eastTrial ?? 17,
    },
    prior: p.prior ?? null,
    requests: {
      central: requests.central ? { id: 'central', ...requests.central, area: normalizeInterval(requests.central.area) } : null,
      east: requests.east ? {
        id: 'east',
        prefer: requests.east.prefer,
        latest: requests.east.latest,
        independent: normalizeInterval(requests.east.independent),
      } : null,
    },
    railControl,
    devices,
    events,
  };
}

/** 由 fixture 初始化每台相机的车体几何与初始占路（来自 rail.cars）。 */
export function initialCarStates(fixture) {
  const cars = {};
  for (const [camera, deviceId] of Object.entries(DEVICE_BY_CAMERA)) {
    const body = fixture.rail.cars[camera];
    if (!body) continue;
    const info = CAMERA_BY_DEVICE[deviceId];
    cars[camera] = {
      camera,
      deviceId,
      generation: info.generation,
      length: body.hi - body.lo,
      // 已知完整区间时，传感器区间就是车体占路；否则退化为中心点。
      occupied: { ...body },
      sensorInterval: { ...body },
      reference: mid(body),
      source: 'fixture-car',
      boot: fixture.devices.find((d) => d.id === deviceId)?.boot ?? null,
      online: false,
      lastSeq: 0,
      lastBoot: fixture.devices.find((d) => d.id === deviceId)?.boot ?? null,
      slip: null,
      marker: null,
      reports: [],
    };
  }
  return cars;
}

function mid(r) {
  return (r.lo + r.hi) / 2;
}
