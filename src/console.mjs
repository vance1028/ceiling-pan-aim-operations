// 维修台门面：把真实设备连接、证据保存、覆盖台账、规划、移动/复检/交班
// 编排成一个可被 CLI、JSON 行服务和测试共同使用的 Node.js 项目。

import { EventEmitter } from 'node:events';
import {
  OPTICS,
  DEVICE_BY_CAMERA,
  DEFAULT_DATA_DIR,
} from './config.mjs';
import { normalizeInterval, midpoint, unionRanges, formatRange } from './interval.mjs';
import { DeviceClient, BenchController, nextCommandId, RequestTimeoutError } from './transport.mjs';
import { EvidenceStore, decodeGrayImage, newEvidenceId } from './evidence.mjs';
import { World } from './world.mjs';
import { evaluateCover, analyzeRequest, summarizeAnalysis, FACE_CAP } from './coverage.mjs';
import { checkMove } from './planner.mjs';
import { verifySweep } from './sweep.mjs';

let idSeq = 0;
function uid(prefix) {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${idSeq}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

export class MaintenanceConsole extends EventEmitter {
  constructor({ fixture, addresses, dataDir = DEFAULT_DATA_DIR, host = '127.0.0.1' }) {
    super();
    if (!fixture || !addresses) throw new Error('MaintenanceConsole 需要 fixture 与 bench addresses');
    this.fixture = fixture;
    this.addresses = addresses;
    this.host = host;
    this.dataDir = dataDir;
    this.store = new EvidenceStore(dataDir);
    this.world = new World(fixture);
    this.links = new Map(); // deviceId -> DeviceClient
    this.controller = null;
    this._waiters = new Map(); // camera -> capture waiter
    this._coverChain = Promise.resolve();
    this._pendingCovers = 0;
    this._drainWaiters = [];
    this.closed = false;
  }

  async start() {
    await this.store.init();
    await this.connectDevices();
    if (this.addresses.controller) {
      this.controller = new BenchController({ port: this.addresses.controller, host: this.host });
      this.controller.on('error', (err) => this.emit('controller-error', err));
      await this.controller.connect();
    }
    this.world.traceAdd({ type: 'console-started', dataDir: this.dataDir, devices: [...this.links.keys()] });
    return this;
  }

  async connectDevices() {
    for (const dev of this.fixture.devices) {
      const addr = this.addresses.devices?.[dev.id];
      if (!addr) continue;
      const client = new DeviceClient({ id: dev.id, mode: addr.mode ?? dev.mode, port: addr.port, host: this.host });
      this._wireDevice(client);
      await client.connect();
      this.links.set(dev.id, client);
      this.world.markDevice(dev.id, { online: true });
      // 上线先 hello，拿到设备当前 boot（老台 boot=5 / 新台 boot=10）。
      const hello = await client.hello().catch(() => null);
      if (hello?.boot != null) this.world.markDevice(dev.id, { boot: hello.boot });
    }
  }

  _wireDevice(client) {
    client.on('message', (msg) => {
      // 应答/hello/history 由请求关联处理；这里只处理设备主动推送信封。
      if (msg && msg.kind && msg.body && msg.device) {
        this._ingestEnvelope(msg, 'push').catch((err) => this.emit('error', err));
      }
    });
    client.on('close', () => {
      this.world.markDevice(client.deviceId, { online: false });
      this.emit('device-close', client.deviceId);
    });
    client.on('protocol-error', (err) => this.emit('protocol-error', { device: client.deviceId, err }));
  }

  /** 重连单台摄像台并按代次/序号读回历史，补齐断线期间的记录。 */
  async reconnectDevice(deviceId) {
    const old = this.links.get(deviceId);
    if (old) old.close();
    const dev = this.fixture.devices.find((d) => d.id === deviceId);
    const addr = this.addresses.devices?.[deviceId];
    const client = new DeviceClient({
      id: deviceId,
      mode: addr?.mode ?? dev?.mode ?? 'line',
      port: addr.port,
      host: this.host,
    });
    this._wireDevice(client);
    await client.connect();
    this.links.set(deviceId, client);
    this.world.markDevice(deviceId, { online: true });
    const previousBoot = this.world.devices.get(deviceId)?.boot ?? null;
    const hello = await client.hello().catch(() => null);
    const boot = hello?.boot ?? previousBoot;
    this.world.markDevice(deviceId, { boot, online: true });
    if (boot != null && previousBoot != null && boot !== previousBoot) {
      this.world.markDevice(deviceId, { generationGap: true, previousBoot });
      this.world.traceAdd({ type: 'device-generation-reset', device: deviceId, previousBoot, boot });
    }
    const after = this.world.devices.get(deviceId)?.lastSeq ?? 0;
    const history = await client.history({ after }).catch((err) => ({ error: err.code || err.message }));
    if (history?.events) {
      for (const env of history.events) {
        await this._ingestEnvelope(env, 'history');
      }
    }
    return { hello, history, previousBoot, boot };
  }

  /** 初始/手动把各设备当前代次保留记录读回（去重后不重复计证）。 */
  async syncHistoryAll() {
    const out = {};
    for (const [id, client] of this.links) {
      const after = this.world.devices.get(id)?.lastSeq ?? 0;
      const h = await client.history({ after }).catch((err) => ({ error: err.code || err.message }));
      out[id] = h;
      if (h?.events) for (const env of h.events) await this._ingestEnvelope(env, 'history');
    }
    await this.settle();
    return out;
  }

  async _ingestEnvelope(env, source) {
    if (this.world.rememberEnvelope(env)) return { duplicate: true };
    const kind = this.world.applyEnvelope(env, source);
    if (kind === 'cover') {
      const waiter = this._waiters.get(env.body?.camera);
      let meta;
      if (waiter) {
        clearTimeout(waiter.timer);
        this._waiters.delete(env.body.camera);
        waiter.resolve(env);
        meta = { reason: waiter.reason, requestId: waiter.requestId, observerId: waiter.observerId, commandId: waiter.commandId, via: 'capture' };
      }
      this._queueCover(env, meta);
    }
    if (kind === 'move-confirm' || kind === 'move-result') {
      this._handlePushMoveConfirm(env.body);
    }
    return { kind };
  }

  _queueCover(env, meta) {
    this._pendingCovers += 1;
    this._coverChain = this._coverChain
      .then(() => this._processCover(env, meta ?? {}))
      .catch((err) => this.emit('error', err))
      .finally(() => {
        this._pendingCovers -= 1;
        if (this._pendingCovers === 0) {
          const waiters = this._drainWaiters;
          this._drainWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
  }

  /** 等待所有已到达且在途的 cover 处理完（证据落盘+入账+读回关联）。 */
  async settle() {
    if (this._pendingCovers > 0) {
      await new Promise((resolve) => this._drainWaiters.push(resolve));
    }
    await this._coverChain.catch(() => {});
  }

  async _processCover(env, meta) {
    const evaluation = evaluateCover(this.world, env);
    const imageInfo = decodeGrayImage(env.body.image);
    const evidence = {
      id: newEvidenceId(),
      kind: 'cover-evidence',
      savedAt: new Date().toISOString(),
      reason: meta.reason || `设备 ${env.device} 独立推送 cover（模拟时钟 t=${env.at}，代次 ${env.boot} 记录位 ${env.position}）`,
      requestId: meta.requestId ?? null,
      observerId: meta.observerId ?? 'console',
      commandId: meta.commandId ?? null,
      via: meta.via ?? 'push',
      device: { id: env.device, mode: this.world.devices.get(env.device)?.mode ?? null, boot: env.boot },
      camera: env.body.camera,
      envelope: { at: env.at, position: env.position, boot: env.boot },
      simAt: env.at,
      pose: { position: env.body.position, angle: env.body.angle, seenMarker: env.body.seenMarker ?? null },
      cover: env.body,
      image: imageInfo,
      validation: {
        at: evaluation.at,
        assetId: evaluation.assetId,
        geometryValid: evaluation.geometryValid,
        issues: evaluation.issues,
        checks: evaluation.checks,
        provenRuns: evaluation.provenRuns,
        provenLength: evaluation.provenLength,
        blindRuns: evaluation.blindRuns,
        occludedRuns: evaluation.occludedRuns,
        cellStates: evaluation.cells.map((c) => ({
          i: c.i, center: c.center, state: c.state, reasons: c.reasons, occlusion: c.occlusion ?? null,
        })),
        claimResults: [],
        newCells: [],
        duplicateCells: [],
      },
      readback: { checked: false },
    };
    await this.store.saveEvidence(evidence);
    this.world.evidences.push(evidence);

    for (const cell of evaluation.provenCells) {
      const r = this.world.addClaim({
        assetId: evaluation.assetId, cell, face: FACE_CAP,
        evidenceId: evidence.id, camera: evaluation.camera, at: env.at, angle: env.body.angle,
      });
      evidence.validation.claimResults.push({ cell, duplicate: r.duplicate });
      if (r.duplicate) evidence.validation.duplicateCells.push(cell);
      else evidence.validation.newCells.push(cell);
    }
    await this.store.saveEvidence(evidence);
    await this._associateReadback(evidence);
    this.world.traceAdd({
      type: 'evidence', id: evidence.id, camera: evidence.camera, asset: evaluation.assetId,
      provenRuns: evaluation.provenRuns, newCells: evidence.validation.newCells, duplicateCells: evidence.validation.duplicateCells,
      reason: evidence.reason,
    });
    this.emit('evidence', evidence);
    return evidence;
  }

  /** 每个新取像与模拟设备的独立读回关联：用 history 找同代次同记录位的原始 cover。 */
  async _associateReadback(evidence) {
    const client = this.links.get(evidence.device.id);
    if (!client) {
      evidence.readback = { checked: false, reason: 'no-link' };
      return;
    }
    try {
      const h = await client.history({ after: Math.max(0, evidence.envelope.position - 1) });
      const found = (h.events ?? []).some(
        (e) => e.kind === 'cover' && e.position === evidence.envelope.position && e.boot === evidence.device.boot,
      );
      evidence.readback = { checked: true, gap: !!h.gap, found, historyCount: (h.events ?? []).length };
    } catch (err) {
      evidence.readback = { checked: false, error: err.code || String(err.message) };
    }
    await this.store.saveEvidence(evidence).catch(() => {});
  }

  /**
   * 下一个新观察取像请求：向真实摄像台发 inspect（received 只确认收件），
   * 等待设备独立推送 cover，完成校验/保存/读回关联后返回证据。
   * 台架不自动产生物理结果——现场控制端用 inject 注入新来件即对应真实来件。
   */
  async capture({ camera, reason = '', requestId = null, observerId = 'console', timeout = 6000 }) {
    const deviceId = DEVICE_BY_CAMERA[camera];
    const client = this.links.get(deviceId);
    if (!client) throw new Error(`摄像台 ${camera}(${deviceId}) 未连接`);
    const commandId = nextCommandId('capture');
    const waiter = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._waiters.get(camera)?.commandId === commandId) {
          this._waiters.delete(camera);
          reject(new RequestTimeoutError(`等待 ${camera} 的独立 cover 推送`));
        }
      }, timeout);
      this._waiters.set(camera, { resolve, reject, timer, commandId, reason, requestId, observerId });
    });
    const ack = client
      .request({ op: 'inspect', id: commandId, camera, reason: reason || null, requestId }, { timeout: Math.min(timeout, 4000) })
      .catch((err) => ({ ackError: err.code || String(err.message) }));
    const env = await waiter;
    await this.settle();
    await ack.catch(() => {});
    const evidence = this.world.evidences.find(
      (e) => e.device.id === deviceId && e.envelope.position === env.position && e.device.boot === env.boot,
    );
    this.world.traceAdd({ type: 'capture-command', camera, commandId, requestId, ack: await ack.catch(() => null) });
    return evidence ?? null;
  }

  // —— 台架时钟与现场注入（维修台经控制器操作替身）——
  async advance(to) {
    const reply = await this.controller.advance(to);
    this.world.setClock(reply.at ?? to);
    await this.settle();
    return reply;
  }

  inject(deviceId, kind, body) {
    return this.controller.inject(deviceId, kind, body);
  }

  async isolate(deviceId) {
    const r = await this.controller.isolate(deviceId);
    this.world.markDevice(deviceId, { online: false });
    return r;
  }

  async connectDevice(deviceId) {
    const r = await this.controller.connectDevice(deviceId);
    this.world.markDevice(deviceId, { online: true });
    return r;
  }

  async restartDevice(deviceId) {
    const r = await this.controller.restart(deviceId);
    // 不在此改写 boot：重启后代次以重连 hello 读到的新 boot 为准，便于检出 generation gap。
    this.world.markDevice(deviceId, { online: false });
    return r;
  }

  dropReply(deviceId) {
    return this.controller.dropReply(deviceId);
  }

  controllerRequests() {
    return this.controller.requests();
  }

  // —— 观察请求与台账 ——
  createRequest(spec) {
    const req = {
      id: spec.id ?? uid('REQ'),
      title: spec.title ?? spec.id ?? '新观察请求',
      area: normalizeInterval(spec.area),
      cutoff: spec.cutoff ?? null,
      latest: spec.latest ?? null,
      prefer: spec.prefer ?? null,
      independent: spec.independent ? normalizeInterval(spec.independent) : null,
      note: spec.note ?? '',
      createdAt: this.world.simTime,
      status: 'open',
    };
    this.world.requests.set(req.id, req);
    this.world.traceAdd({ type: 'request-created', requestId: req.id, area: req.area, cutoff: req.cutoff, latest: req.latest });
    return req;
  }

  getRequest(requestId) {
    const req = this.world.requests.get(requestId);
    if (!req) throw new Error(`未知观察请求 ${requestId}`);
    return req;
  }

  analysis(requestId, at) {
    const req = this.getRequest(requestId);
    return analyzeRequest(this.world, { ...req, analyzeAt: at ?? this.world.simTime });
  }

  /** 生成同一新请求的继续办理方案：即时取证 / 移动补拍 / 交班 / 现场确认。 */
  plan(requestId, { at } = {}) {
    const analysis = this.analysis(requestId, at);
    const buckets = summarizeAnalysis(analysis);
    const actions = [];
    for (const [bucket, items] of Object.entries(buckets)) {
      for (const item of items) {
        const base = { bucket, assetId: item.assetId, interval: item.interval, length: item.length, reason: item.reason };
        if (bucket === 'verified') {
          actions.push({ ...base, type: 'evidence-backed', evidenceIds: item.evidenceIds, cameras: item.cameras });
        } else if (item.action?.kind === 'capture') {
          actions.push({ ...base, type: 'capture', camera: item.action.camera, mode: item.action.mode, feasibility: item.action.feasibility });
        } else if (item.action?.kind === 'move-capture') {
          const check = checkMove(this.world, item.action.camera, item.action.target, { at: analysis.at });
          actions.push({ ...base, type: 'move-capture', camera: item.action.camera, target: item.action.target, check });
        } else if (item.action?.kind === 'handoff') {
          actions.push({ ...base, type: 'handoff', detail: item.action.reason });
        } else {
          actions.push({ ...base, type: 'field-confirm', detail: item.action?.reason ?? item.reason });
        }
      }
    }
    const immediate = actions.filter((a) => a.type === 'capture');
    const moveActions = actions.filter((a) => a.type === 'move-capture');
    const handoffActions = actions.filter((a) => a.type === 'handoff');
    const fieldActions = actions.filter((a) => a.type === 'field-confirm');
    return {
      requestId,
      at: analysis.at,
      area: analysis.area,
      stats: analysis.stats,
      buckets,
      actions,
      continuation: {
        canContinue: true, // 已实证外侧与可行独立视证始终支撑继续办理，中心不确定不整体停办
        immediateCapture: immediate,
        gatedMove: moveActions,
        handoff: handoffActions,
        fieldConfirm: fieldActions,
        principle: '按可见面、实际占路与在手独立视证继续办理；已实证外侧不被中心不确定一并停掉',
      },
    };
  }

  /**
   * 针对同一新请求给出两条可执行路径的取舍（题面的 A/B 方案）：
   * A：离窗口近的 C1 进入共同区向中央移动找旧盲区，代价是东端依赖共同区的角度要等它退；
   * B：保住东端既有共同区阈值（C2 西缘=shared.hi+brakeM），C1 先交独立西端局部，
   *    证明不了的中央点挂现场确认。两条路径都不停掉已实证外侧。
   */
  strategyOptions(requestId, { at } = {}) {
    const plan = this.plan(requestId, { at });
    const req = this.getRequest(requestId);
    const shared = this.fixture.rail.shared;
    const brakeM = this.fixture.railControl?.brakeM ?? 2;
    const retreatM = this.fixture.railControl?.retreatM ?? 5;
    const target = midpoint(req.area);
    const moveCheck = checkMove(this.world, 'C1', target, { at: at ?? this.world.simTime });
    const c2 = this.world.cars.C2;
    const c2Retreat = c2
      ? { lo: Number((c2.occupied.lo + retreatM).toFixed(2)), hi: Number((c2.occupied.hi + retreatM).toFixed(2)) }
      : null;
    const eastThreshold = shared.hi + brakeM;
    return {
      requestId,
      at: plan.at,
      shared,
      eastThreshold,
      optionA: {
        id: 'A-advance-C1-central',
        title: '让离中央窗口最近的 C1 向中央移动，找部分旧盲区',
        move: { camera: 'C1', target, resolvedTarget: moveCheck.target, path: moveCheck.path, check: moveCheck },
        gain: `C1 从共同区西界基准柱 ${shared.lo} 推进到中央柱附近，以更近视角补 [${req.area.lo},${req.area.hi}] 的旧盲区/支架底面`,
        cost: `C1 占共同区期间，C2 依赖共同区角度的东端补拍/试拍必须等 C1 退回；若需让出制动间隔，C2 可能要向东退 ${retreatM}m（${formatRange(c2Retreat)}）`,
        eastIndependentKept: `C2 可保持东端既有共同区阈值（西缘 ${c2?.occupied.lo ?? '?'} = 东界 ${shared.hi} + 制动 ${brakeM}），在手东端视证与 held 复检窗口不被停掉`,
      },
      optionB: {
        id: 'B-hold-east-threshold-west-first',
        title: '保住东端共同区阈值，C1 先在独立西端交局部',
        immediateCapture: plan.continuation.immediateCapture,
        handoff: plan.continuation.handoff,
        fieldConfirm: plan.continuation.fieldConfirm,
        disposition: `西端独立区间先由 C1 取像并交维修单；中央当前实际证明不了的点继续挂“需要现场确认”，不做面积宣称`,
      },
      recommendedSequence: [
        '先办两侧独立项：西端 C1 局部取像交单、东端凭 held 窗口做独立复检',
        '对 C1 中央移动做吊装/占路校核；被拒则保持 B，吊装消失后再执行 A',
        '移动确认后重连并按连续帧/基准柱校验必要段是否真的扫过，再取中央像',
        '过期或仍不可证的段生成下一班任务或现场确认项，已实证范围始终保留',
      ],
      continuation: plan.continuation,
    };
  }

  // —— 移动与扫过校验 ——
  async move({ camera, target, reason = '', requestId = null, options = {} }) {
    const check = checkMove(this.world, camera, target, { at: this.world.simTime, ...options });
    if (!check.allowed) {
      this.world.traceAdd({ type: 'move-rejected', camera, target: check.target, code: check.code, reasons: check.reasons });
      await this.store.appendJournal({ type: 'move-rejected', camera, code: check.code, reasons: check.reasons, at: this.world.simTime });
      return { ok: false, rejected: true, check };
    }
    const deviceId = DEVICE_BY_CAMERA[camera];
    const client = this.links.get(deviceId);
    const car = this.world.cars[camera];
    const session = {
      id: uid('MV'),
      camera,
      deviceId,
      requestId,
      reason,
      status: 'requested',
      commandId: nextCommandId('move'),
      target: check.target,
      path: check.path,
      from: { ...check.current },
      fromRef: car?.reference ?? midpoint(check.current),
      targetRef: midpoint(check.target),
      fromMarker: car?.marker ? { x: car.marker.x, marker: car.marker.name } : null,
      reportCountAtStart: car?.reports.length ?? 0,
      simAt: this.world.simTime,
      wall: new Date().toISOString(),
      ack: null,
      ackError: null,
      verdict: null,
      fieldConfirmation: null,
    };
    this.world.moves.set(session.id, session);
    this.world.traceAdd({ type: 'move-requested', moveId: session.id, camera, target: session.target, path: session.path, reason });
    if (!client || !client.connected) {
      session.status = 'link-down';
      return { ok: false, linkDown: true, move: session, check };
    }
    try {
      const ack = await client.request(
        { op: 'move', id: session.commandId, camera, target: session.target, reason, requestId },
        { timeout: 4000 },
      );
      session.ack = { at: ack.at, type: ack.type };
      session.status = 'acknowledged';
    } catch (err) {
      session.ackError = err.code || String(err.message);
      session.status = err.code === 'LINK_CLOSED' ? 'ack-lost-link-closed' : 'ack-timeout';
    }
    return { ok: true, move: session, check };
  }

  _handlePushMoveConfirm(body) {
    const camera = body?.camera;
    if (!camera) return;
    const active = [...this.world.moves.values()]
      .filter((m) => m.camera === camera && !['swept', 'marker-boundary', 'incomplete', 'unknown', 'confirming-reconnect'].includes(m.status))
      .pop();
    if (active) {
      active.fieldConfirmation = body;
      this.emit('move-confirmation', active);
      this.world.traceAdd({ type: 'move-confirmation-received', moveId: active.id, camera });
    }
  }

  /** 收到移动确认后：重连设备、读回轨迹、校验必要段是否真的扫过。 */
  async confirmMove(moveId) {
    const move = this.world.moves.get(moveId);
    if (!move) throw new Error(`未知移动单 ${moveId}`);
    if (move.verdict) return move;
    if (move.reconnectPromise) return move.reconnectPromise;
    move.reconnectPromise = (async () => {
      move.status = 'confirming-reconnect';
      const recon = await this.reconnectDevice(move.deviceId).catch((err) => ({ error: err.message }));
      move.reconnect = recon;
      await this.settle();
      const verdict = verifySweep(this.world, move);
      move.verdict = verdict;
      move.status = verdict.status;
      this.world.traceAdd({ type: 'move-sweep', moveId: move.id, camera: move.camera, status: verdict.status, confidence: verdict.confidence, detail: verdict.detail });
      await this.store.appendJournal({ type: 'move-sweep', moveId: move.id, status: verdict.status, confidence: verdict.confidence, detail: verdict.detail });
      if (verdict.status === 'incomplete' || verdict.status === 'unknown') {
        this.world.tasks.push({
          id: uid('TASK'), kind: 'sweep-followup', shift: 'next-shift',
          requestId: move.requestId, camera: move.camera, interval: verdict.required,
          reason: `移动 ${move.id} 扫过校验为 ${verdict.status}：${verdict.detail}`,
          requiredAction: '重新扫段取证或交下一班复查轨迹', status: 'open', createdAt: this.world.simTime,
        });
      }
      this.emit('move-verified', move);
      return move;
    })();
    return move.reconnectPromise;
  }

  // —— 维修单 / 复检 / 交班 ——
  createOrder(spec) {
    const order = {
      id: spec.id ?? uid('WO'),
      side: spec.side ?? 'general',
      title: spec.title ?? spec.id ?? '现地维护项目',
      status: 'open',
      note: spec.note ?? '',
      createdAt: this.world.simTime,
      deliveryIds: [],
      recheckIds: [],
    };
    this.world.orders.set(order.id, order);
    this.world.traceAdd({ type: 'order-created', orderId: order.id, side: order.side, title: order.title });
    return order;
  }

  /** 维修单接受“先交检视到的区间”：必须附已保存证据，记录当时设备模式与原因。 */
  async acceptDelivery(orderId, input = {}) {
    const order = this.world.orders.get(orderId);
    if (!order) throw new Error(`未知维修单 ${orderId}`);
    const evs = (input.evidenceIds ?? [])
      .map((id) => this.world.evidences.find((e) => e.id === id))
      .filter(Boolean);
    const intervals = input.intervals
      ? input.intervals.map(normalizeInterval)
      : unionRanges(evs.flatMap((e) => e.validation.provenRuns));
    const delivery = {
      id: uid('DL'),
      orderId,
      requestId: input.requestId ?? null,
      at: this.world.simTime,
      wall: new Date().toISOString(),
      by: input.by ?? 'maintenance-desk',
      note: input.note ?? '',
      evidenceIds: evs.map((e) => e.id),
      intervals: unionRanges(intervals),
      deviceModes: [...new Set(evs.map((e) => e.device.mode).filter(Boolean))],
      cameras: [...new Set(evs.map((e) => e.camera).filter(Boolean))],
      reasons: evs.map((e) => ({ evidenceId: e.id, reason: e.reason, simAt: e.simAt })),
      imageHashes: evs.map((e) => e.image?.sha256).filter(Boolean),
    };
    this.world.deliveries.push(delivery);
    order.deliveryIds.push(delivery.id);
    order.status = 'partially-delivered';
    this.world.traceAdd({ type: 'delivery-accepted', orderId, deliveryId: delivery.id, intervals: delivery.intervals, evidenceIds: delivery.evidenceIds });
    await this.store.appendJournal({ type: 'delivery-accepted', orderId, deliveryId: delivery.id, intervals: delivery.intervals });
    return delivery;
  }

  /** 为已拿到的东端窗口开独立复检会话（关联 inspector 发来的 held reserve）。 */
  startRecheck({ orderId, requestId = null, area, zone = null, title = '独立复检' }) {
    const order = this.world.orders.get(orderId);
    if (!order) throw new Error(`未知维修单 ${orderId}`);
    let window = null;
    if (zone) {
      const held = this.world.activeReserves(zone)[0];
      const any = this.world.reserves.filter((r) => r.zone === zone).at(-1);
      const r = held ?? any;
      if (r) window = { operator: r.operator, zone: r.zone, begin: r.begin, end: r.end, phase: r.phase };
    }
    const rc = {
      id: uid('RC'), orderId, requestId, title,
      area: normalizeInterval(area), zone: zone ?? window?.zone ?? null,
      window, status: 'ready', evidenceIds: [], result: null, createdAt: this.world.simTime,
    };
    this.world.rechecks.set(rc.id, rc);
    order.recheckIds.push(rc.id);
    this.world.traceAdd({ type: 'recheck-started', recheckId: rc.id, orderId, area: rc.area, window });
    return rc;
  }

  attachRecheckEvidence(recheckId, evidenceId) {
    const rc = this.world.rechecks.get(recheckId);
    if (!rc) throw new Error(`未知复检会话 ${recheckId}`);
    const ev = this.world.evidences.find((e) => e.id === evidenceId);
    if (!ev) throw new Error(`未知证据 ${evidenceId}`);
    rc.evidenceIds.push(evidenceId);
    rc.status = 'done';
    rc.result = {
      evidenceId,
      provenRuns: ev.validation.provenRuns,
      newlyProvenCells: ev.validation.newCells ?? [],
      duplicateCells: ev.validation.duplicateCells ?? [],
      issues: ev.validation.issues,
      readback: ev.readback,
    };
    this.world.traceAdd({ type: 'recheck-done', recheckId, evidenceId, result: rc.result });
    return rc;
  }

  /** 把当前确实办不了的段交给下一班，携带原因与下次取证动作。 */
  handoff({ requestId = null, items = [], shift = 'next-shift', reason = '' }) {
    const tasks = items.map((item) => ({
      id: uid('TASK'),
      kind: item.kind ?? 'observation-handoff',
      shift,
      requestId: item.requestId ?? requestId,
      assetId: item.assetId ?? null,
      interval: normalizeInterval(item.interval),
      reason: item.reason ?? reason,
      requiredAction: item.requiredAction ?? '下一班在新窗口内重新发起观察并关联实物取像',
      deadline: item.deadline ?? null,
      status: 'handed-off',
      createdAt: this.world.simTime,
    }));
    this.world.tasks.push(...tasks);
    this.world.traceAdd({ type: 'handoff', shift, tasks: tasks.map((t) => ({ id: t.id, interval: t.interval, reason: t.reason })) });
    return tasks;
  }

  handoffFromAnalysis(requestId) {
    const plan = this.plan(requestId);
    const items = plan.continuation.handoff.map((a) => ({ interval: a.interval, reason: a.detail, requiredAction: '窗口/截止已过，下一班重新开窗取证' }));
    return this.handoff({ requestId, items, reason: `请求 ${requestId} 的过期段移交下一班` });
  }

  /** 现场资产变更（换线槽）的控制台侧记录；真实流程也可由设备推送 asset-change。 */
  recordAssetChange(body) {
    const env = {
      at: this.world.simTime, device: body.device ?? 'maintenance-desk', boot: null,
      position: (this.world.seenEnvelopes.size + Math.floor(Math.random() * 1e6)),
      kind: 'asset-change', body,
    };
    this.world.applyEnvelope(env, 'console');
    return this.world.assetAt(body.id ?? body.assetId);
  }

  /** 换线槽/新姿态图像后重算检视范围，并保留已领取范围与下次取证原因的血缘。 */
  recomputeRequest(requestId) {
    const before = this.analysis(requestId);
    const provenance = this.requestProvenance(requestId);
    const after = this.analysis(requestId);
    const record = {
      requestId,
      at: this.world.simTime,
      previousAssetScopes: before.assetScopes,
      currentAssetScopes: after.assetScopes,
      before,
      after,
      beforeVerifiedLength: before.stats.verifiedLength,
      afterVerifiedLength: after.stats.verifiedLength,
      analysis: after,
      provenance,
    };
    this.world.traceAdd({
      type: 'request-recomputed', requestId,
      assetScopes: after.assetScopes, verifiedLength: after.stats.verifiedLength,
    });
    return record;
  }

  requestProvenance(requestId) {
    return {
      request: this.world.requests.get(requestId) ?? null,
      evidence: this.world.evidences
        .filter((e) => e.requestId === requestId)
        .map((e) => ({ id: e.id, camera: e.camera, simAt: e.simAt, reason: e.reason, provenRuns: e.validation.provenRuns, imageSha256: e.image?.sha256, readback: e.readback })),
      deliveries: this.world.deliveries.filter((d) => d.requestId === requestId),
      moves: [...this.world.moves.values()]
        .filter((m) => m.requestId === requestId)
        .map((m) => ({ id: m.id, camera: m.camera, status: m.status, verdict: m.verdict ? { status: m.verdict.status, detail: m.verdict.detail } : null })),
      tasks: this.world.tasks.filter((t) => t.requestId === requestId),
      trace: this.world.trace.filter((t) => t.requestId === requestId || t.type === 'request-recomputed'),
    };
  }

  /** 维修台总报告：对“新请求”给出四类清单与继续办理结论。 */
  report() {
    const requests = [...this.world.requests.values()].map((req) => {
      const p = this.plan(req.id);
      const buckets = p.buckets;
      return {
        id: req.id, title: req.title, area: req.area, cutoff: req.cutoff, latest: req.latest,
        simAt: this.world.simTime,
        stats: p.stats,
        provenByPhysicalCameras: buckets.verified.map((r) => ({ assetId: r.assetId, interval: r.interval, cameras: r.cameras, evidenceIds: r.evidenceIds })),
        supplementByOtherCamera: buckets.supplement.map((r) => ({ assetId: r.assetId, interval: r.interval, action: r.action, reason: r.reason })),
        handoffNextShift: buckets.handoff.map((r) => ({ assetId: r.assetId, interval: r.interval, reason: r.reason })),
        fieldConfirm: buckets.field.map((r) => ({ assetId: r.assetId, interval: r.interval, reason: r.reason, action: r.action })),
        continuation: p.continuation,
      };
    });
    return {
      generatedAt: new Date().toISOString(),
      simTime: this.world.simTime,
      rail: this.fixture.rail,
      cameras: this.world.snapshot().cameras,
      assets: [...this.world.assets.values()],
      masks: this.world.masks,
      reserves: this.world.reserves,
      lifts: [...this.world.lifts.values()],
      requests,
      orders: [...this.world.orders.values()],
      rechecks: [...this.world.rechecks.values()],
      deliveries: this.world.deliveries,
      moves: [...this.world.moves.values()].map((m) => ({ id: m.id, camera: m.camera, status: m.status, reason: m.reason, target: m.target, verdict: m.verdict })),
      tasks: this.world.tasks,
      evidenceCount: this.world.evidences.length,
      dataDir: this.dataDir,
      trace: this.world.trace,
    };
  }

  state() {
    return { ok: true, snapshot: this.world.snapshot(), report: this.report() };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const client of this.links.values()) client.close();
    this.controller?.close();
    this.removeAllListeners();
  }
}
