import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { start, frame, consume } from '../tools/bench.mjs';
import { parseFixture } from '../src/config.mjs';
import { MaintenanceConsole } from '../src/console.mjs';
import { FieldObserver } from '../src/observer.mjs';
import { BenchController } from '../src/transport.mjs';
import { startControlService } from '../src/service.mjs';
import { runDemo } from '../tools/demo.mjs';

const host = '127.0.0.1';
const fixtureRaw = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));
const fixture = parseFixture(fixtureRaw);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tmpData() {
  return mkdtemp(join(tmpdir(), 'ceiling-console-'));
}

function lineClient(port) {
  const socket = createConnection({ port, host });
  const queue = [];
  const waiters = [];
  socket.on('data', consume('line', (message) => {
    const idx = waiters.findIndex((w) => w.id === message.id);
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(message);
    } else {
      queue.push(message);
    }
  }));
  return {
    connect: () => once(socket, 'connect'),
    call(message, timeout = 5000) {
      const id = message.id ?? `t-${Math.random().toString(36).slice(2)}`;
      const payload = { ...message, id };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.id === id);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`line client 超时: ${message.op}`));
        }, timeout);
        waiters.push({ id, resolve, reject, timer });
        socket.write(frame(payload, 'line'));
      });
    },
    close() { socket.destroy(); },
  };
}

test('完整业务剧情在真实网络台架上全部通过（37 项检查）', async () => {
  const dir = await tmpData();
  try {
    const ok = await runDemo({ dataDir: dir, verbose: false });
    assert.equal(ok, true, 'demo 剧情存在未通过检查');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('JSON 行控制服务支持外部驱动的请求/计划/快照', async () => {
  const dir = await tmpData();
  const bench = await start(fixtureRaw);
  const cons = await new MaintenanceConsole({ fixture, addresses: bench.addresses, dataDir: dir }).start();
  const svc = await startControlService(cons, { port: 0 });
  const client = lineClient(svc.port);
  try {
    await client.connect();
    const ping = await client.call({ op: 'ping' });
    assert.equal(ping.ok, true);
    assert.equal(ping.type, 'console-hello');

    const add = await client.call({ op: 'request-add', request: { id: 'svc-central', area: [18, 22], cutoff: 41 } });
    assert.equal(add.ok, true);
    assert.equal(add.request.id, 'svc-central');

    const plan = await client.call({ op: 'plan', requestId: 'svc-central', at: 28 });
    assert.equal(plan.ok, true);
    assert.equal(plan.plan.continuation.canContinue, true);
    assert.ok(plan.plan.actions.some((a) => a.type === 'capture' && a.camera === 'C1'));

    const state = await client.call({ op: 'state' });
    assert.equal(state.ok, true);
    assert.equal(state.snapshot.simTime, 0);
    assert.ok(state.snapshot.devices.length === 4);

    const unknown = await client.call({ op: 'nope' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'UNKNOWN_OP');
  } finally {
    client.close();
    await svc.close();
    await cons.close();
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('drop-reply 丢失应答时移动命令仍已达设备；重连读回连续帧判定扫过', async () => {
  const dir = await tmpData();
  const bench = await start(fixtureRaw);
  const cons = await new MaintenanceConsole({ fixture, addresses: bench.addresses, dataDir: dir }).start();
  try {
    await cons.advance(5); // 产出 C1 t=2、C2 t=5 初始 pose
    await sleep(120);
    await cons.settle();

    await cons.dropReply('rail-new');
    const moved = await cons.move({ camera: 'C2', target: [25, 28], reason: 'C2 连续帧扫段', requestId: null });
    assert.equal(moved.ok, true);
    const move = moved.move;
    assert.ok(['ack-lost-link-closed', 'ack-timeout', 'acknowledged'].includes(move.status), move.status);

    // 断线期间现场注入三帧连续位置区间（只进设备日志，推不到旧连接）。
    for (const [at, interval] of [[31, [25.5, 28.5]], [32, [25.2, 28.2]], [33, [25, 28]]]) {
      await cons.inject('rail-new', 'pose', {
        camera: 'C2', boot: 10, rail: 'lower', position: interval, angle: 24, seenMarker: null, frame: 'continuous',
      });
      // inject 的 at 取台架当前时钟（5），这里用信封体顺序即可；推进时钟不影响报告序列。
      void at;
    }

    const controllerReqs = await cons.controllerRequests();
    assert.ok(controllerReqs.requests.some((r) => r.device === 'rail-new' && r.command?.op === 'move' && r.command?.id === move.commandId),
      '移动命令必须真实到达 rail-new（即便应答被丢弃）');

    const verified = await cons.confirmMove(move.id);
    assert.equal(verified.verdict.status, 'swept');
    assert.equal(verified.verdict.confidence, 'high');
    assert.equal(verified.verdict.continuousFrames, 3);
    assert.ok(verified.reconnect.history.events.length >= 3);
  } finally {
    await cons.close();
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI serve 子进程启动并响应 JSON 行控制', async (t) => {
  const dir = await tmpData();
  const child = spawn(process.execPath, ['tools/console.mjs', 'serve', '--port', '0', '--data', dir], {
    cwd: '/workspace',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (b) => { stdout += b.toString(); });
  child.stderr.on('data', (b) => { stderr += b.toString(); });
  t.after(async () => {
    child.kill('SIGTERM');
    await once(child, 'exit').catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const readyLine = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const tick = setInterval(() => {
      const line = stdout.split('\n').find((l) => l.trim().startsWith('{') && l.includes('console-ready'));
      if (line) { clearInterval(tick); resolve(JSON.parse(line)); }
      else if (Date.now() > deadline) { clearInterval(tick); reject(new Error(`CLI 未输出 ready。stderr=${stderr}\nstdout=${stdout}`)); }
    }, 50);
  });
  assert.equal(readyLine.type, 'console-ready');
  assert.ok(readyLine.controlPort > 0);
  assert.ok(readyLine.addresses.devices['rail-old'].port > 0);

  const client = lineClient(readyLine.controlPort);
  await client.connect();
  const pong = await client.call({ id: 'cli-ping', op: 'ping' });
  assert.equal(pong.ok, true);
  const added = await client.call({ id: 'cli-req', op: 'request-add', request: { id: 'cli-one', area: [12, 15] } });
  assert.equal(added.ok, true);
  assert.equal(added.request.area.lo, 12);
  client.close();
});

test('两处观察员各自调用摄像台取像，同一影像独立 fan-out 到两边', async () => {
  const bench = await start(fixtureRaw);
  const obsA = await new FieldObserver({ name: '观察员甲', addresses: bench.addresses, fixture }).connectCameras();
  const obsB = await new FieldObserver({ name: '观察员乙', addresses: bench.addresses, fixture }).connectCameras();
  const ctrl = new BenchController({ port: bench.addresses.controller });
  await ctrl.connect();
  try {
    const capA = obsA.capture('C2', { reason: '观察员甲真实调用 inspect' });
    const capB = obsB.capture('C2', { reason: '观察员乙真实调用 inspect' });
    await sleep(150);
    await ctrl.inject('rail-new', 'cover', {
      asset: 'ductB', camera: 'C2', position: [26, 29], angle: 22,
      range: [28, 34], blind: [31, 32], image: 'AAUHCQ==',
    });
    const envA = await capA;
    const envB = await capB;
    assert.equal(envA.kind, 'cover');
    assert.equal(envB.kind, 'cover');
    assert.equal(envA.body.image, 'AAUHCQ==');
    assert.ok(obsA.received.some((r) => r.env.kind === 'cover'));
    assert.ok(obsB.received.some((r) => r.env.kind === 'cover'));
    const historyA = await obsA.history('C2', { after: 0 });
    assert.ok(historyA.events.some((e) => e.kind === 'cover'));
    // 两个观察员的 inspect 命令都被台架真实记录。
    const reqs = await ctrl.requests();
    const inspects = reqs.requests.filter((r) => r.command?.op === 'inspect');
    assert.ok(inspects.length >= 2, `inspect 请求数=${inspects.length}`);
  } finally {
    ctrl.close();
    obsA.close();
    obsB.close();
    await bench.close();
  }
});
