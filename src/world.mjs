// 维修台的领域状态：真实设备报文经网络到达后在这里落地为可推理的现场状态。
// 所有时间均为台架模拟时钟（advance 推进），坐标均为本地轨道坐标。

import { EventEmitter } from 'node:events';
import {
  MARKERS,
  OPTICS,
  initialCarStates,
} from './config.mjs';
import { normalizeInterval, midpoint, intersects } from './interval.mjs';

export class World extends EventEmitter {
  constructor(fixture) {
    super();
    this.fixture = fixture;
    this.simTime = 0;
    this.devices = new Map(
      fixture.devices.map((d) => [d.id, { id: d.id, mode: d.mode, boot: d.boot, online: false, lastSeq: 0 }]),
    );
    this.cars = initialCarStates(fixture);
    this.assets = new Map(
      Object.values(fixture.assets).map((a) => [a.id, { ...a, version: 1, replaces: null, label: a.id }]),
    );
    this.assetHistory = [];
    this.masks = [];
    this.reserves = [];
    this.lifts = new Map();
    this.poses = [];
    this.covers = [];
    this.evidences = [];
    this.claims = new Map(); // asset|cell|face -> claim
    this.requests = new Map();
    this.orders = new Map();
    this.rechecks = new Map();
    this.moves = new Map();
    this.deliveries = [];
    this.tasks = [];
    this.trace = [];
    this.seenEnvelopes = new Set();
    this.observers = [];
  }

  setClock(t) {
    if (Number.isFinite(t)) this.simTime = Math.max(this.simTime, t);
  }

  markDevice(id, patch) {
    const d = this.devices.get(id);
    if (d) Object.assign(d, patch);
  }

  rememberEnvelope(env) {
    const key = `${env.device}:${env.boot}:${env.position}`;
    if (this.seenEnvelopes.has(key)) return true;
    this.seenEnvelopes.add(key);
    return false;
  }

  traceAdd(entry) {
    const record = { seq: this.trace.length + 1, simAt: this.simTime, ...entry };
    this.trace.push(record);
    this.emit('trace', record);
    return record;
  }

  /** 处理一条设备推送信封（也用于 history 读回的历史信封）。 */
  applyEnvelope(env, source = 'push') {
    this.setClock(env.at);
    const dev = this.devices.get(env.device);
    if (dev) {
      dev.boot = env.boot;
      dev.lastSeq = Math.max(dev.lastSeq, env.position ?? 0);
    }
    const body = env.body ?? {};
    switch (env.kind) {
      case 'pose':
        this.applyPose(env);
        break;
      case 'cover':
        this.covers.push({ ...env, source });
        break;
      case 'mask':
        this.masks.push({ at: env.at, device: env.device, source, ...body });
        break;
      case 'reserve': {
        const key = `${body.operator}:${body.zone}:${body.begin}:${body.end}`;
        const existing = this.reserves.find((r) => r.key === key);
        const rec = { key, at: env.at, device: env.device, ...body };
        if (existing) Object.assign(existing, rec);
        else this.reserves.push(rec);
        break;
      }
      case 'lift':
      case 'crane':
      case 'hoist': {
        const id = body.id ?? `${env.device}:${env.position}`;
        const rec = { id, at: env.at, device: env.device, status: 'active', ...body };
        this.lifts.set(id, rec);
        break;
      }
      case 'asset-change':
        this.applyAssetChange(env);
        break;
      case 'move-confirm':
      case 'move-result':
        this.emit('move-confirm', { env, body });
        break;
      default:
        // local-read 等其它来件原样保留在事件流里，不影响业务状态。
        this.emit('unknown-kind', env);
    }
    this.emit('envelope', env);
    return env.kind;
  }

  applyPose(env) {
    const body = env.body;
    const camera = body.camera;
    let car = this.cars[camera];
    if (!car) {
      car = {
        camera,
        deviceId: env.device,
        generation: 'unknown',
        length: 3,
        occupied: normalizeInterval(body.position),
        sensorInterval: normalizeInterval(body.position),
        reference: midpoint(normalizeInterval(body.position)),
        source: 'pose',
        boot: env.boot,
        lastSeq: env.position,
        reports: [],
      };
      this.cars[camera] = car;
    }
    const si = normalizeInterval(body.position);
    const rec = { ...body, positionRaw: body.position, interval: si, at: env.at, seq: env.position, boot: env.boot };
    car.reports.push(rec);
    car.boot = env.boot;
    car.angle = body.angle;
    car.updatedAt = env.at;

    const marker = body.seenMarker ? MARKERS[body.seenMarker] : null;
    if (body.seenMarker) {
      car.marker = { name: body.seenMarker, x: marker?.x ?? null, at: env.at };
    }

    if (si.lo !== si.hi) {
      // 新台连续位置区间 / 老台初始完整区间：直接作为车体占路。
      car.sensorInterval = si;
      car.occupied = { ...si };
      car.reference = midpoint(si);
      car.source = 'interval-report';
      car.slip = null;
    } else if (marker) {
      // 老台端点实到标记：以基准柱坐标校正滑移，并按标记对齐方式还原车体占路。
      const delta = si.lo - marker.x;
      car.slip = Math.abs(delta) > OPTICS.slipWarnM
        ? { delta: Number(delta.toFixed(3)), at: env.at, marker: body.seenMarker, correctedReference: marker.x }
        : null;
      car.reference = marker.x;
      const L = car.length || 3;
      if (marker.align === 'leading-east') car.occupied = { lo: marker.x - L, hi: marker.x };
      else if (marker.align === 'lo') car.occupied = { lo: marker.x, hi: marker.x + L };
      else if (marker.align === 'hi') car.occupied = { lo: marker.x - L, hi: marker.x };
      else car.occupied = { lo: marker.x - L / 2, hi: marker.x + L / 2 };
      car.sensorInterval = si;
      car.source = 'marker-fix';
    } else {
      car.sensorInterval = si;
      car.occupied = { ...si };
      car.reference = si.lo;
      car.source = 'point-report';
    }
    this.emit('pose', { camera, car, env });
  }

  applyAssetChange(env) {
    const body = env.body;
    const rec = { at: env.at, device: env.device, version: body.version ?? (this.assetHistory.length + 2), ...body };
    this.assetHistory.push(rec);
    if (body.replaces) {
      const old = this.assets.get(body.replaces);
      if (old) old.supersededBy = body.id ?? body.replaces;
    }
    const id = body.id ?? body.assetId;
    if (id) {
      this.assets.set(id, {
        id,
        from: body.from,
        to: body.to,
        lo: body.from,
        hi: body.to,
        version: rec.version,
        replaces: body.replaces ?? null,
        label: body.label ?? id,
        updatedAt: env.at,
      });
    }
    this.traceAdd({ type: 'asset-changed', asset: id, replaces: body.replaces ?? null, range: [body.from, body.to], at: env.at });
  }

  assetAt(id, t = this.simTime) {
    const versions = this.assetHistory
      .filter((a) => (a.id ?? a.assetId) === id && a.at <= t)
      .sort((a, b) => a.at - b.at);
    if (versions.length) {
      const v = versions[versions.length - 1];
      return { id, from: v.from, to: v.to, lo: v.from, hi: v.to, version: v.version, label: v.label ?? id };
    }
    return this.assets.get(id) ?? null;
  }

  /** 查询某坐标段在模拟时刻的遮挡状态。 */
  occlusionAt(region, t = this.simTime) {
    const target = normalizeInterval(region);
    const hits = this.masks.filter((m) => {
      const r = normalizeInterval(m.region);
      return intersects(r, target) && t >= m.from - 1e-9 && t <= m.to + 1e-9;
    });
    const covered = hits.filter((m) => m.status === 'covered');
    const visible = hits.filter((m) => m.status === 'visible');
    return {
      state: covered.length ? 'covered' : visible.length ? 'visible' : 'unknown',
      hits,
      coveredRanges: covered.map((m) => normalizeInterval(m.region)),
      visibleRanges: visible.map((m) => normalizeInterval(m.region)),
    };
  }

  activeReserves(zone, t = this.simTime) {
    return this.reserves.filter(
      (r) => (!zone || r.zone === zone) && r.phase === 'held' && t >= r.begin - 1e-9 && t <= r.end + 1e-9,
    );
  }

  activeLifts(t = this.simTime) {
    return [...this.lifts.values()].filter((l) => {
      if (l.status === 'clear' || l.status === 'cleared') return false;
      if (l.from != null && t < l.from - 1e-9) return false;
      if (l.to != null && t > l.to + 1e-9) return false;
      return true;
    });
  }

  addClaim(claim) {
    const key = `${claim.assetId}|${claim.cell}|${claim.face}`;
    const existing = this.claims.get(key);
    if (existing) {
      existing.alsoBy.push(claim.evidenceId);
      return { claim: existing, duplicate: true };
    }
    const record = { ...claim, alsoBy: [] };
    this.claims.set(key, record);
    return { claim: record, duplicate: false };
  }

  provenCells(assetId, face = 'cap') {
    const out = new Set();
    for (const [key, claim] of this.claims) {
      const [a, cell, f] = key.split('|');
      if (a === assetId && f === face) out.add(Number(cell));
    }
    return out;
  }

  snapshot() {
    return {
      simTime: this.simTime,
      devices: [...this.devices.values()],
      cameras: Object.fromEntries(Object.entries(this.cars).map(([k, c]) => [k, {
        camera: c.camera, deviceId: c.deviceId, generation: c.generation,
        occupied: c.occupied, sensorInterval: c.sensorInterval, reference: c.reference,
        source: c.source, angle: c.angle ?? null, boot: c.boot, slip: c.slip, marker: c.marker ?? null,
        reportCount: c.reports.length, online: this.devices.get(c.deviceId)?.online ?? false,
      }])),
      assets: [...this.assets.values()],
      assetHistory: this.assetHistory,
      masks: this.masks,
      reserves: this.reserves,
      lifts: [...this.lifts.values()],
      requests: [...this.requests.values()],
      orders: [...this.orders.values()],
      rechecks: [...this.rechecks.values()],
      moves: [...this.moves.values()],
      deliveries: this.deliveries,
      tasks: this.tasks,
      evidences: this.evidences.map((e) => ({
        id: e.id, camera: e.camera, device: e.device?.id ?? e.device, mode: e.device?.mode ?? null, boot: e.device?.boot ?? null,
        reason: e.reason, requestId: e.requestId, observerId: e.observerId ?? null, via: e.via ?? null,
        simAt: e.simAt,
        provenRuns: e.validation?.provenRuns ?? [], provenLength: e.validation?.provenLength ?? 0,
        newCells: e.validation?.newCells ?? [], duplicateCells: e.validation?.duplicateCells ?? [],
        issues: e.validation?.issues ?? [],
        imageSha256: e.image?.sha256 ?? null, imageBytes: e.image?.bytes ?? 0, savedFile: e.image?.file ?? null,
        readback: e.readback ?? null,
      })),
      trace: this.trace,
    };
  }
}
