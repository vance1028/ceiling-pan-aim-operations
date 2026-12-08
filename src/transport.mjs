// 真实网络传输：按 docs/device.md 实现 line / binary / udp 三种设备协议，
// 以及台架控制器的 JSON 行协议。分块不等于消息边界，全部走 tools/bench 的编解码。

import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { frame, consume } from '../tools/bench.mjs';
import { HOST } from './config.mjs';

export class LinkClosedError extends Error {
  constructor(message = '设备连接已关闭') {
    super(message);
    this.code = 'LINK_CLOSED';
  }
}

export class RequestTimeoutError extends Error {
  constructor(id) {
    super(`设备请求超时: ${id}`);
    this.code = 'REQUEST_TIMEOUT';
  }
}

let commandSeq = 0;
export function nextCommandId(prefix = 'req') {
  commandSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${commandSeq}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 单个设备的一条逻辑连接（TCP 或 UDP），负责分帧与请求关联。 */
export class DeviceClient extends EventEmitter {
  constructor({ id, mode, port, host = HOST, timeout = 6000 }) {
    super();
    this.deviceId = id;
    this.mode = mode;
    this.port = port;
    this.host = host;
    this.timeout = timeout;
    this.socket = null;
    this.udp = null;
    this.connected = false;
    this.pending = new Map();
    this.lastMessageAt = 0;
  }

  async connect() {
    if (this.mode === 'udp') return this._connectUdp();
    return this._connectTcp();
  }

  _connectTcp() {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ port: this.port, host: this.host });
      this.socket = socket;
      const onError = (err) => {
        if (!this.connected) reject(err);
        this._failAll(new LinkClosedError(err.message));
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.removeListener('error', onError);
        socket.on('error', () => {});
        this.connected = true;
        const read = consume(this.mode, (message) => this._onMessage(message));
        socket.on('data', (block) => {
          try {
            read(block);
          } catch (err) {
            this.emit('protocol-error', err);
            socket.destroy();
          }
        });
        socket.on('close', () => {
          this.connected = false;
          this._failAll(new LinkClosedError());
          this.emit('close');
        });
        resolve();
      });
    });
  }

  async _connectUdp() {
    const udp = createSocket('udp4');
    this.udp = udp;
    udp.on('message', (buffer, rinfo) => {
      if (rinfo.address !== this.host) return;
      try {
        this._onMessage(JSON.parse(buffer.toString('utf8')));
      } catch (err) {
        this.emit('protocol-error', err);
      }
    });
    udp.on('error', (err) => this.emit('error', err));
    await new Promise((resolve) => udp.bind(0, this.host, resolve));
    this.connected = true;
    // UDP 必须在首次接收推送前发 op=listen（设备也接受 hello）。
    await this.request({ op: 'listen', id: nextCommandId('listen') }, { match: (m) => m.type === 'hello' });
    return this;
  }

  _onMessage(message) {
    this.lastMessageAt = Date.now();
    this.emit('message', message);
    if (message && typeof message.id === 'string' && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      if (!entry.match || entry.match(message)) {
        clearTimeout(entry.timer);
        this.pending.delete(message.id);
        entry.resolve(message);
      }
    }
  }

  _failAll(err) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  /** 发送一条命令并等待匹配应答；设备的 received 只表示收件，观测另推。 */
  request(command, { timeout = this.timeout, match = (m) => m.type === 'received' } = {}) {
    const msg = { ...command };
    if (!msg.id) msg.id = nextCommandId();
    if (!this.connected) return Promise.reject(new LinkClosedError('设备未连接'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(msg.id)) {
          this.pending.delete(msg.id);
          reject(new RequestTimeoutError(msg.id));
        }
      }, timeout);
      this.pending.set(msg.id, { resolve, reject, timer, match });
      try {
        this._write(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(msg.id);
        reject(err);
      }
    });
  }

  _write(message) {
    const payload = frame(message, this.mode);
    if (this.mode === 'udp') {
      this.udp.send(payload, 0, payload.length, this.port, this.host);
    } else {
      this.socket.write(payload);
    }
  }

  hello() {
    return this.request({ op: 'hello', id: nextCommandId('hello') }, { match: (m) => m.type === 'hello' });
  }

  history({ after = 0, boot } = {}) {
    return this.request(
      { op: 'history', id: nextCommandId('history'), after, ...(boot == null ? {} : { boot }) },
      { match: (m) => m.type === 'history', timeout: this.timeout },
    );
  }

  send(command) {
    const msg = { ...command };
    if (!msg.id) msg.id = nextCommandId();
    this._write(msg);
    return msg.id;
  }

  close() {
    this._failAll(new LinkClosedError('主动关闭'));
    this.connected = false;
    try {
      this.socket?.destroy();
    } catch {}
    try {
      this.udp?.close();
    } catch {}
    this.removeAllListeners();
  }
}

/** 台架控制器（JSON 行）。命令按序应答，用串行链保证请求/回复配对。 */
export class BenchController extends EventEmitter {
  constructor({ port, host = HOST, timeout = 8000 }) {
    super();
    this.port = port;
    this.host = host;
    this.timeout = timeout;
    this.socket = null;
    this.chain = Promise.resolve();
    this.pending = null;
    this.queue = [];
  }

  async connect() {
    const socket = createConnection({ port: this.port, host: this.host });
    this.socket = socket;
    await once(socket, 'connect');
    socket.on('error', (err) => this.emit('error', err));
    const read = consume('line', (message) => this._onMessage(message));
    socket.on('data', (block) => {
      try {
        read(block);
      } catch {
        socket.destroy();
      }
    });
    socket.on('close', () => {
      if (this.pending) this.pending.reject(new LinkClosedError('控制器连接关闭'));
      this.pending = null;
      this.emit('close');
    });
    return this;
  }

  _onMessage(message) {
    this.emit('message', message);
    if (this.pending && message.op === this.pending.op) {
      const { resolve, timer } = this.pending;
      clearTimeout(timer);
      this.pending = null;
      resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  call(command) {
    const run = this.chain.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new RequestTimeoutError(`controller:${command.op}`));
      }, this.timeout);
      this.pending = { op: command.op, resolve, reject, timer };
      this.socket.write(frame(command, 'line'));
    }));
    // 串行链不能因单次失败而断掉后续调用。
    this.chain = run.catch(() => {});
    return run;
  }

  advance(to) {
    return this.call({ op: 'advance', to });
  }

  inject(id, kind, body) {
    return this.call({ op: 'inject', id, kind, body });
  }

  isolate(id) {
    return this.call({ op: 'isolate', id });
  }

  connectDevice(id) {
    return this.call({ op: 'connect', id });
  }

  restart(id) {
    return this.call({ op: 'restart', id });
  }

  dropReply(id) {
    return this.call({ op: 'drop-reply', id });
  }

  requests() {
    return this.call({ op: 'requests' });
  }

  close() {
    try {
      this.socket?.destroy();
    } catch {}
    this.removeAllListeners();
  }
}
