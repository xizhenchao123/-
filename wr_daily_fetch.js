/* wr_daily_fetch.js — 鸡蛋仓单快照自动化管线（n109 + n127f env化 + n127g 内置留痕 + n148 合约切换）
   每日随现货任务运行：TDX F9 仓单日报序列 → wrsnap.json → 推送 GitHub Pages
   n148: 盯防合约 JD2701→JD2702（现主力）——2701 已交割完毕 F9 不再产出，1 月起 2702 注册启动必须能被管线抓到；
         NO_DATA 判定加固（无「详细结果:」同样降级正常，防 F9 对 2702 返回无数据文本时解析段裸崩染红 workflow）
   用法：node wr_daily_fetch.js   （需禁用沙箱联网；复用 .tdx_token.json，由 spot18 管线先行刷新）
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
function postJson(pathname, obj, headers) {
  return new Promise((res) => {
    const body = JSON.stringify(obj);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json, text/event-stream' }, headers || {});
    res(req({ host: 'txmcp.tdx.com.cn', port: 3001, path: pathname, method: 'POST', headers: h }, body));
  });
}
function sseJson(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (lines.length) { for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch (e) { } } }
  return JSON.parse(body);
}
function fmtD(y) { return y.slice(0, 4) + '-' + y.slice(4, 6) + '-' + y.slice(6, 8); }

(async () => {
  const c = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  if (!c.access_token || c.expires_at < Date.now() + 60000) { console.log('NEED_INTERACTIVE_AUTH wr 令牌过期且无刷新能力（spot18 管线应先行刷新）'); patrolLog('WR_AUTH_FAILED','令牌过期需人工授权'); process.exit(2); }
  const auth = { Authorization: 'Bearer ' + c.access_token, 'MCP-Protocol-Version': '2024-11-05' };
  const init = await postJson('/traemcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wr-daily', version: '1.0' } } }, auth);
  if (init.code !== 200) { console.log('FINAL FETCH_FAILED init HTTP ' + init.code); patrolLog('WR_FETCH_FAILED','init HTTP'); process.exit(4); }
  /* n127n: TDX 协议要求 session——init 响应头取 mcp-session-id，发 initialized 通知，后续 call 带上（此前漏此步致云端 call HTTP 400 "No valid session ID"） */
  const sid = init.headers['mcp-session-id'];
  const h = Object.assign({}, auth, sid ? { 'mcp-session-id': sid } : {});
  await postJson('/traemcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, h);

  const call = await postJson('/traemcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tdx_futures_deep_info', arguments: { query: QUERY } } }, h);
  if (call.code !== 200) { console.log('FINAL FETCH_FAILED call HTTP ' + call.code + ' body=' + String(call.body).slice(0, 300)); patrolLog('WR_FETCH_FAILED','call HTTP '+call.code); process.exit(4); }   /* n127l: 打 body 前300字符定位 TDX 400 根因 */
  let j; try { j = sseJson(call.body); } catch (e) { console.log('FINAL FETCH_FAILED SSE ' + call.body.slice(0, 200)); patrolLog('WR_FETCH_FAILED','SSE解析'); process.exit(4); }
  const text = j && j.content && j.content[0] && j.content[0].text || '';
  if (!text || text.indexOf('仓单') < 0 || text.indexOf('详细结果:') < 0) { console.log('FINAL WR_NO_DATA（TDX 源当前无仓单数据序列——零仓单属常态，线上快照保留不覆盖，视为正常）'); patrolLog('WR_NO_DATA','TDX无仓单数据零仓单常态',{wr:'NO_DATA'}); process.exit(0); }   /* n127p+n148: 降级为正常——防长期零仓单/合约切换过渡期把 workflow 天天染红 */

  /* 解析：找最新日期行与总量，取最后5天序列（零仓单也正常保留，源稀疏）；n148: 解析兜底——列结构变化时优雅退出保留旧快照 */
  let res, set, cols, rows;
  try {
    const dj = text.indexOf('详细结果:');
    res = JSON.parse(text.slice(dj + 5).trim());
    set = res.result_sets[0];
    cols = set.columns;
    rows = set.data || set.rows || [];
  } catch (e) { console.log('FINAL PARSE_FAILED 解析异常 ' + e.message.slice(0, 120) + '——线上快照保留不覆盖'); patrolLog('WR_PARSE_FAILED','解析异常'+e.message.slice(0,60)); process.exit(4); }
  if (!rows.length) { console.log('FINAL PARSE_FAILED 未找到date序列'); patrolLog('WR_PARSE_FAILED','未找到date序列'); process.exit(4); }

  const dIdx = cols.indexOf('trade_date');
  const tIdx = cols.indexOf('total_registration') >= 0 ? cols.indexOf('total_registration') : cols.indexOf('total_registered');
  const seq = rows.map((r) => ({ d: fmtD(r[dIdx]), t: +r[tIdx] || 0 }));
  const last = seq[seq.length - 1];
  const date = last.d;
  const total = last.t;
  const last5 = seq.slice(-5);
  const recentZero = last5.every((r) => r.t === 0);
  const totalRecent = last5.reduce((s, r) => s + r.t, 0);

  let note;
  if (total === 0 && recentZero) note = '持续零仓单（数据源近5个交易日均为0）';
  else if (total === 0) note = '当前零仓单（近期曾有注册后注销/归零）；近5日：' + last5.map((r) => r.d + '=' + r.t).join('、');
  else note = '注册仓单中，关注是否连续放量；近5日：' + last5.map((r) => r.d + '=' + r.t).join('、');

  const series = seq.map((r) => ({ date: r.d, total: r.t }));
  const payload = { date, total, note, warn: WARN_TXT, series, updated: new Date().toISOString(), src: 'TDX F9 仓单日报（tdx_futures_deep_info 自动管线 n109）' };
  console.log('PARSE latest=' + date + ' total=' + total + ' rows=' + rows.length + ' | ' + note);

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
