// 现场观察员：两处观察员各自持有到摄像台的真实网络连接，
// 可以发 hello/inspect/move 等请求，并独立接收设备推送的 pose/cover 影像。
// 维修台本身也是一个观察者；多个观察员可同时挂在同一台架上（TCP 多 peer / UDP 多订阅）。

import { EventEmitter } from 'node:events';
import { DeviceClient, nextCommandId } from './transport.mjs';
import { CAMERA_BY_DEVICE, DEVICE_BY_CAMERA, HOST } from './config.mjs';

export class FieldObserver extends EventEmitter {
  constructor({ name, addresses, fixture, host = HOST }) {
    super();
    this.name = name;
    this.addresses = addresses;
    this.fixture = fixture;
    this.host = host;
    this.links = new Map();
    this.coverQueues = new Map();
    this.coverWaiters = [];
    this.received = [];
  }

  /** 连接两台相机摄像台（rail-old= C1 line，rail-new=C2 binary）。 */
  async connectCameras() {
    for (const [deviceId, info] of Object.entries(CAMERA_BY_DEVICE)) {
      const addr = this.addresses.devices?.[deviceId];
      if (!addr) continue;
      const client = new DeviceClient({ id: deviceId, mode: addr.mode ?? this._modeOf(deviceId), port: addr.port, host: this.host });
      client.on('message', (msg) => this._onMessage(deviceId, msg));
      client.on('close', () => this.emit('device-close', deviceId));
      await client.connect();
      await client.hello().catch(() => null);
      this.links.set(deviceId, client);
      this.coverQueues.set(info.camera, []);
    }
    return this;
  }

  /** 也可连接全部替身（含 floor UDP、inspector）。 */
  async connectAll() {
    for (const dev of this.fixture.devices) {
      if (this.links.has(dev.id)) continue;
      const addr = this.addresses.devices?.[dev.id];
      if (!addr) continue;
      const client = new DeviceClient({ id: dev.id, mode: addr.mode ?? dev.mode, port: addr.port, host: this.host });
      client.on('message', (msg) => this._onMessage(dev.id, msg));
      await client.connect();
      if (dev.mode !== 'udp') await client.hello().catch(() => null);
      this.links.set(dev.id, client);
    }
    return this;
  }

  _modeOf(deviceId) {
    return this.fixture.devices.find((d) => d.id === deviceId)?.mode ?? 'line';
  }

  /** 某摄像台断接/重启后，观察员用自己的新连接重新接触（不依赖维修台连接）。 */
  async reconnectCamera(camera) {
    const deviceId = DEVICE_BY_CAMERA[camera];
    const old = this.links.get(deviceId);
    if (old) old.close();
    const addr = this.addresses.devices?.[deviceId];
    const client = new DeviceClient({
      id: deviceId,
      mode: addr?.mode ?? this._modeOf(deviceId),
      port: addr.port,
      host: this.host,
    });
    client.on('message', (msg) => this._onMessage(deviceId, msg));
    client.on('close', () => this.emit('device-close', deviceId));
    await client.connect();
    await client.hello().catch(() => null);
    this.links.set(deviceId, client);
    this.coverQueues.set(camera, this.coverQueues.get(camera) ?? []);
    this.emit('reconnected', { camera, deviceId });
    return this;
  }

  _onMessage(deviceId, msg) {
    if (msg?.kind && msg.body && msg.device) {
      const env = msg;
      this.received.push({ deviceId, env, at: Date.now() });
      this.emit('envelope', env);
      if (env.kind === 'cover') {
        const camera = env.body.camera ?? Object.keys(DEVICE_BY_CAMERA).find((c) => DEVICE_BY_CAMERA[c] === deviceId);
        const queue = this.coverQueues.get(camera) ?? [];
        queue.push(env);
        this.coverQueues.set(camera, queue);
        this.emit('cover', env);
        const waiter = this.coverWaiters.shift();
        if (waiter && waiter.camera === camera) {
          clearTimeout(waiter.timer);
          waiter.resolve(env);
        } else if (waiter) {
          // 等的是别的相机，放回队首（简单处理：重新入列等待）。
          this.coverWaiters.unshift(waiter);
        }
      }
    }
  }

  /** 以观察员身份向某相机发取像请求，并等待独立推送的 cover。 */
  async capture(camera, { reason = `观察员 ${this.name} 发起复检取像`, timeout = 6000 } = {}) {
    const deviceId = DEVICE_BY_CAMERA[camera];
    const client = this.links.get(deviceId);
    if (!client) throw new Error(`观察员 ${this.name} 未连接 ${camera}`);
    const commandId = nextCommandId(`obs-${this.name}-capture`);
    const existing = this.coverQueues.get(camera) ?? [];
    if (existing.length) {
      const env = existing.shift();
      client.request({ op: 'inspect', id: commandId, camera, reason }, { timeout: 2000 }).catch(() => {});
      return env;
    }
    const envPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.coverWaiters.findIndex((w) => w.resolve === resolve);
        if (i >= 0) this.coverWaiters.splice(i, 1);
        reject(new Error(`观察员 ${this.name} 等待 ${camera} 影像超时`));
      }, timeout);
      this.coverWaiters.push({ camera, resolve, reject, timer });
    });
    await client.request({ op: 'inspect', id: commandId, camera, reason }, { timeout: Math.min(timeout, 4000) }).catch(() => {});
    return envPromise;
  }

  /** 直接调用摄像台的任意协议命令（hello/history/move/...）。 */
  call(deviceId, command, opts) {
    const client = this.links.get(deviceId);
    if (!client) throw new Error(`观察员 ${this.name} 未连接 ${deviceId}`);
    return client.request(command, opts);
  }

  history(camera, opts) {
    return this.links.get(DEVICE_BY_CAMERA[camera]).history(opts);
  }

  covers(camera) {
    return [...(this.coverQueues.get(camera) ?? [])];
  }

  close() {
    for (const c of this.links.values()) c.close();
    this.links.clear();
    this.removeAllListeners();
  }
}
