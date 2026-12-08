# 维修台控制协议与库 API

维修台（`tools/console.mjs serve`）暴露两个本地接口：

- **TCP JSON 行控制服务**：端口在 ready 行 `controlPort`（默认随机，绑定 `127.0.0.1`）。
  每行一个 UTF-8 JSON 请求，必须带字符串 `id`，应答原样带回 `id` 与 `ok`。
- **Web 维修台 / HTTP API**：ready 行 `web`（默认随机端口）。`GET /` 是面板；
  `GET /api/state` 返回 `console.state()`；`POST /api/op` 接收与 TCP 相同的 op 消息；
  `GET /api/evidence/<EV-id>/gray` 返回落盘的合成灰度原图。

CLI：

```bash
node tools/console.mjs serve [--fixture path] [--addresses addr.json]
                            [--port n] [--web-port n] [--no-web] [--data dir] [--host 127.0.0.1]
node tools/console.mjs snapshot --addresses addr.json [--data dir]
node tools/console.mjs demo
```

不指定 `--addresses` 时，`serve` 在进程内启动 `tools/bench.mjs` 台架；指定时对接
`npm run bench` 打印的地址 JSON（`{controller, devices:{id:{port,mode}}}`）。

## op 目录（请求 → 主要应答字段）

| op | 参数 | 说明 |
| --- | --- | --- |
| `ping` / `hello` | – | 控制台与设备 boot 概览 |
| `state` | – | `{snapshot, report}` 全量状态 |
| `report` | – | 面向办理的总报告（请求四类清单/单据/移动/任务/证据） |
| `snapshot` | – | `world.snapshot()` 原始领域状态 |
| `request-add` | `request:{id,area:[lo,hi],cutoff?,latest?,prefer?,independent?}` | 下一个新观察请求 |
| `analysis` | `requestId, at?` | 坐标网格台账分析（runs/stats） |
| `plan` | `requestId, at?` | 四类清单 + 可执行 actions + continuation |
| `strategy` | `requestId, at?` | A/B 路径取舍（移动校核与代价） |
| `capture` | `camera:"C1\|C2", reason, requestId?, observerId?, timeout?` | 向摄像台发 `inspect`，等待独立 cover，校验落盘并返回证据 |
| `advance` | `to` | 经控制器推进台架模拟时钟并回放事件 |
| `inject` | `deviceId, kind, body` | 注入新原始来件（pose/cover/mask/reserve/lift/asset-change/move-confirm…） |
| `isolate` / `connect-device` / `restart` / `drop-reply` | `deviceId` | 断接 / 重新接触 / 单设备重启（boot+1、清日志）/ 丢弃下条接收确认 |
| `controller-requests` | – | 台架记录的各设备真实收到的请求 |
| `sync-history` | – | 用当前代次 history 读回补漏（去重） |
| `reconnect` | `deviceId` | 控制台重连该设备并按 lastSeq/boot 读回 |
| `move` | `camera, target(数字或[lo,hi]), reason, requestId?` | 规则校核通过才下发 `move`；被拒返回 `{ok:false,rejected:true,check}`，不下发 |
| `move-confirm` | `moveId` | 收到移动确认后重连 + 扫过校验，返回更新后的 move（含 verdict） |
| `order-create` | `{id,side,title}` | 建现地维修单 |
| `delivery-accept` | `orderId, evidenceIds[], intervals?, requestId?, note?` | 维修单接受已交区间（保存模式/原因/哈希） |
| `recheck-start` | `orderId, area, zone?` | 开独立复检会话（关联 held reserve 窗口） |
| `recheck-evidence` | `recheckId, evidenceId` | 把新证据挂到复检并给出新增/重复单元 |
| `handoff` | `{requestId?, items:[{interval,reason,requiredAction,deadline?}]}` | 生成下一班任务 |
| `handoff-from-analysis` | `requestId` | 把分析中的过期段自动交班 |
| `asset-change` | `body:{id,replaces,from,to,version,label}` | 记录换线槽/新资产版本 |
| `recompute` | `requestId` | 按当前资产与证据重算范围并返回 provenance 血缘 |

## 最小脚本示例（Node.js，零依赖）

```js
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from './tools/bench.mjs';
import { parseFixture } from './src/config.mjs';
import { MaintenanceConsole } from './src/console.mjs';
import { startControlService } from './src/service.mjs';

const fixture = parseFixture(JSON.parse(await readFile('fixtures/station.json', 'utf8')));
const bench = await start(fixture.raw);
const cons = await new MaintenanceConsole({
  fixture, addresses: bench.addresses,
  dataDir: await mkdtemp(join(tmpdir(), 'cc-')),
}).start();
const svc = await startControlService(cons, { port: 0 });

await cons.advance(28);                 // 回放 fixture 事件
cons.createRequest({ id: 'central', area: [18, 22], cutoff: 41 });
console.log(JSON.stringify(cons.plan('central').continuation, null, 2));

// 现场侧注入一枚 cover（真实流程由摄像台/现场控制端产生）：
const cap = cons.capture({ camera: 'C1', reason: '中央补拍', requestId: 'central' });
await new Promise(r => setTimeout(r, 100));
await cons.inject('rail-old', 'cover', { asset:'ductA', camera:'C1',
  position:[17,23], angle:12, range:[18,22], blind:[], image:'AQIDBAU=' });
const ev = await cap;
console.log(ev.validation.provenRuns, ev.readback);

await svc.close(); await cons.close(); await bench.close();
```

也可以直接使用库 API：`import { MaintenanceConsole, FieldObserver, checkMove, analyzeRequest } from './src/index.mjs'`。

## 数据落盘

```
<dataDir>/
  journal.jsonl              只追加业务事件（证据保存/拒动/移动/扫过/签收/换件/重算）
  evidence/
    EV-XXXXXXXX.json         证据全量元数据：设备 id/mode/boot、原因、请求、
                             位姿、校验明细（逐单元状态/问题/几何）、claim 新重、读回结果
    EV-XXXXXXXX.gray         合成 8 位灰度图块原始字节（sha256 记录在 JSON）
```

`npm run demo` 默认使用 `data/demo/` 与 `data/demo-report.json`；`npm test` 全部使用
`os.tmpdir()` 下的临时目录，不污染工作区（`data/` 已在 `.gitignore`）。
