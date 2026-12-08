// 零依赖 Web 维修台：一个只读态势面板 + 通用操作框，复用同一个控制台与操作分发器。
// 图像缩略图直接读 EvidenceStore 落盘的合成 8 位灰度 .gray 字节。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { dispatchConsoleOp } from './service.mjs';
import { HOST } from './config.mjs';

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>共轨检视维修台</title>
<style>
  :root { --bg:#0f1420; --panel:#171e2e; --line:#273149; --txt:#e6ecf8; --mut:#93a0bd;
          --ok:#35d07f; --warn:#ffb020; --bad:#ff5d6c; --info:#5aa9ff; --chip:#222c44; }
  * { box-sizing:border-box; }
  body { margin:0; font:13px/1.5 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
         background:var(--bg); color:var(--txt); }
  header { padding:14px 20px; border-bottom:1px solid var(--line); display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
  header h1 { font-size:17px; margin:0; }
  .clock { font-variant-numeric:tabular-nums; color:var(--info); }
  .dot { display:inline-block; width:9px; height:9px; border-radius:50%; margin-right:6px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(360px,1fr)); gap:14px; padding:16px 20px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .panel h2 { font-size:13px; margin:0 0 10px; color:var(--mut); letter-spacing:.08em; text-transform:uppercase; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th,td { text-align:left; padding:5px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--mut); font-weight:600; }
  .chip { display:inline-block; padding:1px 8px; border-radius:999px; background:var(--chip); border:1px solid var(--line); margin:1px 2px; white-space:nowrap; }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); } .info { color:var(--info); }
  .bar { height:7px; background:#0c111d; border-radius:4px; overflow:hidden; display:flex; min-width:90px; }
  .bar i { display:block; height:100%; }
  .muted { color:var(--mut); }
  .run { font-family:ui-monospace,Menlo,Consolas,monospace; font-size:11px; }
  .thumb { image-rendering:pixelated; border:1px solid var(--line); border-radius:3px; background:#000; }
  textarea { width:100%; min-height:64px; background:#0c111d; color:var(--txt); border:1px solid var(--line);
             border-radius:8px; padding:8px; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:12px; }
  button { background:var(--info); color:#06101f; border:0; border-radius:7px; padding:6px 12px; font-weight:700;
           cursor:pointer; margin:4px 4px 0 0; }
  button.ghost { background:var(--chip); color:var(--txt); border:1px solid var(--line); font-weight:600; }
  #opout { white-space:pre-wrap; word-break:break-all; max-height:220px; overflow:auto; background:#0c111d;
           border:1px solid var(--line); border-radius:8px; padding:8px; margin-top:8px; font-size:11px; }
  .full { grid-column:1/-1; }
  details { margin-top:6px; } summary { cursor:pointer; color:var(--info); }
  .tag-status { font-weight:700; }
</style>
</head>
<body>
<header>
  <h1>🛠 共轨检视维修台</h1>
  <span class="clock">模拟时钟 t=<b id="clock">–</b></span>
  <span id="conn"></span>
  <span class="muted" style="margin-left:auto">合成图块 · 本地坐标 · 零第三方依赖</span>
</header>
<div class="grid">
  <section class="panel">
    <h2>轨上相机与车位</h2>
    <table id="cameras"><thead><tr><th>相机</th><th>能力</th><th>实际占路</th><th>参考点/角</th><th>基准柱/滑移</th><th>状态</th></tr></thead><tbody></tbody></table>
  </section>
  <section class="panel">
    <h2>设备链路</h2>
    <table id="devices"><thead><tr><th>设备</th><th>协议</th><th>boot</th><th>在线</th><th>记录位</th></tr></thead><tbody></tbody></table>
  </section>
  <section class="panel full">
    <h2>观察请求台账（已实证 / 另一台补拍 / 下一班 / 现场确认）</h2>
    <div id="requests"></div>
  </section>
  <section class="panel">
    <h2>已交证据（图块·设备模式·原因）</h2>
    <table id="evidence"><thead><tr><th>ID</th><th>相机/模式</th><th>t</th><th>实证段</th><th>新/重单元</th><th>读回</th><th>图块</th></tr></thead><tbody></tbody></table>
  </section>
  <section class="panel">
    <h2>维修单 · 复检 · 交付</h2>
    <div id="orders"></div>
  </section>
  <section class="panel">
    <h2>移动单与扫过校验</h2>
    <table id="moves"><thead><tr><th>ID</th><th>相机</th><th>状态</th><th>目标/结论</th></tr></thead><tbody></tbody></table>
    <h2 style="margin-top:14px">下一班任务</h2>
    <div id="tasks"></div>
  </section>
  <section class="panel">
    <h2>现场遮挡 / 预留窗口 / 吊装</h2>
    <div id="field"></div>
  </section>
  <section class="panel full">
    <h2>操作框（JSON op，复用控制协议）</h2>
    <textarea id="optext">{"op":"ping"}</textarea>
    <button onclick="runOp()">执行 op</button>
    <button class="ghost" onclick="setOp({'op':'sync-history'})">sync-history</button>
    <button class="ghost" onclick="setOp({'op':'report'})">report</button>
    <button class="ghost" onclick="refresh()">立即刷新</button>
    <div id="opout">等待操作…</div>
  </section>
</div>
<script>
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const rng = (r) => r ? '['+r.lo+','+r.hi+']' : '–';
function chips(arr, cls='chip') { return (arr||[]).map(x => '<span class="'+cls+'">'+esc(typeof x==='string'?x:JSON.stringify(x))+'</span>').join(''); }
async function refresh() {
  try {
    const r = await fetch('/api/state');
    const data = await r.json();
    render(data);
    $('#conn').innerHTML = '<span class="dot" style="background:var(--ok)"></span>已连接';
  } catch (e) {
    $('#conn').innerHTML = '<span class="dot" style="background:var(--bad)"></span>面板连接失败';
  }
}
function render(state) {
  const s = state.snapshot, rep = state.report;
  $('#clock').textContent = s.simTime;
  $('#cameras tbody').innerHTML = Object.values(s.cameras).map(c => {
    const gen = c.generation==='old' ? '老台·端点标记' : c.generation==='new' ? '新台·区间/连续帧' : c.generation;
    const slip = c.slip ? '<span class="warn">滑移'+c.slip.delta+'m</span>' : '–';
    const marker = c.marker ? c.marker.name+'@'+c.marker.x : '–';
    return '<tr><td><b>'+esc(c.camera)+'</b><br><span class="muted">'+esc(c.deviceId)+'</span></td>'+
      '<td>'+esc(gen)+'</td><td class="run">'+rng(c.occupied)+'</td>'+
      '<td class="run">ref='+c.reference+'<br>角='+(c.angle??'–')+'°</td>'+
      '<td>'+marker+'<br>'+slip+'</td>'+
      '<td>'+(c.online?'<span class="ok">●在线</span>':'<span class="bad">●离线</span>')+'</td></tr>';
  }).join('');
  $('#devices tbody').innerHTML = s.devices.map(d => '<tr><td>'+esc(d.id)+'</td><td>'+esc(d.mode)+'</td><td>'+d.boot+'</td>'+
    '<td>'+(d.online?'<span class="ok">是</span>':'<span class="bad">否</span>')+'</td><td>'+d.lastSeq+'</td></tr>').join('');

  $('#requests').innerHTML = rep.requests.map(q => {
    const tot = q.stats.targetLength || 1;
    const v = q.stats.verifiedLength, g = q.stats.gapLength || 0;
    const bar = '<div class="bar" title="实证 '+v+'m / 目标 '+tot+'m"><i style="width:'+(100*v/tot)+'%;background:var(--ok)"></i>'+
      '<i style="width:'+(100*Math.min(g,tot)/tot)+'%;background:var(--warn)"></i></div>';
    const list = (title, arr, cls, fn) => arr.length ? '<div style="margin-top:6px"><span class="'+cls+'">'+title+' ('+arr.length+')</span> '+
      arr.map(fn).join('')+'</div>' : '';
    return '<details open style="margin-bottom:8px"><summary><b>'+esc(q.id)+'</b> '+esc(q.title)+' <span class="muted">'+rng(q.area)+
      (q.cutoff? ' cutoff='+q.cutoff : '')+(q.latest? ' latest='+q.latest : '')+'</span> '+bar+
      ' <span class="ok">实证 '+v+'m</span></summary><div style="padding:6px 4px">'+
      list('已实证', q.provenByPhysicalCameras, 'ok', x => '<span class="chip ok">'+esc(x.assetId)+' '+rng(x.interval)+' '+chips(x.cameras)+'</span>')+
      list('另一台补拍', q.supplementByOtherCamera, 'warn', x => '<span class="chip warn">'+esc(x.assetId)+' '+rng(x.interval)+' → '+esc(x.action?.camera??'')+' ('+esc(x.action?.kind??'')+')<br><span class="muted">'+esc(x.reason)+'</span></span>')+
      list('下一班', q.handoffNextShift, 'info', x => '<span class="chip info">'+esc(x.assetId)+' '+rng(x.interval)+'<br><span class="muted">'+esc(x.reason)+'</span></span>')+
      list('现场确认', q.fieldConfirm, 'bad', x => '<span class="chip bad">'+esc(x.assetId)+' '+rng(x.interval)+'<br><span class="muted">'+esc(x.reason)+'</span></span>')+
      '<div class="muted" style="margin-top:4px">继续办理: '+esc(q.continuation.principle)+'</div></div></details>';
  }).join('');

  $('#evidence tbody').innerHTML = s.evidences.map(e => '<tr><td class="run" title="'+esc(e.id)+'">'+esc(e.id.slice(0,14))+'…</td>'+
    '<td>'+esc(e.camera)+'<br><span class="muted">'+esc(e.device)+' / '+esc(e.mode??'')+' / boot'+(e.boot??'?')+'</span></td><td>'+e.simAt+'</td>'+
    '<td class="run">'+chips(e.provenRuns.map(r=>r.lo+'-'+r.hi))+'<br><span class="muted">'+e.provenLength+'m</span></td>'+
    '<td class="run">新单元 '+ (e.newCells||[]).length + '<br>重复 '+(e.duplicateCells||[]).length+'</td>'+
    '<td>'+(e.readback?.found?'<span class="ok">读回✓</span>':e.readback?.checked?'<span class="warn">读回?'+esc(String(e.readback.gap))+'</span>':'<span class="muted">–</span>')+'</td>'+
    '<td><canvas class="thumb" width="96" height="24" data-ev="'+esc(e.id)+'"></canvas></td></tr>').join('');
  document.querySelectorAll('canvas[data-ev]').forEach(drawThumb);

  $('#orders').innerHTML = (s.orders||[]).map(o => '<div style="margin-bottom:8px"><span class="chip">'+esc(o.id)+'</span> <b>'+esc(o.title)+'</b> <span class="muted">['+esc(o.side)+'] '+esc(o.status)+'</span>'+
    '<div class="muted">交付 '+o.deliveryIds.length+' · 复检 '+o.recheckIds.length+'</div></div>').join('') +
    (rep.deliveries||[]).map(d => '<div class="run" style="margin:2px 0"><span class="ok">签收 '+esc(d.orderId)+'</span> '+chips(d.intervals.map(r=>r.lo+'-'+r.hi))+' 模式 '+chips(d.deviceModes)+'</div>').join('');
  $('#moves tbody').innerHTML = (rep.moves||[]).map(m => '<tr><td class="run">'+esc(m.id)+'</td><td>'+esc(m.camera)+'</td>'+
    '<td><span class="tag-status '+(m.status==='swept'||m.status==='marker-boundary'?'ok':m.status==='incomplete'?'bad':'warn')+'">'+esc(m.status)+'</span></td>'+
    '<td class="run">'+rng(m.target)+(m.verdict? '<br><span class="muted">'+esc(m.verdict.status)+': '+esc(m.verdict.detail)+'</span>':'')+'</td></tr>').join('');
  $('#tasks').innerHTML = (s.tasks||[]).map(t => '<div class="chip '+(t.status==='handed-off'?'info':'warn')+'">'+esc(t.id)+' '+rng(t.interval)+' — '+esc(t.reason)+'</div>').join('') || '<span class="muted">无</span>';
  $('#field').innerHTML =
    '<div class="muted">遮挡 mask：</div>'+ (s.masks||[]).map(m => '<div class="run"><span class="chip '+(m.status==='covered'?'bad':'ok')+'">'+esc(m.status)+'</span> '+esc(m.region[0])+'-'+esc(m.region[1])+' t['+m.from+','+m.to+'] @'+m.at+'</div>').join('') +
    '<div class="muted" style="margin-top:6px">预留 reserve：</div>'+ (s.reserves||[]).map(r => '<div class="run"><span class="chip">'+esc(r.operator)+' '+esc(r.zone)+' '+esc(r.phase)+' ['+r.begin+','+r.end+']</span></div>').join('') +
    '<div class="muted" style="margin-top:6px">吊装 lift：</div>'+ (s.lifts||[]).map(l => '<div class="run"><span class="chip '+(l.status==='clear'?'ok':'bad')+'">'+esc(l.id)+' '+esc(l.status)+'</span> zone '+rng({lo:l.zone?.[0],hi:l.zone?.[1]})+' ['+l.from+','+l.to+'] clr='+l.clearance+'</div>').join('') || '<span class="muted">无</span>';
}
async function drawThumb(canvas) {
  const id = canvas.dataset.ev;
  try {
    const buf = await (await fetch('/api/evidence/'+encodeURIComponent(id)+'/gray')).arrayBuffer();
    const bytes = new Uint8Array(buf);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle='#000'; ctx.fillRect(0,0,canvas.width,canvas.height);
    const w = Math.max(1, Math.min(bytes.length, 48));
    const cw = canvas.width / w;
    for (let i=0;i<bytes.length && i<48;i++) {
      const v = bytes[i];
      ctx.fillStyle = 'rgb('+v+','+v+','+v+')';
      ctx.fillRect(Math.floor(i*cw), 2, Math.ceil(cw)+1, canvas.height-4);
    }
  } catch {}
}
function setOp(obj){ $('#optext').value = JSON.stringify(obj); }
async function runOp() {
  let msg;
  try { msg = JSON.parse($('#optext').value); } catch(e) { $('#opout').textContent = 'JSON 解析失败: '+e.message; return; }
  $('#opout').textContent = '执行中…';
  try {
    const r = await fetch('/api/op', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(msg) });
    const data = await r.json();
    $('#opout').textContent = JSON.stringify(data, null, 2).slice(0, 6000);
    refresh();
  } catch (e) { $('#opout').textContent = '请求失败: '+e.message; }
}
refresh(); setInterval(refresh, 2000);
</script>
</body>
</html>`;

export function startWeb(console_, { host = HOST, port = 0 } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://' + host);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(PAGE);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const state = await console_.state();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(state));
        return;
      }
      const grayMatch = /^\/api\/evidence\/([^/]+)\/gray$/.exec(url.pathname);
      if (req.method === 'GET' && grayMatch) {
        const id = decodeURIComponent(grayMatch[1]);
        const ev = console_.world.evidences.find((e) => e.id === id);
        if (!ev?.image?.file) { res.writeHead(404); res.end('no image'); return; }
        const file = normalize(join(console_.store.evidenceDir, ev.image.file));
        if (!file.startsWith(console_.store.evidenceDir)) { res.writeHead(403); res.end(); return; }
        const buf = await readFile(file);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(buf);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/op') {
        const body = await readBody(req, 1 << 20);
        const msg = JSON.parse(body || '{}');
        const payload = await dispatchConsoleOp(console_, msg);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not-found' }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        host,
        port: address.port,
        address: `http://${host}:${address.port}/`,
        async close() { await new Promise((done) => server.close(done)); },
      });
    });
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体超长')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
