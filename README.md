# 共轨检视相机的可达盲区与复检办理（Node.js 维修台）

封顶后的线槽由一条高架轨道上的两台可转向相机观察：车体同轨、不能互相越过，
共同区同一时刻只能容一台；遮挡会让视野缺掉支架底面，图像清晰也不代表这根线槽
被看全。本仓库在已有的**可联机现场替身与合成资料**（`tools/bench.mjs` +
`fixtures/station.json` + [设备通讯](docs/device.md)）之上，实现了维修台的
**实地观察与复检项目**：真实走 line / binary / udp 三种本地网络协议调用摄像台、
接收合成影像，把“可定位的取像”算清楚，并对同一新请求给出继续办理能力。

- 运行时：Node.js 22.14.0（见 `.nvmrc`），**零第三方依赖**。
- 所有现场资料均为合成图块（8 位灰度 base64）与本地坐标模拟，不接真实硬件。

## 快速开始

```bash
npm test          # node --test：台架协议测试 + 领域规则测试 + 端到端剧情/服务/CLI 测试（15 项）
npm run demo      # 运行完整剧情演练，37 项断言全过则退出码 0，并写 data/demo-report.json
```

启动维修台（默认在进程内启动四个替身，输出一行 `console-ready` JSON，含 TCP 控制端口与 Web 端口）：

```bash
npm run console
# 或：node tools/console.mjs serve --port 0 --web-port 0 --data data/console
```

也可以分两个进程，对接 README 原有台架：

```bash
npm run bench > /tmp/bench.addr.json     # 首行是 {"controller":port,"devices":{...}}
node tools/console.mjs serve --addresses /tmp/bench.addr.json --data data/console
node tools/console.mjs snapshot --addresses /tmp/bench.addr.json   # 读回历史并打印完整状态 JSON
```

打开 ready 行里的 `web` 地址即为 Web 维修台（态势面板 + JSON 操作框 + 合成图块缩略图，
纯 `node:http` 单文件页面）。外部脚本也可以直接连 `controlPort` 发 JSON 行命令
（协议见 [docs/console.md](docs/console.md)）。

## 剧情覆盖（`tools/demo.mjs`，`npm run demo` 可复演）

1. 推进台架时钟载入首批来件：老台 C1 的 `west/midwest` 基准柱端点标记、新台 C2 的
   位置区间/实际角、floor 的挡板 mask、inspector 的东端 held reserve、t=20 的 C2 cover。
2. 下四个观察请求（西端 `[10,16]`、中央窗口 `[18,22]` cutoff=41、东端 `[28,34]`
   latest=47/独立区间、东尾 `[34,35]` cutoff=40），开两张现地维修单。
3. 东端维修单凭 inspector 的 held 窗口 `E/eastOuter/[9,40]` 开独立复检；C2 变角
   补拍原 `blind:[31,32]`，重叠单元按同一坐标面去重，东端并集实证 6m。
4. 西端 C1 向西转向取像 `[10,16]`，西端维修单签收已交区间（证据含图块、`line`
   设备模式、原因、sha256、history 独立读回）。
5. 对中央请求给出 A/B 两条路径与取舍（`strategy` op）：A=C1 进共同区向中央移动找
   旧盲区，代价是 C2 依赖共同区角度的东端动作要等 C1 退（必要时按 `retreatM=5` 东退）；
   B=保住东端既有共同区阈值（C2 西缘 26 = 共同区东界 24 + `brakeM=2`），C1 先交独立
   西端，证明不了的中央点挂“现场确认”。
6. 吊装 `LIFT-1` 包络 `[19,25]+clearance` 与 C1 扫过路径 `[10,23]` 实际相交于
   `[18,23]` → 移动被拒绝且命令**不下发**；吊装期间 C2 连续帧与重复面影像仍被独立
   接收保存（重复影像全部判重，不凑面积）。
7. 吊装窗口过后 C1 中央移动通过校核并下发；移动中 `isolate` 断接，到达中央柱的标记
   与 `move-confirm` 先入设备日志；恢复接触后控制台重连、按 boot/序号 history 读回，
   老台以 `midwest(16)` 与 `central(20)` 双端点标记判定 `marker-boundary` 扫过；
   C1 随后取像实证中央 `[18,22]`。
8. 东尾截止已过 → `handoff-from-analysis` 生成下一班任务（带原因与下次动作）。
9. 旧端 `isolate → restart`（boot 5→6，日志清空）→ `connect`，控制台重连检出代次
   重置；现场更换新线槽 `ductA2 [10,23]`（`replaces: ductA`）并注入新 mask/新姿态/
   新图；`recompute` 按新资产范围与新图像重算中央，血缘同时保留旧 ductA 中央证据、
   移动扫过结论、西端已签收范围；换槽后新槽 `[10,11]` 边缘成为可追踪的下一次取证原因。
10. 两处观察员（`src/observer.mjs`）各自持有到两台相机的真实连接，全程收到 6 次影像；
    台架断接会关闭该设备全部 peer，观察员用 `reconnectCamera` 自行恢复后继续收图。

## 领域规则要点（`src/`）

- **坐标与网格**（`interval.mjs`）：轨道 `[0,45]`、共同区 `[16,24]`；1m 对齐网格；
  区间并/差/交；`[28,34] − blind[31,32]` 整齐得到 `[28,31]` 与 `[32,34]`。
- **车位能力差异**（`config.mjs`/`world.mjs`）：老台 C1 只给端点基准柱标记，按
  `MARKERS` 调查表（west=9/midwest=16/central=20/mideast=24/east=29）与标记对齐
  约定还原车体占路；新台 C2 给位置区间、实际角与连续帧。跨地标**不按趟数同步**，
  每个报告各自锚定基准柱；报告点与标杆偏差超过 `slipWarnM` 记录滑移并按标杆校正。
- **可定位取像**（`coverage.mjs`）：`cover.range` 只是标杆参考坐标，不等于批准面积。
  每条 cover 必须同时通过：位姿+实际云台角的投影一致性（`angleGainMPerDeg=0.16`，
  用 fixture 中 C2/angle22/range 中心31 标定）、基准柱坐标框架、取像时刻的 mask
  遮挡状态（`covered` 单元不计）、设备明报 `blind`、图块非空与 sha256、以及
  `history` 同代次同记录位的独立读回关联。计数以**坐标网格 × 面**为唯一键，
  同一面的重复影像只计一次（`newCells/duplicateCells` 同时留痕）。
- **办理分类**：每个请求段落到 `verified`（实物相机可定位实证）、
  `supplement-camera`（当前相机变角即可拍 / 需同轨另一台移动补拍）、
  `handoff-next-shift`（截止或窗口已过）、`field-confirm`（占路/遮挡/几何使当前
  无法实证）。`plan` 与 `strategyOptions` 始终给出 `canContinue:true`——已实证外侧与
  在手独立视证支撑继续办理，中心不确定单独挂起，不被一并停掉。
- **运动规划**（`planner.mjs`）：固定 C1 西/C2 东顺序、车体不得越过；车际与共同区
  边界保留 `brakeM=2` 制停余量；共同区正长度重叠的车至多一台；移动校核使用
  **当前占路→目标占路的外包络扫过路径**与吊装包络（含 clearance）求交，相交才拒；
  另校验轨道端点、设备在线状态。
- **扫过校验**（`sweep.mjs`）：新台连续区间帧做并集覆盖 + 帧间空洞，结论
  `swept/high`；老台仅有端点标记时要求必要参考段两端都有基准柱实到标记，结论
  `marker-boundary/endpoint`；记录缺失或代次 gap 时给 `incomplete/unknown` 并自动
  生成复查任务。
- **证据与血缘**（`evidence.mjs` + `world.journal`）：每条证据写
  `data/<run>/evidence/EV-*.json`（全量校验元数据）与 `EV-*.gray`（合成图原件），
  `journal.jsonl` 只追加记录拒动/移动/扫过/签收/换件/重算等事件；维修单交付记录
  保存证据 id、区间、设备模式、原因、图哈希；`requestProvenance` 可按请求追溯
  证据、交付、移动结论、任务与 trace。

## 目录

```
src/
  interval.mjs    区间/网格/集合运算
  config.mjs      fixture 解析、基准柱表、光学校核常数、设备↔相机映射
  transport.mjs   line/binary/udp 设备客户端（分帧/请求关联/重连原料）+ 控制器客户端
  evidence.mjs    合成图解码哈希、证据落盘、追加 journal
  world.mjs       现场状态摄入（pose/cover/mask/reserve/lift/asset）与位置/滑移
  coverage.mjs    cover 校验、去重、请求台账四类分类与 plan 数据
  planner.mjs     占路/顺序/共同区/制动/吊装/取像可行性规则
  sweep.mjs       移动后扫过段校验（连续帧 vs 端点标记）
  console.mjs     MaintenanceConsole 维修台门面（连接/取证/请求/移动/单据/交班/重算/报告）
  observer.mjs    FieldObserver 两处观察员客户端（可重连）
  service.mjs     TCP JSON 行控制服务 + op 分发（Web 复用）
  web.mjs         零依赖 Web 维修台（node:http 单页 + /api/*）
  index.mjs       库出口
tools/
  bench.mjs       既有联机台架（4 替身 + 控制器），未改协议
  console.mjs     维修台 CLI（serve / snapshot / demo）
  demo.mjs        37 项断言的完整剧情演练（可被测试直接调用）
test/
  bench.test.mjs  既有台架协议测试
  domain.test.mjs 纯领域规则测试（9 项）
  console.test.mjs 端到端：剧情复用、JSON 服务、drop-reply 连续帧、CLI 子进程（4 项）
fixtures/station.json  现场参数、设备端口模式、合成来件事件
docs/device.md         设备通讯协议（台架侧）
docs/console.md        维修台控制协议与库 API
```

## 与台架的协作约定

台架“不替运营人员决定物理结果”：`inspect`/`move` 等命令的 `received` 只表示收件，
实际观测由现场控制端用控制器 `inject`（或推进 `advance` 回放 `fixtures/events`）
独立推送。演练与测试中，脚本同时扮演现场侧：发出取像后注入对应的合成 cover/pose。
真实部署时把 `tools/bench.mjs` 替身替换为真实摄像台适配即可，维修台的协议客户端与
领域逻辑不变。
