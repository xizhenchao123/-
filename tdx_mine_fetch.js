/* tdx_mine_fetch.js — 一次性数据挖掘取数（n155，手动 dispatch 触发，非常态管线）
   目标：仓单全市场日度总量序列（500行，2021~今）→ wr_series_full.json 固化回仓库
   ①现货季节性/③基差分位/④蛋鸡苗淘汰鸡均零TDX积分（spot18.json hist 1789天已有 + 新浪JD0免费 + cvonet云端已有），
   本脚本仅补②历年同期仓单这1次调用；重复 dispatch 幂等（对比线上已有 span 末行相同则跳过）
   FINAL: MINE_OK / MINE_NO_CHANGE / QUOTA_INSUFFICIENT / FETCH_FAILED / PARSE_FAILED / PUSH_FAILED / AUTH_FAILED */
const https = require('https');
const fs = require('fs');
const path = require('path');

const WORK = process.env.SPOT18_WORK || 'C:\\Users\\警长大人\\.trae-cn\\work';
const TOKEN_FILE = path.join(WORK, '.tdx_token.json');
const GH_TOKEN_FILE = path.join(WORK, '.ghtoken');
const OWNER = 'xizhenchao123', REPO = '-', BRANCH = 'main', PATH = 'wr_series_full.json';
const GH_TOKEN = process.env.GITHUB_TOKEN;
const CLIENT_ID = 'client_bq9J42xID6xaJsOmpmrVaw';
const QUERY = 'JD2702 鸡蛋期货注册仓单：厂库标准仓单日度序列（仓单日报，最新日期与总量）';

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
    const h = { 'User-Agent': 'tdx-mine-fetch', Authorization: 'token ' + ghToken, 'Accept': 'application/vnd.github+json', 'Content-Length': 0 };
    if (obj) { const b = JSON.stringify(obj); h['Content-Length'] = Buffer.byteLength(b); h['Content-Type'] = 'application/json'; res(req({ host: 'api.github.com', path: urlPath, method, headers: h }, b)); }
    else res(req({ host: 'api.github.com', path: urlPath, method, headers: h }));
  });
}
function postForm(pathname, obj) {
  return new Promise((res) => {
    const body = new URLSearchParams(obj).toString();
    const r = https.request({ host: 'auth.tdx.com.cn', path: pathname, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json' } }, (rs) => {
      let s = ''; rs.on('data', (d) => s += d); rs.on('end', () => res({ code: rs.statusCode, body: s }));
    });
    r.on('error', (e) => res({ code: 0, body: 'ERR ' + e.message }));
    r.setTimeout(60000, () => r.destroy(new Error('TIMEOUT 60s')));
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
    r.setTimeout(60000, () => r.destroy(new Error('TIMEOUT 60s')));
    r.write(body); r.end();
  });
}
function sseJson(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (lines.length) { for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch (e) { } } }
  return JSON.parse(body);
}
function normD(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  m = s.match(/^(\d{8})/);
  if (m) return m[1].slice(0, 4) + '-' + m[1].slice(4, 6) + '-' + m[1].slice(6, 8);
  return null;
}
/* n155b: 深度递归收集所有表格形态（TDX 12-31 改版后真实表格深度不定，data 可能是对象/数组/字符串化JSON），
   不再猜 executions 位置——凡 {columns, data|rows} 都算候选，按「日期列+总量列」过滤后取行数最多者；
   诊断信息落盘 wr_raw_debug.txt 到仓库，失败也不用再烧一次调用 */
function collectTables(o, depth, out) {
  if (out.length > 30 || depth > 8) return;
  if (typeof o === 'string') { if (o.length > 50 && (o[0] === '{' || o[0] === '[')) { try { collectTables(JSON.parse(o), depth + 1, out); } catch (e) { } } return; }
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) { for (const x of o) collectTables(x, depth + 1, out); return; }
  if (o.columns && (o.data || o.rows)) { out.push(o); return; }
  for (const k of Object.keys(o)) collectTables(o[k], depth + 1, out);
}
function pickTable(res) {
  const out = [];
  collectTables(res, 0, out);
  const cand = [];
  for (const s of out) {
    const cols = s.columns.map((c) => String((c && c.name) || c));
    const rows = s.data || s.rows || [];
    if (!rows.length) continue;
    const dk = cols.findIndex((c) => /trade_date|trading_date|^date$|日期/.test(c));
    const tk = cols.findIndex((c) => /total|quantity|仓单|总量|regist|receipt/.test(c));
    if (dk >= 0 && tk >= 0) cand.push({ cols, rows, dk, tk });
  }
  const diag = 'tables=' + out.map((t) => t.columns.map((c) => String((c && c.name) || c)).join('/') + ':' + (t.data || t.rows || []).length).join(' | ');
  if (!cand.length) return { table: null, diag: diag.slice(0, 900) };
  cand.sort((a, b) => b.rows.length - a.rows.length);
  return { table: cand[0], diag: ('picked rows=' + cand[0].rows.length + ' | ' + diag).slice(0, 900) };
}
async function fetchOnce(access) {
  const auth = { Authorization: 'Bearer ' + access, 'MCP-Protocol-Version': '2024-11-05' };
  const init = await postJson('/traemcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'tdx-mine', version: '1.0' } } }, auth);
  console.log('INIT ' + init.code);
  if (init.code !== 200) {
    if (/quota/i.test(String(init.body))) return { quota: true };
    console.log('INIT_FAIL ' + String(init.body).slice(0, 300)); return null;
  }
  const sid = init.headers['mcp-session-id'];
  const h = Object.assign({}, auth, sid ? { 'mcp-session-id': sid } : {});
  await postJson('/traemcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, h);
  const call = await postJson('/traemcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tdx_futures_deep_info', arguments: { query: QUERY } } }, h);
  console.log('CALL ' + call.code);
  if (call.code !== 200) {
    if (/quota/i.test(String(call.body))) return { quota: true };
    console.log('CALL_FAIL ' + String(call.body).slice(0, 300)); return null;
  }
  let j; try { j = sseJson(call.body); } catch (e) { console.log('SSE_FAIL ' + String(call.body).slice(0, 200)); return null; }
  const blocks = [];
  const rc = j && j.result && j.result.content, cc = j && j.content;
  if (Array.isArray(rc)) rc.forEach((b) => { if (b && b.text) blocks.push(b.text); });
  if (Array.isArray(cc)) cc.forEach((b) => { if (b && b.text) blocks.push(b.text); });
  if (!blocks.length) { console.log('NO_TEXT sseKeys=' + Object.keys(j || {}).join(',')); return null; }
  const cand = blocks.filter((t) => t.indexOf('详细结果:') >= 0);
  return cand.length ? cand[0] : blocks.sort((a, b) => b.length - a.length)[0];
}
(async () => {
  /* 令牌三级获取（云端由 yml 从 Secrets 注入 .tdx_token.json，缓存命中路径为主） */
  const c = (() => { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch (e) { return null; } })();
  let access = null;
  if (c && c.access_token && c.expires_at > Date.now() + 60000) {
    access = c.access_token;
    console.log('TOKEN_CACHE_HIT exp_hours=' + ((c.expires_at - Date.now()) / 3600000).toFixed(2));
  } else if (c && c.refresh_token) {
    let r = null;
    for (let i = 0; i <= 2; i++) {
      if (i) { console.log('RETRY_REFRESH ' + i + '/2'); await new Promise((res) => setTimeout(res, i * 10000)); }
      r = await postForm('/token', { grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: CLIENT_ID });
      console.log('TOKEN_REFRESH_STATUS ' + r.code);
      if (r.code === 200 || (r.code !== 0 && r.code < 500)) break;
    }
    try {
      const j = JSON.parse(r.body);
      if (j.access_token) {
        const rec = { access_token: j.access_token, refresh_token: j.refresh_token || c.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000, saved_at: new Date().toISOString() };
        fs.writeFileSync(TOKEN_FILE, JSON.stringify(rec, null, 2), 'utf8');
        access = j.access_token;
        console.log('TOKEN_REFRESH_OK exp_hours=' + ((rec.expires_at - Date.now()) / 3600000).toFixed(2));
      }
    } catch (e) { }
    if (!access) console.log('TOKEN_REFRESH_FAIL ' + String(r.body).slice(0, 200));
  }
  if (!access) { console.log('FINAL AUTH_FAILED'); process.exit(2); }

  /* 取数：会话级重试2次（瞬时401），quota 型 401 快速失败不重试 */
  let text = null;
  for (let i = 1; i <= 2; i++) {
    const t = await fetchOnce(access);
    if (t && t.quota) { console.log('FINAL QUOTA_INSUFFICIENT（TDX 配额未到账/耗尽——请充值或等待到账后重新 dispatch）'); process.exit(3); }
    if (t) { text = t; break; }
    if (i < 2) { console.log('RETRY ' + i + '/1 10s 后重试'); await new Promise((res) => setTimeout(res, 10000)); }
  }
  if (!text) { console.log('FINAL FETCH_FAILED 会话2次均失败'); process.exit(4); }
  if (text.indexOf('详细结果:') < 0) { console.log('FINAL PARSE_FAILED 无详细结果 head=' + text.slice(0, 200)); process.exit(4); }

  let res = null;
  try { res = JSON.parse(text.slice(text.indexOf('详细结果:') + 5).trim()); } catch (e) { res = null; }
  const { table, diag } = pickTable(res);
  console.log('PICK ' + diag);
  if (!table) {
    /* n155b: 诊断落盘（失败不再烧调用——原始响应固化到仓库供离线分析） */
    console.log('RES_KEYS=' + Object.keys(res || {}).join(','));
    console.log('RES_HEAD=' + JSON.stringify(res).slice(0, 1200));
    const dbg = { message: 'n155b parse诊断', updated: new Date().toISOString(), textHead: text.slice(0, 3000), resHead: JSON.stringify(res).slice(0, 6000), diag };
    await api('PUT', '/repos/' + OWNER + '/' + REPO + '/contents/wr_raw_debug.json', {
      message: 'n155b: 解析失败诊断落盘', content: Buffer.from(JSON.stringify(dbg)).toString('base64'), branch: BRANCH
    }).then((r2) => console.log('DEBUG_DUMP ' + r2.code)).catch(() => { });
    console.log('FINAL PARSE_FAILED 未找到日期+总量表 ' + diag.slice(0, 300)); process.exit(4);
  }
  const cols = table.cols, rows = table.rows;
  const byD = new Map();
  for (const r of rows) {
    const d = normD(Array.isArray(r) ? r[table.dk] : r[cols[table.dk]]);
    const t = +(Array.isArray(r) ? r[table.tk] : r[cols[table.tk]]) || 0;
    if (d) byD.set(d, t);
  }
  const seq = [...byD.entries()].map(([d, t]) => ({ d, t })).sort((a, b) => (a.d < b.d ? -1 : 1));
  if (seq.length < 100) { console.log('FINAL PARSE_FAILED 行数不足 rows=' + seq.length + ' cols=' + JSON.stringify(cols).slice(0, 200)); process.exit(4); }
  const payload = {
    updated: new Date().toISOString(),
    src: 'TDX F9 仓单日报（tdx_futures_deep_info 一次性挖掘，品种级全历史序列）',
    query: QUERY, contractNote: '查询文本含JD2702，F9按鸡蛋品种返回全市场合计历史序列',
    span: { first: seq[0].d, last: seq[seq.length - 1].d }, rows: seq
  };
  console.log('PARSE rows=' + seq.length + ' span=' + payload.span.first + '~' + payload.span.last + ' last=' + JSON.stringify(seq.slice(-3)));

  /* 幂等推送：线上已有且 span 一致则跳过 */
  const gr = await api('GET', '/repos/' + OWNER + '/' + REPO + '/contents/' + PATH + '?ref=' + BRANCH);
  if (gr.code === 200) {
    try {
      const old = JSON.parse(Buffer.from(JSON.parse(gr.body).content.replace(/\n/g, ''), 'base64').toString('utf8'));
      if (old.span && old.span.last === payload.span.last && old.rows && old.rows.length === payload.rows.length) {
        console.log('线上已有 span.last=' + payload.span.last + ' rows=' + payload.rows.length + '，无需推送');
        console.log('FINAL MINE_NO_CHANGE'); process.exit(0);
      }
    } catch (e) { }
  }
  const body = { message: 'n155: 一次性挖掘固化 仓单全市场日度序列 ' + payload.span.first + '~' + payload.span.last + ' (' + payload.rows.length + '行)', content: Buffer.from(JSON.stringify(payload)).toString('base64'), branch: BRANCH };
  if (gr.code === 200) body.sha = JSON.parse(gr.body).sha;
  const pr = await api('PUT', '/repos/' + OWNER + '/' + REPO + '/contents/' + PATH, body);
  if (pr.code !== 200 && pr.code !== 201) { console.log('FINAL PUSH_FAILED PUT HTTP ' + pr.code + ' ' + pr.body.slice(0, 200)); process.exit(6); }
  console.log('PUSH wr_series_full.json rows=' + payload.rows.length + ' commit=' + JSON.parse(pr.body).commit.sha.slice(0, 8));
  console.log('FINAL MINE_OK');
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
