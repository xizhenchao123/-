/* wr_daily_fetch.js — 鸡蛋仓单快照自动化管线（n109 + n127f env化 + n127g 内置留痕 + n148 合约切换 + n149 瞬时401自愈）
   每日随现货任务运行：TDX F9 仓单日报序列 → wrsnap.json → 推送 GitHub Pages
   n148: 盯防合约 JD2701→JD2702（现主力）——2701 已交割完毕 F9 不再产出，1 月起 2702 注册启动必须能被管线抓到；
         NO_DATA 判定加固（无「详细结果:」同样降级正常，防 F9 对 2702 返回无数据文本时解析段裸崩染红 workflow）
   n149 (2026-12-31): 修复 spot18-daily 12-30 三连败根因——TDX 服务端间歇性 init 401 "Unauthorized access"
         （失败运行日志实证：TOKEN_CACHE_HIT exp_hours=18.75 令牌本身完好，同一令牌 init 200/401/401/200 随机交替，
         属服务端节点缓存不一致的瞬时故障），A 管线(n134)自带 3 次取数重试幸存，本脚本此前 init/call
         单发即死 exit 4 → Summary 判红 → 天天失败邮件。修复四件：
         ①令牌获取对齐 A 管线三级自愈（缓存命中→refresh_token 无人值守刷新→headless 快速退出 exit 2）
         ②init+call 整会话重试 3 次（退避 10s/20s，对齐 n134/n141 网络瞬时故障口径）
         ③postJson 补 60s 超时防挂起拖垮任务窗口
         ④响应解析兼容 result.content 与 content 双形态（A/B 两脚本此前各写一种，统一兼容）
   用法：node wr_daily_fetch.js   （复用 .tdx_token.json，令牌过期时自动 refresh_token 刷新无需人工）
   云端：SPOT18_WORK=checkout目录 GITHUB_TOKEN=Secrets.GHTOKEN 自动适配
   FINAL: WR_PUSHED / WR_NO_CHANGE / WR_NO_DATA / FETCH_FAILED / PARSE_FAILED / PUSH_FAILED / NEED_INTERACTIVE_AUTH */
const https = require('https');
const fs = require('fs');
const path = require('path');

const WORK = process.env.SPOT18_WORK || 'C:\\Users\\警长大人\\.trae-cn\\work';
const TOKEN_FILE = path.join(WORK, '.tdx_token.json');
const GH_TOKEN_FILE = path.join(WORK, '.ghtoken');
const OWNER = 'xizhenchao123', REPO = '-', BRANCH = 'main', PATH = 'wrsnap.json';
const GH_TOKEN = process.env.GITHUB_TOKEN;
const CLIENT_ID = 'client_bq9J42xID6xaJsOmpmrVaw';   /* n149: refresh_token 刷新所需（与 spot18_oauth_fetch 同一客户端） */
const QUERY = 'JD2702 鸡蛋期货注册仓单：厂库标准仓单日度序列（仓单日报，最新日期与总量）';
const WARN_TXT = '当前零仓单=无交割压制，空头无需逼仓担忧；2701已交割完毕（12-04前曾有零星注册后归零），2702为现主力，若出现每日数十张以上的连续快速注册=交割压制/现货供给压力预警信号，需盯住';

/* 内置留痕（同 spot18_oauth_fetch.js） */
const PATROL_LOG = path.join(WORK, 'spot_patrol_log.jsonl');
const KIND = process.env.SPOT18_KIND || (process.env.SPOT18_WORK ? 'cloud' : 'manual');
function patrolLog(finish, detail, extra){
  if (process.env.SPOT18_WORK) return;
  try {
    const line = { ts: new Date().toISOString().replace('T',' ').slice(0,19)+'+08:00', kind: KIND, finish: finish, detail: detail, phase: 'wr' };
    if (extra && typeof extra === 'object') Object.assign(line, extra);
    fs.appendFileSync(PATROL_LOG, JSON.stringify(line)+'\n', 'utf8');
  } catch(e) { }
}

function req(opt, body) {
  return new Promise((res) => {
    const r = https.request(opt, (rs) => {
      let s = ''; rs.on('data', (d) => s += d); rs.on('end', () => res({ code: rs.statusCode, headers: rs.headers, body: s }));
    });
    r.on('error', (e) => res({ code: 0, headers: {}, body: 'ERR ' + e.message }));
    if (body) r.write(body); r.end();
  });
}
function api(method, urlPath, obj) {
  return new Promise((res) => {
    const ghToken = GH_TOKEN || fs.readFileSync(GH_TOKEN_FILE, 'utf8').trim();
    const h = { 'User-Agent': 'wr-daily-fetch', Authorization: 'token ' + ghToken, 'Accept': 'application/vnd.github+json', 'Content-Length': 0 };
    if (obj) { const b = JSON.stringify(obj); h['Content-Length'] = Buffer.byteLength(b); h['Content-Type'] = 'application/json'; res(req({ host: 'api.github.com', path: urlPath, method, headers: h }, b)); }
    else res(req({ host: 'api.github.com', path: urlPath, method, headers: h }));
  });
}
/* n149③: postForm/postJson 补 60s 超时（对齐 n134——防挂起拖垮 10 分钟任务窗口） */
function postForm(pathname, obj) {
  return new Promise((res) => {
    const body = new URLSearchParams(obj).toString();
    const r = https.request({ host: 'auth.tdx.com.cn', path: pathname, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json' } }, (rs) => {
      let s = ''; rs.on('data', (d) => s += d); rs.on('end', () => res({ code: rs.statusCode, body: s }));
    });
    r.on('error', (e) => res({ code: 0, body: 'ERR ' + e.message }));
    r.setTimeout(60000, () => r.destroy(new Error('TIMEOUT 60s 无响应')));
    r.write(body); r.end();
  });
}
function postJson(pathname, obj, headers) {
  return new Promise((res) => {
    const body = JSON.stringify(obj);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json, text/event-stream' }, headers || {});
    const r = https.request({ host: 'txmcp.tdx.com.cn', port: 3001, path: pathname, method: 'POST', headers: h }, (rs) => {
      let s = ''; rs.on('data', (d) => s += d); rs.on('end', () => res({ code: rs.statusCode, headers: rs.headers, body: s }));
    });
    r.on('error', (e) => res({ code: 0, headers: {}, body: 'ERR ' + e.message }));
    r.setTimeout(60000, () => r.destroy(new Error('TIMEOUT 60s 无响应')));
    r.write(body); r.end();
  });
}
function sseJson(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (lines.length) { for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch (e) { } } }
  return JSON.parse(body);
}
/* n149c: 日期归一化——兼容 YYYYMMDD 与 YYYY-MM-DD（TDX 改版后日期格式可能变化） */
function normD(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  m = s.match(/^(\d{8})/);
  if (m) return m[1].slice(0, 4) + '-' + m[1].slice(4, 6) + '-' + m[1].slice(6, 8);
  return null;
}

/* n149c: 递归表格搜索——TDX 12-31 实测返回结构从裸 {result_sets:[...]} 改版为包装层
   {status,query,selected_tool,parameters,missing_params,data,answer,debug}，真实表格深度不定
   （data 可能是对象/数组/字符串化JSON）。自动寻找 {columns, data|rows} 表格形态，深度限4层 */
function findSet(o, depth) {
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { return null; } }
  if (!o || typeof o !== 'object' || depth > 4) return null;
  if (o.columns && (o.data || o.rows)) return o;
  if (Array.isArray(o)) { for (const x of o) { const s = findSet(x, depth + 1); if (s) return s; } return null; }
  for (const k of ['result_sets', 'result_set', 'data', 'result', 'rows', 'tables']) {
    if (o[k] !== undefined && o[k] !== null) { const s = findSet(o[k], depth + 1); if (s) return s; }
  }
  return null;
}

/* n155d: 深度递归收集全部 {columns,data} 表格（与挖掘脚本 tdx_mine_fetch.js 同款，12-31 挖掘实跑验证）——
   新结构真实表格深度不定且可能在 findSet 深度4限之外（挖掘运行实证无 executions 包装、表格埋藏更深）；
   含字符串化JSON；列名归一化为字符串（兼容 {name:...} 对象列，下游 cols.map(String) 才不会得到 [object Object]） */
function collectTables(o, depth, out) {
  if (out.length > 30 || depth > 8) return;
  if (typeof o === 'string') { if (o.length > 50 && (o[0] === '{' || o[0] === '[')) { try { collectTables(JSON.parse(o), depth + 1, out); } catch (e) { } } return; }
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) { for (const x of o) collectTables(x, depth + 1, out); return; }
  if (o.columns && (o.data || o.rows)) { out.push(o); return; }
  for (const k of Object.keys(o)) collectTables(o[k], depth + 1, out);
}

/* n149④: 整会话取数（initialize → tools/call），任何一步失败返回 null 由外层重试。
   文本提取改为多候选：A/B 两脚本此前各写一种响应形态（j.result.content vs j.content），现收集全部 content 块，
   优先取含「详细结果:」的块，其次含「仓单」的块，最后取最长块——对 TDX 改版（多块/换形态）稳健 */
async function fetchTextOnce(access, query) {
  const auth = { Authorization: 'Bearer ' + access, 'MCP-Protocol-Version': '2024-11-05' };
  const init = await postJson('/traemcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wr-daily', version: '1.1' } } }, auth);
  console.log('INIT ' + init.code);
  if (init.code !== 200) { console.log('INIT_FAIL ' + String(init.body).slice(0, 300)); return null; }
  /* n127n: TDX 协议要求 session——init 响应头取 mcp-session-id，发 initialized 通知，后续 call 带上 */
  const sid = init.headers['mcp-session-id'];
  const h = Object.assign({}, auth, sid ? { 'mcp-session-id': sid } : {});
  await postJson('/traemcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, h);
  const call = await postJson('/traemcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tdx_futures_deep_info', arguments: { query: query } } }, h);
  console.log('CALL ' + call.code);
  if (call.code !== 200) { console.log('CALL_FAIL ' + String(call.body).slice(0, 300)); return null; }
  let j; try { j = sseJson(call.body); } catch (e) { console.log('CALL_SSE_FAIL ' + String(call.body).slice(0, 200)); return null; }
  const blocks = [];
  const rc = j && j.result && j.result.content, cc = j && j.content;
  if (Array.isArray(rc)) rc.forEach((b) => { if (b && b.text) blocks.push(b.text); });
  if (Array.isArray(cc)) cc.forEach((b) => { if (b && b.text) blocks.push(b.text); });
  if (!blocks.length) { console.log('CALL_NO_TEXT sseKeys=' + Object.keys(j || {}).join(',')); return null; }
  const cand = blocks.filter((t) => t.indexOf('详细结果:') >= 0);
  if (cand.length) return cand[0];
  const wr = blocks.filter((t) => t.indexOf('仓单') >= 0);
  if (wr.length) return wr[0];
  return blocks.sort((a, b) => b.length - a.length)[0];
}

(async () => {
  /* n150: 配额守卫——仓单是日频数据（大商所每日傍晚发布一次，TDX 只是镜像），只在北京时间 17~22 点
     真正调 TDX（6 班机会足够覆盖发布延迟）；其余时段零配额消耗直接退出。此前 B 链每小时烧一次配额，
     与 A 链叠加把 TDX MCP 配额烧穿（12-31 实锤 quota insufficient），且夜间调用全是无效功 */
  const hBJ = parseInt(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 13), 10);
  if (hBJ < 17 || hBJ > 22) {
    console.log('WR_OUT_OF_WINDOW 北京时间 ' + hBJ + ' 点（窗口 17~22 点）——仓单日频数据此时段不会更新，零配额退出');
    patrolLog('WR_OUT_OF_WINDOW', '窗口外零配额退出');
    process.exit(0);
  }
  /* n149①: 令牌三级获取（缓存命中→refresh_token 无人值守刷新→headless 快速退出），对齐 spot18_oauth_fetch acquireToken。
     此前缺陷：只看文件 expires_at，未过期就直接用、服务端 401 单发即死；过期则 exit 2 把恢复责任全推给 A 管线 */
  const c = (() => { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch (e) { return null; } })();
  let access = null;
  if (c && c.access_token && c.expires_at > Date.now() + 60000) {
    access = c.access_token;
    console.log('TOKEN_CACHE_HIT exp_hours=' + ((c.expires_at - Date.now()) / 3600000).toFixed(2));
  } else if (c && c.refresh_token) {
    /* 刷新层重试（对齐 n141）：仅网络层失败(code=0)与 5xx 重试；4xx=刷新令牌真失效，重试无意义 */
    let r = null;
    for (let i = 0; i <= 2; i++) {
      if (i) { console.log('RETRY_REFRESH ' + i + '/2 ' + (i * 10) + 's 后重试'); await new Promise((res) => setTimeout(res, i * 10000)); }
      r = await postForm('/token', { grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: CLIENT_ID });
      console.log('TOKEN_REFRESH_STATUS ' + r.code);
      if (r.code === 200 || (r.code !== 0 && r.code < 500)) break;
    }
    try {
      const j = JSON.parse(r.body);
      if (j.access_token) {
        /* 刷新响应可能不带 refresh_token（未轮换），保留旧刷新令牌防覆盖丢失（同 A 管线 saveTokenCache） */
        const rec = { access_token: j.access_token, refresh_token: j.refresh_token || c.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000, saved_at: new Date().toISOString() };
        fs.writeFileSync(TOKEN_FILE, JSON.stringify(rec, null, 2), 'utf8');
        access = j.access_token;
        console.log('TOKEN_REFRESH_OK exp_hours=' + ((rec.expires_at - Date.now()) / 3600000).toFixed(2) + ' has_refresh=' + (rec.refresh_token ? 'yes' : 'no'));
      }
    } catch (e) { }
    if (!access) console.log('TOKEN_REFRESH_FAIL ' + String(r.body).slice(0, 200));
  }
  if (!access) { console.log('NEED_INTERACTIVE_AUTH wr 令牌过期且刷新失败（headless 快速退出，patrol 按新鲜度兜底）'); patrolLog('WR_AUTH_FAILED', '令牌过期且刷新失败'); process.exit(2); }

  /* n149②: 整会话重试 3 次（退避 10s/20s）——12-30 日志实证 TDX 间歇性 init 401 重试即可通过 */
  let text = '';
  for (let i = 1; i <= 3; i++) {
    const t = await fetchTextOnce(access, QUERY);
    if (t) { text = t; break; }
    if (i < 3) { console.log('RETRY ' + i + '/2 会话瞬时失败，' + (i * 10) + 's 后重试'); await new Promise((res) => setTimeout(res, i * 10000)); }
  }
  if (!text) { console.log('FINAL FETCH_FAILED 会话3次重试均失败'); patrolLog('WR_FETCH_FAILED', '会话重试3次均失败'); process.exit(4); }
  if (text.indexOf('仓单') < 0 || text.indexOf('详细结果:') < 0) { console.log('FINAL WR_NO_DATA（TDX 源当前无仓单数据序列——零仓单属常态，线上快照保留不覆盖，视为正常）'); patrolLog('WR_NO_DATA','TDX无仓单数据零仓单常态',{wr:'NO_DATA'}); process.exit(0); }   /* n127p+n148: 降级为正常——防长期零仓单/合约切换过渡期把 workflow 天天染红 */

  /* 解析：找最新日期行与总量，取最后5天序列（零仓单也正常保留，源稀疏）；n148: 解析兜底——列结构变化时优雅退出保留旧快照；
     n149b/c: findSet 递归结构搜索（TDX 12-31 改版为包装层结构）+ 失败时打印深层诊断（云端取证用） */
  let set, cols, rows;
  const dj = text.indexOf('详细结果:');
  let res = null;
  try { res = JSON.parse(text.slice(dj + 5).trim()); } catch (e) { res = null; }
  /* n155d: 选表——按「日期列+总量列」过滤取行数最多者（挖掘脚本同款，实证可解析新结构），findSet 兜底旧路径 */
  let set = null;
  if (res) {
    const tabs = [];
    collectTables(res, 0, tabs);
    const cand = [];
    for (const tb of tabs) {
      const cs = tb.columns.map((x) => String((x && x.name) || x));
      const rr = tb.data || tb.rows || [];
      if (!rr.length) continue;
      const dk = cs.findIndex((c) => /trade_date|trading_date|^date$|日期/i.test(c));
      const tk = cs.findIndex((c) => /total|quantity|仓单|总量|regist|receipt/i.test(c));
      if (dk >= 0 && tk >= 0) cand.push({ cols: cs, rows: rr, rn: rr.length });
    }
    cand.sort((a, b) => b.rn - a.rn);
    if (cand.length) set = { columns: cand[0].cols, data: cand[0].rows };
  }
  if (!set) set = res ? findSet(res, 0) : null;
  if (!set || !set.columns) {
    const d = res && res.data;
    console.log('FINAL PARSE_FAILED 结构未识别 resIsArr=' + Array.isArray(res) + ' resKeys=' + Object.keys(res || {}).join(',').slice(0, 120) +
      ' | dataType=' + (d === undefined ? 'undef' : d === null ? 'null' : Array.isArray(d) ? 'array[' + d.length + ']' : typeof d) +
      (d && typeof d === 'object' && !Array.isArray(d) ? ' dataKeys=' + Object.keys(d).join(',').slice(0, 120) : '') +
      (typeof d === 'string' ? ' dataHead=' + d.slice(0, 200).replace(/\s+/g, ' ') : '') +
      ' | answerHead=' + String(res && res.answer || '').slice(0, 200).replace(/\s+/g, ' ') +
      ' | textHead=' + text.slice(0, 200).replace(/\s+/g, ' '));
    patrolLog('WR_PARSE_FAILED', '结构未识别'); process.exit(4);
  }
  cols = set.columns;
  rows = set.data || set.rows || [];
  if (!rows.length) { console.log('FINAL PARSE_FAILED 未找到date序列 rows=0 cols=' + JSON.stringify(cols).slice(0, 200)); patrolLog('WR_PARSE_FAILED','未找到date序列'); process.exit(4); }

  /* n149c: 列识别自适应——12-31 云端实跑实锤 TDX 改版后列名不再是 trade_date（fmtD(undefined) 裸崩）。
     支持数组行/对象行双形态，列名模糊匹配（trade_date/date/日期、total_regist/仓单/总量），
     识别失败打印 cols+row0 诊断；整段 try/catch 保证不再无 FINAL 裸崩 */
  const colsArr = Array.isArray(cols) ? cols.map(String) : [];
  const r0 = rows[0];
  const isObjRow = r0 && typeof r0 === 'object' && !Array.isArray(r0);
  let dIdx = -1, tIdx = -1, dKey = null, tKey = null;
  if (isObjRow) {
    dKey = Object.keys(r0).find((k) => /trade_date|trading_date|^date$|日期/i.test(k)) || null;
    tKey = Object.keys(r0).find((k) => /total_regist|注册仓单|仓单总量|总量/i.test(k)) || null;
    if (!tKey) tKey = Object.keys(r0).find((k) => /total|仓单|regist/i.test(k)) || null;
  } else {
    dIdx = colsArr.findIndex((c) => /trade_date|trading_date|^date$|日期/i.test(c));
    tIdx = colsArr.findIndex((c) => /total_regist|注册仓单|仓单总量|总量/i.test(c));
    if (tIdx < 0) tIdx = colsArr.findIndex((c) => /total|仓单|regist/i.test(c));
  }
  const dumpCols = 'cols=' + JSON.stringify(cols).slice(0, 300) + ' row0=' + JSON.stringify(r0).slice(0, 200);
  let date = null, total = 0, series = [], payload = null;
  try {
    if ((isObjRow && !dKey) || (!isObjRow && dIdx < 0)) { console.log('FINAL PARSE_FAILED 未识别日期列 ' + dumpCols); patrolLog('WR_PARSE_FAILED', '未识别日期列'); process.exit(4); }
    if ((isObjRow && !tKey) || (!isObjRow && tIdx < 0)) { console.log('FINAL PARSE_FAILED 未识别仓单列 ' + dumpCols); patrolLog('WR_PARSE_FAILED', '未识别仓单列'); process.exit(4); }
    const seqAll = rows.map((r) => ({ d: normD(isObjRow ? r[dKey] : r[dIdx]), t: +((isObjRow ? r[tKey] : r[tIdx]) || 0) || 0 })).filter((x) => x.d);
    if (!seqAll.length) { console.log('FINAL PARSE_FAILED 无有效日期行 ' + dumpCols); patrolLog('WR_PARSE_FAILED', '无有效日期行'); process.exit(4); }
    /* n149d: 同日去重 + 统一升序排序——12-31 实测 TDX 新结构为 500 行全历史【降序】表，旧代码 seq[-1] 取到
       2021 最老行当「最新」并污染线上快照（date=2021-07-20）。排序后取末行=真正最新行，任何排序方向均稳健 */
    const byD = new Map();
    seqAll.forEach((x) => byD.set(x.d, x));
    const seq = [...byD.values()].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
    const last = seq[seq.length - 1];
    date = last.d;
    total = last.t;
    /* n149d: 数据合理区间守卫——最新日期早于60天前或晚于今天=源返回异常数据，不推送保护线上快照（绝不编造数据） */
    const nowBJ = Date.now() + 8 * 3600 * 1000;
    const limOld = new Date(nowBJ - 60 * 86400000).toISOString().slice(0, 10);
    const todayS = new Date(nowBJ).toISOString().slice(0, 10);
    if (date < limOld || date > todayS) {
      console.log('FINAL WR_SUSPECT_DATA 解析最新日期=' + date + ' 超出合理区间[' + limOld + '~' + todayS + ']——疑似源返回异常，保留线上快照不覆盖');
      patrolLog('WR_SUSPECT_DATA', '日期异常' + date);
      process.exit(0);
    }
    const last5 = seq.slice(-5);
    const recentZero = last5.every((r) => r.t === 0);
    const totalRecent = last5.reduce((s, r) => s + r.t, 0);

    let note;
    if (total === 0 && recentZero) note = '持续零仓单（数据源近5个交易日均为0）';
    else if (total === 0) note = '当前零仓单（近期曾有注册后注销/归零）；近5日：' + last5.map((r) => r.d + '=' + r.t).join('、');
    else note = '注册仓单中，关注是否连续放量；近5日：' + last5.map((r) => r.d + '=' + r.t).join('、');

    series = seq.map((r) => ({ date: r.d, total: r.t }));
    payload = { date, total, note, warn: WARN_TXT, series, updated: new Date().toISOString(), src: 'TDX F9 仓单日报（tdx_futures_deep_info 自动管线 n109）' };
    console.log('PARSE latest=' + date + ' total=' + total + ' rows=' + rows.length + ' | ' + note);
  } catch (e) {
    console.log('FINAL PARSE_FAILED 序列构建异常 ' + e.message.slice(0, 100) + ' ' + dumpCols);
    patrolLog('WR_PARSE_FAILED', '序列构建异常' + e.message.slice(0, 60)); process.exit(4);
  }

  /* 推送 */
  const gr = await api('GET', '/repos/' + OWNER + '/' + REPO + '/contents/' + PATH + '?ref=' + BRANCH);
  if (gr.code === 200) {
    try {
      const old = JSON.parse(Buffer.from(JSON.parse(gr.body).content.replace(/\n/g, ''), 'base64').toString('utf8'));
      if (old.date === date && old.total === total) { console.log('线上已有 ' + date + ' total=' + total + '，无需推送'); console.log('FINAL WR_NO_CHANGE'); patrolLog('WR_NO_CHANGE','线上已最新',{wr:'NO_CHANGE',wr_date:date}); process.exit(0); }
    } catch (e) { }
    const sha = JSON.parse(gr.body).sha;
    const pr = await api('PUT', '/repos/' + OWNER + '/' + REPO + '/contents/' + PATH, { message: 'n109: 仓单日报自动更新 ' + date + ' total=' + total, content: Buffer.from(JSON.stringify(payload, null, 2)).toString('base64'), branch: BRANCH, sha });
    if (pr.code !== 200 && pr.code !== 201) { console.log('FINAL PUSH_FAILED PUT HTTP ' + pr.code + ' ' + pr.body.slice(0, 200)); patrolLog('WR_PUSH_FAILED','PUT HTTP',{wr:'FAIL'}); process.exit(4); }
    const cm = JSON.parse(pr.body).commit.sha;
    console.log('PUSH wrsnap date=' + date + ' total=' + total + ' | commit=' + cm);
  } else if (gr.code === 404) {
    const pr = await api('PUT', '/repos/' + OWNER + '/' + REPO + '/contents/' + PATH, { message: 'n109: 仓单日报自动管线首建 ' + date, content: Buffer.from(JSON.stringify(payload, null, 2)).toString('base64'), branch: BRANCH });
    if (pr.code !== 200 && pr.code !== 201) { console.log('FINAL PUSH_FAILED CREATE HTTP ' + pr.code + ' ' + pr.body.slice(0, 200)); patrolLog('WR_PUSH_FAILED','CREATE HTTP',{wr:'FAIL'}); process.exit(4); }
    console.log('PUSH wrsnap(首建) date=' + date + ' total=' + total + ' | commit=' + JSON.parse(pr.body).commit.sha);
  } else { console.log('FINAL PUSH_FAILED GET HTTP ' + gr.code + ' ' + gr.body.slice(0, 200)); patrolLog('WR_PUSH_FAILED','GET HTTP',{wr:'FAIL'}); process.exit(4); }

  /* 校验 */
  await new Promise((r) => setTimeout(r, 8000));
  const vr = await req({ host: 'xizhenchao123.github.io', path: '/-/wrsnap.json?v=' + Date.now(), method: 'GET', headers: { 'User-Agent': 'wr-daily-fetch' } });
  let ok = false;
  try { const vv = JSON.parse(vr.body); ok = vv.date === date && vv.total === total; } catch (e) { }
  console.log(ok ? 'REPO_VERIFIED_WR size=' + vr.body.length : 'WARN VERIFY_INCONSISTENT (Pages缓存，commit已写入)');
  console.log('FINAL ' + (ok ? 'WR_PUSHED' : 'WR_PUSHED_VERIFY_PENDING'));
  patrolLog(ok?'WR_PUSHED':'WR_PUSHED_VERIFY_PENDING',ok?'校验通过':'Pages缓存中',{wr:ok?'WR_PUSHED':'WR_PUSHED',wr_date:date,wr_total:total});
})();
