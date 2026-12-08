import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseFixture } from '../src/config.mjs';
import { World } from '../src/world.mjs';
import { evaluateCover, analyzeRequest } from '../src/coverage.mjs';
import { checkMove, captureFeasibility } from '../src/planner.mjs';
import { verifySweep } from '../src/sweep.mjs';
import {
  normalizeInterval,
  normalizeIntervalList,
  subtractRanges,
  gridCells,
  cellsToRuns,
  unionRanges,
} from '../src/interval.mjs';

const fixtureRaw = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const fixture = parseFixture(fixtureRaw);

let seq = 0;
function envelope(device, kind, body, at = 28, boot) {
  seq += 1;
  const defaultBoot = { 'rail-old': 5, 'rail-new': 10, floor: 7, inspector: 9 }[device] ?? 1;
  return { at, device, boot: boot ?? defaultBoot, position: seq, kind, body };
}

function connectedWorld() {
  const world = new World(fixture);
  for (const id of fixture.devices.map((d) => d.id)) world.markDevice(id, { online: true });
  return world;
}

test('区间工具：端点对/区间列表/挖盲/网格去重', () => {
  assert.deepEqual(normalizeInterval([31, 32]), { lo: 31, hi: 32 });
  assert.deepEqual(normalizeInterval([32, 31]), { lo: 31, hi: 32 });
  assert.deepEqual(normalizeIntervalList([31, 32]), [{ lo: 31, hi: 32 }]);
  assert.deepEqual(normalizeIntervalList([[1, 2], [4, 5]]), [{ lo: 1, hi: 2 }, { lo: 4, hi: 5 }]);
  const remaining = subtractRanges([28, 34], [[31, 32]]);
  assert.deepEqual(remaining, [{ lo: 28, hi: 31 }, { lo: 32, hi: 34 }]);
  const cells = gridCells([28, 34], 1).map((c) => c.i);
  assert.deepEqual(cells, [28, 29, 30, 31, 32, 33]);
  assert.deepEqual(cellsToRuns([28, 29, 30, 32, 33], 1), [{ lo: 28, hi: 31 }, { lo: 32, hi: 34 }]);
  // 重复同一面影像的区间并集不增加面积。
  const merged = unionRanges([[28, 34], [28, 34], [29, 33]]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].hi - merged[0].lo, 6);
});

test('位置融合：老台端点标记按基准柱还原占路并记录滑移', () => {
  const world = connectedWorld();
  world.applyEnvelope(envelope('rail-old', 'pose', {
    camera: 'C1', boot: 5, rail: 'lower', position: [16, 16], angle: 14, seenMarker: 'midwest',
  }));
  const c1 = world.cars.C1;
  assert.equal(c1.source, 'marker-fix');
  assert.deepEqual(c1.occupied, { lo: 10, hi: 16 }); // 车长 6，前缘对齐共同区西界柱
  assert.equal(c1.reference, 16);

  // 滑移：报告点偏离标杆 0.4m，被记录并以标杆坐标校正。
  world.applyEnvelope(envelope('rail-old', 'pose', {
    camera: 'C1', boot: 5, rail: 'lower', position: [16.4, 16.4], angle: 15, seenMarker: 'midwest',
  }, 29));
  assert.ok(c1.slip && Math.abs(c1.slip.delta - 0.4) < 1e-9);
  assert.equal(c1.reference, 16);
});

test('移动校核：顺序不可越过、共同区单占、制动阈值、轨道边界', () => {
  const world = connectedWorld();
  // 初始 C1 [9,15]、C2 [26,29]。
  let r = checkMove(world, 'C1', 20); // 车长 6 -> [17,23]
  assert.equal(r.allowed, true, r.reasons.join(';'));
  assert.deepEqual(r.target, { lo: 17, hi: 23 });
  assert.deepEqual(r.path, { lo: 9, hi: 23 });

  // C2 向西越过 C1 -> 顺序拒绝。
  r = checkMove(world, 'C2', [10, 13]);
  assert.equal(r.allowed, false);
  assert.equal(r.code, 'ordering-violation');

  // C1 已在共同区内 [17,23] 时，C2 再进共同区 -> 单占拒绝。
  world.cars.C1.occupied = { lo: 17, hi: 23 };
  r = checkMove(world, 'C2', [23, 26]);
  assert.equal(r.allowed, false);
  assert.ok(r.reasons.some((x) => x.includes('共同区')));

  // 东端既有阈值被破坏（C2 西缘 < 24+2=26）且 C1 进共同区 -> 制动余量拒绝。
  const world2 = connectedWorld();
  world2.cars.C2.occupied = { lo: 25, hi: 28 };
  r = checkMove(world2, 'C1', 20);
  assert.equal(r.allowed, false);
  assert.ok(r.reasons.some((x) => x.includes('制停阈值')));

  // 超出轨道端点。
  r = checkMove(world, 'C2', [44, 48]);
  assert.equal(r.allowed, false);
  assert.equal(r.code, 'rail-bounds');
});

test('移动校核：吊装包络只在与实际扫过路径相交时拒绝', () => {
  const world = connectedWorld();
  world.applyEnvelope(envelope('floor', 'lift', {
    id: 'LIFT-1', zone: [19, 25], clearance: 1, from: 28, to: 36, status: 'active',
  }, 28));
  const blocked = checkMove(world, 'C1', 20, { at: 28 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'lift-interference');
  assert.deepEqual(blocked.conflicts[0].overlap, { lo: 18, hi: 23 });

  // 时间窗之外（吊装已通过）-> 允许。
  const ok = checkMove(world, 'C1', 20, { at: 37 });
  assert.equal(ok.allowed, true, ok.reasons.join(';'));

  // 吊装包络远离路径 -> 不干涉。
  const world3 = connectedWorld();
  world3.applyEnvelope(envelope('floor', 'lift', { id: 'LIFT-2', zone: [40, 44], clearance: 1, from: 0, to: 99 }, 28));
  assert.equal(checkMove(world3, 'C1', 20, { at: 28 }).allowed, true);
});

test('cover 校验：range 不是面积；blind/遮挡/几何/去重', () => {
  const world = connectedWorld();
  world.applyEnvelope(envelope('rail-new', 'pose', {
    camera: 'C2', boot: 10, rail: 'lower', position: [26, 29], angle: 22, seenMarker: 'east',
  }, 5, 10));
  const coverEnv = envelope('rail-new', 'cover', {
    asset: 'ductB', camera: 'C2', position: [26, 29], angle: 22,
    range: [28, 34], blind: [31, 32], image: 'AAUHCQ==',
  }, 20, 10);
  const ev = evaluateCover(world, coverEnv);
  assert.equal(ev.geometryValid, true);
  assert.deepEqual(ev.provenRuns, [{ lo: 28, hi: 31 }, { lo: 32, hi: 34 }]);
  assert.equal(ev.provenLength, 5);
  assert.deepEqual(ev.blindRuns, [{ lo: 31, hi: 32 }]);

  // 入账 claim 后，东端请求只剩 blind 单元需要补拍，推荐同轨 C2 变角。
  for (const cell of ev.provenCells) {
    world.addClaim({ assetId: 'ductB', cell, face: 'cap', evidenceId: 'EV-1', camera: 'C2' });
  }
  const analysis = analyzeRequest(world, { id: 'east', area: [28, 34], latest: 47 }, 28);
  const statuses = analysis.runs.map((r) => [r.interval, r.status]);
  assert.deepEqual(statuses, [
    [{ lo: 28, hi: 31 }, 'verified'],
    [{ lo: 31, hi: 32 }, 'supplement-camera'],
    [{ lo: 32, hi: 34 }, 'verified'],
  ]);
  const gap = analysis.runs[1];
  assert.equal(gap.action.camera, 'C2');
  assert.equal(gap.action.kind, 'capture');

  // 第二张像补上 31 单元；重复单元不新增面积。
  const ev2 = evaluateCover(world, envelope('rail-new', 'cover', {
    asset: 'ductB', camera: 'C2', position: [26, 29], angle: 26, range: [30, 33], blind: [], image: 'AAAA',
  }, 24, 10));
  for (const cell of ev2.provenCells) {
    world.addClaim({ assetId: 'ductB', cell, face: 'cap', evidenceId: 'EV-2', camera: 'C2' });
  }
  const full = analyzeRequest(world, { id: 'east', area: [28, 34] }, 24);
  assert.equal(full.stats.verifiedLength, 6);
  assert.equal(full.runs.length, 1);
});

test('cover 校验：取像时刻处于 covered 遮挡窗口的单元不计实证', () => {
  const world = connectedWorld();
  world.applyEnvelope(envelope('floor', 'mask', {
    corridor: 'lower', region: [18, 22], status: 'covered', from: 0, to: 16,
  }, 8, 7));
  const ev = evaluateCover(world, envelope('rail-old', 'cover', {
    asset: 'ductA', camera: 'C1', position: [16, 16], angle: 25, range: [18, 22], blind: [], image: 'AA==',
  }, 10, 5));
  assert.ok(ev.cells.every((c) => c.state === 'occluded' || c.state === 'geometry-invalid'));
  assert.equal(ev.provenLength, 0);
});

test('请求台账：截止时间过后的段移交下一班；无可行来源挂现场确认', () => {
  const world = connectedWorld();
  const req = { id: 'late', area: [34, 35], cutoff: 40 };
  const a = analyzeRequest(world, { ...req, analyzeAt: 44 });
  assert.equal(a.windowClosed, true);
  assert.equal(a.runs[0].status, 'handoff-next-shift');

  // 两台相机在当前车位与合法移动范围内都够不到的轨道最东端 -> 现场确认。
  const far = analyzeRequest(world, { id: 'far', area: [44, 45] }, 0);
  assert.equal(far.runs[0].status, 'field-confirm');
});

test('取像可行性：云台角限制与遮挡状态', () => {
  const world = connectedWorld(); // C1 [9,15] ref12, C2 [26,29] ref27.5
  const near = captureFeasibility(world, 'C2', [31, 32], { at: 28 });
  assert.equal(near.feasible, true);
  const far = captureFeasibility(world, 'C1', [42, 44], { at: 28 });
  assert.equal(far.feasible, false);
  assert.ok(far.reasons.some((x) => x.includes('云台角')));
});

test('扫过校验：老台双端点标记=marker-boundary；新台连续帧=swept/high', () => {
  const oldWorld = connectedWorld();
  oldWorld.applyEnvelope(envelope('rail-old', 'pose', {
    camera: 'C1', position: [16, 16], angle: 14, seenMarker: 'midwest',
  }, 28));
  const oldMove = {
    id: 'MV-OLD', camera: 'C1', simAt: 28,
    from: { lo: 10, hi: 16 }, target: { lo: 17, hi: 23 },
    fromRef: 16, targetRef: 20,
    fromMarker: { x: 16, marker: 'midwest' },
    reportCountAtStart: oldWorld.cars.C1.reports.length,
  };
  oldWorld.applyEnvelope(envelope('rail-old', 'pose', {
    camera: 'C1', position: [20, 20], angle: 16, seenMarker: 'central',
  }, 38));
  const verdictOld = verifySweep(oldWorld, oldMove);
  assert.equal(verdictOld.status, 'marker-boundary');
  assert.equal(verdictOld.confidence, 'endpoint');
  assert.ok(verdictOld.hasStartMarker && verdictOld.hasEndMarker);

  const newWorld = connectedWorld();
  newWorld.applyEnvelope(envelope('rail-new', 'pose', {
    camera: 'C2', position: [26, 29], angle: 22, seenMarker: 'east',
  }, 5, 10));
  const newMove = {
    id: 'MV-NEW', camera: 'C2', simAt: 30,
    from: { lo: 26, hi: 29 }, target: { lo: 25, hi: 28 },
    fromRef: 27.5, targetRef: 26.5,
    fromMarker: { x: 29, marker: 'east' },
    reportCountAtStart: newWorld.cars.C2.reports.length,
  };
  // 连续帧记录车体区间逐步西移，并集覆盖必要段 [26.5,27.5]。
  for (const [at, interval] of [[31, [27, 30]], [32, [26, 29]], [33, [25, 28]]]) {
    newWorld.applyEnvelope(envelope('rail-new', 'pose', {
      camera: 'C2', boot: 10, position: interval, angle: 24, seenMarker: null, frame: 'continuous',
    }, at, 10));
  }
  const verdictNew = verifySweep(newWorld, newMove);
  assert.equal(verdictNew.status, 'swept');
  assert.equal(verdictNew.confidence, 'high');
  assert.equal(verdictNew.continuousFrames, 3);
});
