#!/usr/bin/env node
// 完整剧情演练：只用合成图块与本地坐标，真实走网络协议驱动台架替身。
// 覆盖题面全部关键能力：
//   新请求台账（已实证/另一台补拍/下一班/现场确认）、两种相机车位能力差异、
//   基准柱+视角+滑移+遮挡校核、同面去重、证据落盘（图/模式/原因）、
//   吊装干涉拒动但接收不中断、移动确认→重连→扫过校验、两张维修单与东端独立复检、
//   挡板短时窗口与共同区单占/制动阈值、两个观察员真实调用收图、
//   旧端断接恢复+重启代次+换新线槽后的范围重算与血缘追踪。

import { readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { start } from './bench.mjs';
import { parseFixture } from '../src/config.mjs';
import { MaintenanceConsole } from '../src/console.mjs';
import { FieldObserver } from '../src/observer.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tile(...bytes) {
  return Buffer.from(bytes).toString('base64');
}

const TILES = {
  eastRecheck: tile(0, 4, 8, 12, 16, 20),
  west: tile(2, 6, 10, 14, 18, 22),
  liftPeriodFrame: tile(9, 9, 12, 12, 15, 15),
  liftPeriodCover: tile(1, 2, 3, 4, 5, 6),
  central: tile(1, 3, 5, 7, 9, 11, 13, 15),
  newDuct: tile(3, 5, 7, 9, 11, 13, 15, 17, 19, 21),
};

export async function runDemo({ dataDir = new URL('../data/demo', import.meta.url).pathname, verbose = true } = {}) {
  const checks = [];
  const lines = [];
  const log = (msg) => {
    lines.push(msg);
    if (verbose) console.log(msg);
  };
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: Boolean(cond), detail });
    log(`${cond ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const waitUntil = async (predicate, timeout = 4000, label = 'condition') => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await sleep(20);
    }
    throw new Error(`等待超时: ${label}`);
  };

  await rm(dataDir, { recursive: true, force: true });
  const fixture = parseFixture(JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8')));
  const bench = await start(fixture.raw);
  const cons = await new MaintenanceConsole({ fixture, addresses: bench.addresses, dataDir }).start();
  const obsWest = await new FieldObserver({ name: '西台观察员', addresses: bench.addresses, fixture }).connectCameras();
  const obsEast = await new FieldObserver({ name: '东台观察员', addresses: bench.addresses, fixture }).connectCameras();
  const observerCovers = (obs) => obs.received.filter((r) => r.env.kind === 'cover').length;

  try {
    log('════════ 0. 台架启动：4 个替身（line/binary/udp/binary）+ 控制器，两处观察员上线 ════════');
    check('维修台连接全部设备', cons.links.size === 4, `links=${cons.links.size}`);
    check('两处观察员各自连上两台相机', obsWest.links.size === 2 && obsEast.links.size === 2);

    log('\n──────── 1. 推进模拟时钟到 t=28，载入首批 pose/mask/reserve/cover 来件 ────────');
    await cons.advance(28);
    await waitUntil(() => cons.world.evidences.length >= 1, 4000, 'fixture C2 cover 入账');
    await cons.settle();
    const c1 = cons.world.cars.C1;
    const c2 = cons.world.cars.C2;
    check('老台 C1 经 midwest 基准柱校正，占路还原为 [10,16]（不是按趟数同步）',
      c1.marker?.name === 'midwest' && c1.occupied.lo === 10 && c1.occupied.hi === 16,
      JSON.stringify(c1.occupied));
    check('新台 C2 报告位置区间 [26,29] 与实际角 22°', c2.occupied.lo === 26 && c2.occupied.hi === 29 && c2.angle === 22);
    const evEast0 = cons.world.evidences.find((e) => e.camera === 'C2');
    check('t=20 的 C2 cover 已保存为证据（图块/模式 binary/原因）', Boolean(evEast0), evEast0?.id);
    check('range [28,34] 减明报 blind[31,32] 后只计 [28,31]+[32,34] 两段共 5m',
      evEast0.validation.provenLength === 5 &&
      JSON.stringify(evEast0.validation.provenRuns) === JSON.stringify([{ lo: 28, hi: 31 }, { lo: 32, hi: 34 }]),
      JSON.stringify(evEast0.validation.provenRuns));
    check('证据经独立 history 读回关联且 found', evEast0.readback.found === true && evEast0.readback.gap === false);
    check('两处观察员都真实收到了 t=20 的合成影像推送', observerCovers(obsWest) >= 1 && observerCovers(obsEast) >= 1,
      `west=${observerCovers(obsWest)} east=${observerCovers(obsEast)}`);
    const obsHistory = await obsWest.history('C2', { after: 0 });
    check('观察员可直接调用摄像台 history', Array.isArray(obsHistory.events) && obsHistory.events.some((e) => e.kind === 'cover'));

    log('\n──────── 2. 下新观察请求：西端局部 / 中央窗口 / 东端独立区间；开两张维修单 ────────');
    cons.createRequest({ id: 'west', title: '西端独立区间先交检视', area: [10, 16] });
    cons.createRequest({ id: 'central', title: '中央挡板临时窗口 [18,22]', area: [18, 22], cutoff: 41 });
    cons.createRequest({ id: 'east', title: '东端 [28,34] 复检', area: [28, 34], latest: 47, prefer: 32, independent: [28, 34] });
    cons.createRequest({ id: 'east-tail', title: '东端尾部 [34,35]', area: [34, 35], cutoff: 40 });
    const orderW = cons.createOrder({ id: 'WO-WEST-01', side: 'west', title: '西端现地维护单：接受先交检视到的区间' });
    const orderE = cons.createOrder({ id: 'WO-EAST-02', side: 'east', title: '东端现地维护单：持东端窗口独立复检' });
    const rcEast = cons.startRecheck({ orderId: orderE.id, requestId: 'east', area: [28, 34], zone: 'eastOuter' });
    check('东端维修单拿到 inspector 发来的 held 窗口 E [9,40]', rcEast.window?.phase === 'held' && rcEast.window.begin === 9 && rcEast.window.end === 40,
      JSON.stringify(rcEast.window));

    log('\n──────── 3. 东端凭 held 窗口做独立复检：C2 变角补拍 blind[31,32] ────────');
    const capEast = cons.capture({ camera: 'C2', reason: '东端窗口独立复检：变角补拍原 blind[31,32] 支架底面', requestId: 'east', observerId: 'maintenance-desk' });
    await sleep(120);
    await cons.inject('rail-new', 'cover', {
      asset: 'ductB', camera: 'C2', position: [26, 29], angle: 26, range: [30, 33], blind: [], image: TILES.eastRecheck,
    });
    const evEast2 = await capEast;
    cons.attachRecheckEvidence(rcEast.id, evEast2.id);
    check('复检新像补上原盲区单元 31（[31,32]），重叠单元按同面去重',
      evEast2.validation.newCells.includes(31) && evEast2.validation.duplicateCells.includes(30) && evEast2.validation.duplicateCells.includes(32),
      `new=${JSON.stringify(evEast2.validation.newCells)} dup=${JSON.stringify(evEast2.validation.duplicateCells)}`);
    const eastAnalysis = cons.analysis('east');
    check('东端请求 [28,34] 现全部可定位实证（并集 6m，非两次影像相加）',
      eastAnalysis.stats.verifiedLength === 6 && eastAnalysis.runs.length === 1 && eastAnalysis.runs[0].status === 'verified',
      `verified=${eastAnalysis.stats.verifiedLength} runs=${eastAnalysis.runs.length}`);
    check('复检会话记录独立视证与读回', rcEast.status === 'done' && rcEast.result.readback.found === true);

    log('\n──────── 4. 西端独立区间：C1 向西转向取像，维修单接受已交区间 ────────');
    const capWest = cons.capture({ camera: 'C1', reason: '方案B先行：C1 在独立西端 [10,16] 交局部', requestId: 'west' });
    await sleep(120);
    await cons.inject('rail-old', 'cover', {
      asset: 'ductA', camera: 'C1', position: [16, 16], angle: -18, range: [10, 16], blind: [], image: TILES.west,
    });
    const evWest = await capWest;
    const westAnalysis = cons.analysis('west');
    check('西端 [10,16] 由老台 C1 可定位取像并实证', westAnalysis.stats.verifiedLength === 6, JSON.stringify(westAnalysis.runs.map((r) => [r.interval, r.status])));
    const deliveryW = await cons.acceptDelivery(orderW.id, {
      evidenceIds: [evWest.id], requestId: 'west', by: 'west-desk-observer',
      note: '维修单接受先交检视到的西端区间 [10,16]',
    });
    check('西端维修单签收区间、证据、设备模式(line)与原因',
      JSON.stringify(deliveryW.intervals) === JSON.stringify([{ lo: 10, hi: 16 }]) &&
      deliveryW.deviceModes.includes('line') && deliveryW.reasons[0]?.reason.includes('方案B'),
      deliveryW.id);
    const imgCheck = await cons.store.verifyImage(evWest);
    check('已交图块落盘且 sha256 复核一致', imgCheck.ok === true && imgCheck.bytes === 6);

    log('\n──────── 5. 同一中央请求的 A/B 继续办理策略（可见面/占路/独立视证） ────────');
    const strategy = cons.strategyOptions('central');
    check('策略给出 A（C1 进中央）与 B（保东阈值、西端先行）两条路径',
      strategy.optionA.move.check && strategy.optionB.immediateCapture.length >= 0);
    const centralPlan0 = cons.plan('central');
    const centralGap = centralPlan0.buckets.field.concat(centralPlan0.buckets.supplement);
    check('中央未证段被明确列出且不影响已实证的东/西外侧',
      centralGap.some((r) => r.interval.lo === 18 && r.interval.hi === 22) &&
      cons.report().requests.find((r) => r.id === 'east').provenByPhysicalCameras.length >= 1);
    check('continuation 始终 canContinue，不把中心不确定与已实证外侧一并停掉',
      centralPlan0.continuation.canContinue === true && centralPlan0.continuation.immediateCapture.length >= 1);

    log('\n──────── 6. 吊装在轨旁经过：拒绝实际干涉的 C1 移动；独立视角接收不中断 ────────');
    await cons.inject('floor', 'lift', {
      id: 'LIFT-1', type: 'lift', corridor: 'lower', zone: [19, 25], clearance: 1,
      from: 28, to: 36, status: 'active', note: '吊装构件临时在轨旁经过',
    });
    await waitUntil(() => cons.world.activeLifts(28).length === 1, 3000, '吊装来件入账');
    const blockedMove = await cons.move({ camera: 'C1', target: 20, reason: '方案A：C1 向中央移动找旧盲区', requestId: 'central' });
    check('与吊装包络实际相交的移动被拒绝（不发移动命令）',
      blockedMove.rejected === true && blockedMove.check.code === 'lift-interference' &&
      blockedMove.check.conflicts[0].overlap.lo >= 17 && blockedMove.check.conflicts[0].overlap.hi <= 24,
      JSON.stringify(blockedMove.check.conflicts[0]?.overlap));
    const reqsDuringLift = await cons.controllerRequests();
    check('拒绝的移动没有到达任何摄像台（requests 中无该 move）',
      !reqsDuringLift.requests.some((r) => r.command?.op === 'move' && r.command?.reason?.includes('方案A')));
    // 吊装期间继续独立接收：新台连续帧 + 一张重复面影像（应去重）。
    const posesBefore = cons.world.cars.C2.reports.length;
    await cons.inject('rail-new', 'pose', {
      camera: 'C2', boot: 10, rail: 'lower', position: [26, 29], angle: 23, seenMarker: 'east', frame: 'continuous',
    });
    await sleep(150);
    const evDuringLift = await (async () => {
      const before = cons.world.evidences.length;
      await cons.inject('rail-new', 'cover', { asset: 'ductB', camera: 'C2', position: [26, 29], angle: 23, range: [28, 33], blind: [], image: TILES.liftPeriodCover });
      await waitUntil(() => cons.world.evidences.length >= before + 1, 3000, '吊装期 cover');
      await cons.settle();
      return cons.world.evidences[cons.world.evidences.length - 1];
    })();
    check('吊装拒绝移动期间，C2 连续帧与影像仍被独立接收保存',
      cons.world.cars.C2.reports.length === posesBefore + 1 && evDuringLift && observerCovers(obsEast) >= 3);
    check('重复同一面影像不凑面积：吊装期 cover 单元全部判重',
      evDuringLift.validation.newCells.length === 0 && evDuringLift.validation.duplicateCells.length >= 5,
      `new=${JSON.stringify(evDuringLift.validation.newCells)} dup=${evDuringLift.validation.duplicateCells.length}`);

    log('\n──────── 7. 吊装窗口结束 → 执行方案 A；断接/确认/重连/扫过校验 ────────');
    await cons.advance(37); // 超过吊装 to=36；中央挡板可见窗口到 41 仍有效
    const goMove = await cons.move({ camera: 'C1', target: 20, reason: '吊装已过，执行方案A进入中央', requestId: 'central' });
    check('吊装消失后 C1 中央移动通过占路/共同区/制动校核并下发',
      goMove.ok === true && goMove.move.status === 'acknowledged' &&
      goMove.check.path.lo === 10 && goMove.check.path.hi === 23,
      `status=${goMove.move.status} path=${JSON.stringify(goMove.check.path)}`);
    check('C2 始终保住东端阈值 [26,29] 未被方案 A 扰动', c2.occupied.lo === 26 && c2.occupied.hi === 29);

    // 模拟移动中旧端断接：到达中央柱的标记与移动确认先进入设备日志但推不到控制台。
    await cons.isolate('rail-old');
    await sleep(60);
    await cons.inject('rail-old', 'pose', {
      camera: 'C1', boot: 5, rail: 'lower', position: [20, 20], angle: 16, seenMarker: 'central',
    });
    await cons.inject('rail-old', 'move-confirm', { moveId: goMove.move.id, camera: 'C1', status: 'arrived' });
    await cons.connectDevice('rail-old');
    // 台架断接会关闭该设备的全部 peer；两处观察员用各自连接重新接触。
    await Promise.all([obsWest.reconnectCamera('C1'), obsEast.reconnectCamera('C1')]);
    const verifiedMove = await cons.confirmMove(goMove.move.id);
    check('收到移动确认后重连并读回断线期间记录', Boolean(verifiedMove.reconnect?.history?.events?.length >= 2),
      `events=${verifiedMove.reconnect?.history?.events?.length}`);
    check('老台仅端点标记也能证明必要段 [16,20] 两端基准柱到达（marker-boundary）',
      verifiedMove.verdict.status === 'marker-boundary' && verifiedMove.verdict.hasStartMarker && verifiedMove.verdict.hasEndMarker,
      verifiedMove.verdict.detail);

    const capCentral = cons.capture({ camera: 'C1', reason: 'C1 到达中央柱后对 [18,22] 取像（方案A取证）', requestId: 'central', observerId: 'maintenance-desk' });
    await sleep(120);
    await cons.inject('rail-old', 'cover', {
      asset: 'ductA', camera: 'C1', position: [17, 23], angle: 12, range: [18, 22], blind: [], image: TILES.central,
    });
    const evCentral = await capCentral;
    const centralAfter = cons.analysis('central');
    check('中央 [18,22] 由同轨另一台 C1 补拍实证（几何/遮挡/读回通过）',
      centralAfter.stats.verifiedLength === 4 && evCentral.validation.provenLength === 4,
      JSON.stringify(evCentral.validation.provenRuns));
    const centralPlanAfter = cons.plan('central');
    check('中央请求办理闭环：无未决 gap，全部证据-backed',
      centralPlanAfter.buckets.field.length === 0 && centralPlanAfter.buckets.supplement.length === 0 &&
      centralPlanAfter.buckets.verified.length === 1);

    log('\n──────── 8. 东端尾部截止已过 → 生成下一班任务 ────────');
    await cons.advance(44);
    const tailTasks = cons.handoffFromAnalysis('east-tail');
    check('截止 40 已过的 [34,35] 被移交给下一班并带原因/动作',
      tailTasks.length === 1 && tailTasks[0].interval.lo === 34 && tailTasks[0].status === 'handed-off' &&
      tailTasks[0].reason.includes('截止'), JSON.stringify(tailTasks[0]?.interval));

    log('\n──────── 9. 旧端实际恢复（重启代次）+ 更换新线槽 → 按新姿态/图像重算并保留血缘 ────────');
    await cons.isolate('rail-old');
    await cons.restartDevice('rail-old');
    await cons.connectDevice('rail-old');
    const reconOld = await cons.reconnectDevice('rail-old');
    check('旧端重启后以新 boot=6 重新连接，控制台检出代次重置',
      reconOld.boot === 6 && reconOld.previousBoot === 5 &&
      cons.world.trace.some((t) => t.type === 'device-generation-reset' && t.boot === 6),
      `prev=${reconOld.previousBoot} boot=${reconOld.boot}`);
    await Promise.all([obsWest.reconnectCamera('C1'), obsEast.reconnectCamera('C1')]);
    await cons.inject('floor', 'mask', { corridor: 'lower', region: [18, 23], status: 'visible', from: 43, to: 60 });
    await cons.inject('rail-old', 'asset-change', {
      id: 'ductA2', replaces: 'ductA', from: 10, to: 23, version: 2, label: '更换后的新线槽 A（封顶）',
    });
    await cons.inject('rail-old', 'pose', { camera: 'C1', boot: 6, rail: 'lower', position: [10, 16], angle: 12, seenMarker: 'west' });
    const capNew = cons.capture({ camera: 'C1', reason: '新线槽 ductA2 上按实际新姿态重新取像并重算范围', requestId: 'central' });
    await sleep(120);
    await cons.inject('rail-old', 'cover', {
      asset: 'ductA2', camera: 'C1', position: [10, 16], angle: 12, range: [11, 23], blind: [], image: TILES.newDuct,
    });
    const evNew = await capNew;
    const recompute = cons.recomputeRequest('central');
    check('新线槽 [10,23] 上的新像使中央 [18,22] 按新资产范围重算实证',
      recompute.after.stats.verifiedLength === 4 &&
      recompute.currentAssetScopes.some((s) => s.id === 'ductA2') &&
      evNew.validation.assetId === 'ductA2',
      `scopes=${JSON.stringify(recompute.currentAssetScopes)}`);
    check('已领取范围与下次取证原因可追：血缘同时保留旧 ductA 中央证据、移动扫过与新证据',
      recompute.provenance.evidence.some((e) => e.id === evCentral.id) &&
      recompute.provenance.evidence.some((e) => e.id === evNew.id) &&
      recompute.provenance.moves.some((m) => m.verdict?.status === 'marker-boundary') &&
      cons.world.deliveries.some((d) => d.orderId === 'WO-WEST-01'),
      `evidence=${recompute.provenance.evidence.length} moves=${recompute.provenance.moves.length}`);
    const westReplan = cons.plan('west');
    const westNewEdge = westReplan.actions.find((a) => a.type === 'capture' && a.interval.lo === 10 && a.interval.hi === 11);
    const westProvenance = cons.requestProvenance('west');
    check('换线槽重算后：西端旧签收 [10,16] 血缘保留，新槽 [10,11] 边缘成为可追的下一次取证原因',
      Boolean(westNewEdge) && westNewEdge.camera === 'C1' &&
      westProvenance.deliveries.some((d) => d.orderId === 'WO-WEST-01') &&
      westProvenance.evidence.some((e) => e.id === evWest.id),
      `west stats=${JSON.stringify(westReplan.stats)} next=${JSON.stringify(westNewEdge?.interval)}`);
    check('两处观察员重连后仍真实收到全部 6 次合成影像（含中央与新线槽）',
      observerCovers(obsWest) === 6 && observerCovers(obsEast) === 6,
      `west=${observerCovers(obsWest)} east=${observerCovers(obsEast)}`);

    log('\n──────── 10. 落盘与总报告 ────────');
    const report = cons.report();
    await writeFile(new URL('../data/demo-report.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
    const journal = await readFile(join(dataDir, 'journal.jsonl'), 'utf8').catch(() => null);
    const evidenceDirFiles = await readdir(join(dataDir, 'evidence')).catch(() => []);
    check('6 条证据的图块(.gray)与元数据(.json)均落盘',
      cons.world.evidences.length === 6 &&
      evidenceDirFiles.filter((f) => f.endsWith('.gray')).length === 6 &&
      evidenceDirFiles.filter((f) => f.endsWith('.json')).length === 6,
      `gray=${evidenceDirFiles.filter((f) => f.endsWith('.gray')).length} json=${evidenceDirFiles.filter((f) => f.endsWith('.json')).length}`);
    check('journal 追加了拒动/扫过/签收事件，保存了当时设备模式与原因',
      Boolean(journal?.includes('move-rejected')) && journal.includes('move-sweep') && journal.includes('delivery-accepted'),
      `journalBytes=${journal?.length ?? 0}`);

    const failed = checks.filter((c) => !c.ok);
    log(`\n════════ 演练结果：${checks.length - failed.length}/${checks.length} 项通过 ════════`);
    for (const c of failed) log(`  未通过: ${c.name} — ${c.detail}`);
    if (verbose) {
      console.log('\n维修台报告摘要（requests）:');
      for (const r of report.requests) {
        console.log(`  [${r.id}] area=${JSON.stringify(r.area)} 实证=${r.stats.verifiedLength}m ` +
          `补拍=${r.supplementByOtherCamera.length} 交班=${r.handoffNextShift.length} 现场=${r.fieldConfirm.length}`);
      }
      console.log(`证据 ${report.evidenceCount} 条；移动 ${report.moves.length}；任务 ${report.tasks.length}；交付 ${report.deliveries.length}`);
      console.log(`证据与日志目录: ${dataDir}`);
      console.log(`完整报告: data/demo-report.json`);
    }
    return failed.length === 0;
  } finally {
    obsWest.close();
    obsEast.close();
    await cons.close();
    await bench.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runDemo().then((ok) => process.exit(ok ? 0 : 1)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
