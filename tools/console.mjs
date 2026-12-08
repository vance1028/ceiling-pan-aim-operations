#!/usr/bin/env node
// 维修台命令行入口。
//   node tools/console.mjs serve [--fixture fixtures/station.json] [--addresses addr.json]
//                                [--port 0] [--data data/console]
//       自带台架时会在进程内启动 tools/bench.mjs 的四个替身；
//       --addresses 指向 `npm run bench` 打印的地址 JSON 时对接已运行台架。
//   node tools/console.mjs snapshot --addresses addr.json [--data dir]
//   node tools/console.mjs demo
// 所有输出除 ready 行外都走 stderr，方便脚本解析 stdout 的 JSON。

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { start as startBench } from './bench.mjs';
import { parseFixture } from '../src/config.mjs';
import { MaintenanceConsole } from '../src/console.mjs';
import { startControlService } from '../src/service.mjs';
import { startWeb } from '../src/web.mjs';

const ROOT = new URL('..', import.meta.url);
const DEFAULT_FIXTURE = new URL('../fixtures/station.json', import.meta.url);
const DEFAULT_DATA = new URL('../data/console', import.meta.url).pathname;

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if ( token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) {
        args.flags[key] = next;
        i += 1;
      } else {
        args.flags[key] = true;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function usage() {
  return `共轨检视维修台（Node.js，零第三方依赖）

用法:
  node tools/console.mjs serve [选项]     启动维修台 JSON 行控制服务（默认自带台架）
  node tools/console.mjs snapshot --addresses <addr.json>
                                          对接运行中的台架，读回历史并打印完整状态 JSON
  node tools/console.mjs demo             运行完整剧情演练（断接/吊装/补拍/复检/换线槽）

serve 选项:
  --fixture <path>     台架资料（默认 fixtures/station.json）
  --addresses <path>   对接已运行 bench 的地址 JSON（不指定则进程内启动台架）
  --port <n>           控制服务端口（默认 0 = 随机端口）
  --web-port <n>       Web 维修台端口（默认 0 = 随机端口）；--no-web 关闭
  --host <host>        默认 127.0.0.1
  --data <dir>         证据/日志目录（默认 data/console）

控制协议：TCP 行分隔 JSON，请求带 id，op 包括
  ping state report request-add analysis plan capture advance inject
  isolate connect-device restart drop-reply reconnect sync-history
  move move-confirm order-create delivery-accept recheck-start
  recheck-evidence handoff handoff-from-analysis asset-change recompute shutdown
`;
}

async function loadAddresses(flags) {
  if (flags.addresses) {
    return JSON.parse(await readFile(flags.addresses, 'utf8'));
  }
  return null;
}

async function cmdServe(flags) {
  const fixturePath = flags.fixture ? pathToFileURL(flags.fixture).href : DEFAULT_FIXTURE;
  const fixture = parseFixture(JSON.parse(await readFile(fixturePath, 'utf8')));
  let bench = null;
  let addresses = await loadAddresses(flags);
  if (!addresses) {
    bench = await startBench(fixture.raw);
    addresses = bench.addresses;
  }
  const dataDir = flags.data && flags.data !== true ? String(flags.data) : DEFAULT_DATA;
  const console_ = await new MaintenanceConsole({ fixture, addresses, dataDir, host: flags.host ?? '127.0.0.1' }).start();
  const control = await startControlService(console_, { host: flags.host ?? '127.0.0.1', port: Number(flags.port ?? 0) });
  const web = flags['no-web'] ? null : await startWeb(console_, { host: flags.host ?? '127.0.0.1', port: Number(flags['web-port'] ?? 0) });

  const ready = {
    type: 'console-ready',
    control: control.address,
    controlPort: control.port,
    web: web?.address ?? null,
    webPort: web?.port ?? null,
    addresses,
    dataDir,
    ops: 'JSON lines over TCP; see README',
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
  process.stderr.write(`[console] 维修台控制服务 ${control.address}${web ? `；Web 维修台 ${web.address}` : ''}；证据目录 ${dataDir}\n`);

  const shutdown = async () => {
    process.stderr.write('[console] 关闭中…\n');
    await web?.close().catch(() => {});
    await control.close().catch(() => {});
    await console_.close().catch(() => {});
    await bench?.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function cmdSnapshot(flags) {
  const addresses = await loadAddresses(flags);
  if (!addresses) throw new Error('snapshot 需要 --addresses <bench 地址 JSON>');
  const fixture = parseFixture(JSON.parse(await readFile(DEFAULT_FIXTURE, 'utf8')));
  const dataDir = flags.data && flags.data !== true ? String(flags.data) : DEFAULT_DATA;
  const console_ = await new MaintenanceConsole({ fixture, addresses, dataDir, host: flags.host ?? '127.0.0.1' }).start();
  await console_.syncHistoryAll();
  const state = console_.state();
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
  await console_.close();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] ?? 'serve';
  if (command === 'help' || args.flags.help) {
    process.stdout.write(usage());
    return;
  }
  if (command === 'serve') return cmdServe(args.flags);
  if (command === 'snapshot') return cmdSnapshot(args.flags);
  if (command === 'demo') {
    const { runDemo } = await import('./demo.mjs');
    process.exitCode = await runDemo({ dataDir: args.flags.data ?? new URL('../data/demo', import.meta.url).pathname }) ? 0 : 1;
    return;
  }
  throw new Error(`未知命令: ${command}\n${usage()}`);
}

main().catch((err) => {
  process.stderr.write(`[console] 启动失败: ${err?.stack || err}\n`);
  process.exit(1);
});
