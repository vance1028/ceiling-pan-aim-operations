// 维修台的 JSON 行控制服务：外部现场控制端/复检脚本可像操作台架控制器一样，
// 通过一条 TCP 连接逐行发命令、收 JSON 应答。每个请求带 id，应答原样带回。
// 操作分发器 dispatchConsoleOp 同时被 Web 面板（HTTP /api/op）复用。

import { createServer } from 'node:net';
import { consume } from '../tools/bench.mjs';
import { HOST } from './config.mjs';

// 控制通道是维修台自己的 JSON 行协议，不复用设备报文的 16KB 负载上限；
// 读侧仍用台架同款分帧器（控制请求均为小消息），写侧直接追加换行。
function writeLine(connection, payload) {
  connection.write(`${JSON.stringify(payload)}\n`);
}

export function startControlService(console_, { host = HOST, port = 0 } = {}) {
  const server = createServer((connection) => {
    const read = consume('line', (message) => {
      dispatchConsoleOp(console_, message)
        .then((payload) => {
          try {
            writeLine(connection, payload);
          } catch {}
        })
        .catch((err) => {
          try {
            writeLine(connection, { id: message?.id ?? null, ok: false, error: err.code || String(err.message) });
          } catch {}
        });
    });
    connection.on('data', (block) => {
      try {
        read(block);
      } catch {
        connection.destroy();
      }
    });
    connection.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        host,
        port: address.port,
        address: `${host}:${address.port}`,
        async close() {
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

/** 执行一条控制台操作，返回可 JSON 序列化的应答载荷。 */
export async function dispatchConsoleOp(c, msg) {
  const id = msg?.id ?? null;
  const ok = (data) => ({ id, ok: true, ...data });
  const fail = (error) => ({ id, ok: false, error: error.code || String(error.message) });

  switch (msg?.op) {
    case 'ping':
    case 'hello':
      return ok({ type: 'console-hello', simTime: c.world.simTime, devices: c.world.snapshot().devices.map((d) => ({ id: d.id, online: d.online, boot: d.boot, mode: d.mode })) });
    case 'state':
      return ok(await c.state());
    case 'report':
      return ok({ report: c.report() });
    case 'snapshot':
      return ok({ snapshot: c.world.snapshot() });

    // 观察请求
    case 'request-add':
    case 'create-request':
      return ok({ request: c.createRequest(msg.request ?? msg.spec ?? msg) });
    case 'analysis':
      return ok({ analysis: c.analysis(msg.requestId, msg.at) });
    case 'plan':
      return ok({ plan: c.plan(msg.requestId, { at: msg.at }) });
    case 'strategy':
      return ok({ strategy: c.strategyOptions(msg.requestId, { at: msg.at }) });
    case 'capture':
      return ok({ evidence: await c.capture({ camera: msg.camera, reason: msg.reason, requestId: msg.requestId, observerId: msg.observerId ?? 'service', timeout: msg.timeout ?? 6000 }) });

    // 台架编排（维修台代理现场控制器）
    case 'advance':
      return ok({ advance: await c.advance(msg.to) });
    case 'inject':
      return ok({ injected: await c.inject(msg.deviceId, msg.kind, msg.body ?? {}) });
    case 'isolate':
      return ok({ result: await c.isolate(msg.deviceId) });
    case 'connect-device':
      return ok({ result: await c.connectDevice(msg.deviceId) });
    case 'restart':
      return ok({ result: await c.restartDevice(msg.deviceId) });
    case 'drop-reply':
      return ok({ result: await c.dropReply(msg.deviceId) });
    case 'controller-requests':
      return ok({ requests: await c.controllerRequests() });
    case 'sync-history':
      return ok({ history: await c.syncHistoryAll() });
    case 'reconnect':
      return ok({ reconnect: await c.reconnectDevice(msg.deviceId) });

    // 移动与扫过
    case 'move':
      return ok(await c.move({ camera: msg.camera, target: msg.target, reason: msg.reason ?? '', requestId: msg.requestId, options: msg.options ?? {} }));
    case 'move-confirm':
      return ok({ move: await c.confirmMove(msg.moveId) });

    // 维修单 / 复检 / 交班
    case 'order-create':
      return ok({ order: c.createOrder(msg.order ?? msg) });
    case 'delivery-accept':
      return ok({ delivery: await c.acceptDelivery(msg.orderId, msg) });
    case 'recheck-start':
      return ok({ recheck: c.startRecheck(msg) });
    case 'recheck-evidence':
      return ok({ recheck: c.attachRecheckEvidence(msg.recheckId, msg.evidenceId) });
    case 'handoff':
      return ok({ tasks: c.handoff(msg) });
    case 'handoff-from-analysis':
      return ok({ tasks: c.handoffFromAnalysis(msg.requestId) });

    // 换线槽重算
    case 'asset-change':
      return ok({ asset: c.recordAssetChange(msg.body ?? msg) });
    case 'recompute':
      return ok({ recompute: c.recomputeRequest(msg.requestId) });

    case 'shutdown':
      return { id, ok: true, shuttingDown: true };
    default:
      return fail(Object.assign(new Error(`未知控制台操作: ${msg?.op}`), { code: 'UNKNOWN_OP' }));
  }
}
