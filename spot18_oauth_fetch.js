/* spot18 全自动管线（TDX OAuth 直连版，三级令牌获取）
   流程：①令牌缓存命中(.tdx_token.json 未过期)→直接取数
        ②刷新令牌换新 access_token(无人值守路径，无需浏览器)→落盘→取数
        ③都没有→本地回调+浏览器授权(交互路径)→换 token 并落盘→取数
        取数 = MCP tools/call tdx_futures_deep_info 双查询 -> 落盘 F9 数据表文本
        -> parse_spot18.js -> push_spot18.js
   安全约束（2026-11-23 用户拍板 A 方案）：TDX OAuth 令牌(含刷新令牌)落盘
        .tdx_token.json，与 .ghtoken 同信任模型（明文仅存本机用户目录）；
        磁盘另写 F9 数据表文本与最终 json
   用法：node spot18_oauth_fetch.js   （需禁用沙箱联网）
   输出：TOKEN_CACHE_HIT / TOKEN_REFRESH_OK / NEED_INTERACTIVE_AUTH / AUTH_URL_READY /
        AUTH_URL <url> / WROTE_SOURCE <path> / PARSE <line> / PUSH <line> / FINAL <line>
   退出码：0 成功(推送或无变化) / 2 超时或授权失败 / 4 取数失败 / 5 推送失败
   n134: 取数层网络瞬时故障自动重试（fetchTable 返回 null → 重试，共 3 次，退避 10s/20s）+ postForm/postJson 60s 超时
        （12-19 Actions #32 实发 tools/call ECONNRESET → FETCH_FAILED exit 4，25 秒即判死）；
        重试只覆盖取数层，令牌缓存/写回与幂等推送链路不动 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WORK = process.env.SPOT18_WORK || 'C:\\Users\\警长大人\\.trae-cn\\work';   /* n126: env 可覆盖，云端(Actions checkout 目录)与本机双形态共用同一脚本 */
const OUTDIR = path.join(WORK, '.trae', 'mcp-output');
const CLIENT_ID = 'client_bq9J42xID6xaJsOmpmrVaw';
const REDIRECT = 'http://127.0.0.1:8765/cb';
const SCOPE = 'mcp.read mcp.write';
const QUERY = 'JD2701 鸡蛋现货价格与基差：现货18地区均价明细及全国均价（现货价格表与基差历史）';
const QUERY2 = 'JD 现货价格与基差走势（基差历史与全国均价）';
const PORT = 8765;

/* n127e: 脚本内置留痕——每个出口都写一行 JSON 到 patrol_log.jsonl，不再依赖 AI prompt 里的 PowerShell 追加。
   定时任务 (Schedule 17:30/08:30) 的 AI 会话可能在执行中断（12-11 三层全失效=零留痕教训），
   让脚本自身负责留痕无论 AI 死活都有记录。云端运行自动跳过（云端无本地 patrol 语义）。 */
const PATROL_LOG = path.join(WORK, 'spot_patrol_log.jsonl');
const KIND = process.env.SPOT18_KIND || (process.env.SPOT18_WORK ? 'cloud' : 'manual');
function patrolLog(finish, detail, extra){
  if (process.env.SPOT18_WORK) return;   /* 云端不写本地日志 */
  try {
    const line = { ts: new Date().toISOString().replace('T',' ').slice(0,19)+'+08:00', kind: KIND, finish: finish, detail: detail };
    if (extra && typeof extra === 'object') Object.assign(line, extra);
    fs.appendFileSync(PATROL_LOG, JSON.stringify(line)+'\n', 'utf8');
  } catch(e) { /* 留痕失败不影响主流程 */ }
}

const verifier = crypto.randomBytes(48).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const state = crypto.randomBytes(12).toString('hex');

function postForm(host, pathname, obj) {
  return new Promise((res) => {
    const body = new URLSearchParams(obj).toString();
    const req = https.request({ host, path: pathname, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json' } }, (r) => {
      let s = ''; r.on('data', (d) => s += d); r.on('end', () => res({ code: r.statusCode, body: s }));
    });
    req.on('error', (e) => res({ code: 0, body: 'ERR ' + e.message }));
    req.setTimeout(60000, () => req.destroy(new Error('TIMEOUT 60s 无响应')));   /* n134: 防挂起拖垮任务窗口 */
    req.write(body); req.end();
  });
}

function postJson(host, pathname, obj, headers) {
  return new Promise((res) => {
    const body = JSON.stringify(obj);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Accept': 'application/json, text/event-stream' }, headers || {});
    // 2026-11-23 实测 txmcp.tdx.com.cn:3001 证书链有效（标准验证握手通过），恢复标准 TLS 验证
    const req = https.request({ host, port: 3001, path: pathname, method: 'POST', headers: h }, (r) => {
      let s = ''; r.on('data', (d) => s += d); r.on('end', () => res({ code: r.statusCode, headers: r.headers, body: s }));
    });
    req.on('error', (e) => res({ code: 0, headers: {}, body: 'ERR ' + e.message }));
    req.setTimeout(60000, () => req.destroy(new Error('TIMEOUT 60s 无响应')));   /* n134: 防挂起拖垮任务窗口 */
    req.write(body); req.end();
  });
}

function sseJson(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (lines.length) {
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch (e) { } }
  }
  return JSON.parse(body);
}

function runScript(name, args) {
  const r = spawnSync(process.execPath, [path.join(WORK, name)].concat(args || []), { encoding: 'utf8' });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  console.log((name === 'parse_spot18.js' ? 'PARSE ' : 'PUSH ') + out.replace(/\s*\n\s*/g, ' | '));
  return { code: r.status, out: out };
}

async function fetchTable(access, query, marker, tag) {
  const auth = { Authorization: 'Bearer ' + access, 'MCP-Protocol-Version': '2024-11-05' };
  const init = await postJson('txmcp.tdx.com.cn', '/traemcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spot18-auto', version: '2.0' } } }, auth);
  console.log('INIT ' + init.code);
  if (init.code !== 200) { console.log('INIT_FAIL ' + init.body.slice(0, 300)); return null; }
  const sid = init.headers['mcp-session-id'];
  const h = Object.assign({}, auth, sid ? { 'mcp-session-id': sid } : {});
  await postJson('txmcp.tdx.com.cn', '/traemcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, h);
  const call = await postJson('txmcp.tdx.com.cn', '/traemcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tdx_futures_deep_info', arguments: { query: query } } }, h);
  console.log('CALL ' + call.code);
  let j;
  try { j = sseJson(call.body); } catch (e) { console.log('CALL_PARSE_FAIL ' + call.body.slice(0, 400)); return null; }
  const text = (j.result && j.result.content && j.result.content[0] && j.result.content[0].text) || '';
  if (marker && (!text || text.indexOf(marker) < 0)) { console.log('NO_TABLE(' + tag + ') len=' + (text || '').length + ' head=' + (text || '').slice(0, 200)); return null; }
  if (!text) { console.log('EMPTY_TABLE(' + tag + ')'); return null; }
  if (!fs.existsSync(OUTDIR)) fs.mkdirSync(OUTDIR, { recursive: true });
  const out = path.join(OUTDIR, crypto.randomUUID() + '.txt');
  fs.writeFileSync(out, 'The MCP server responded with: ' + JSON.stringify([{ type: 'text', text: text }]), 'utf8');
  console.log(tag + ' ' + out);
  console.log('TABLE_LEN ' + text.length);
  return out;
}

/* n134: 网络瞬时故障重试——12-19 Actions #32 实发 tools/call ECONNRESET 25 秒即判死。
   每次尝试都是全新 initialize+call 会话（fetchTable 内部自含）；tries 次全 null 才返回 null；
   令牌只取一次（access 由外部传入），parse/push 幂等链路不动 */
async function fetchTableRetry(access, query, marker, tag, tries) {
  for (let i = 1; i <= tries; i++) {
    const r = await fetchTable(access, query, marker, tag);
    if (r) return r;
    if (i < tries) { console.log('RETRY ' + i + '/' + (tries - 1) + ' ' + tag + ' 网络瞬时失败，' + (i * 10) + 's 后重试'); await new Promise((res) => setTimeout(res, i * 10000)); }
  }
  return null;
}

const TOKEN_FILE = path.join(WORK, '.tdx_token.json');

function loadTokenCache() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch (e) { return null; }
}

function saveTokenCache(j) {
  // 刷新响应可能不带 refresh_token（未轮换），此时必须保留旧刷新令牌，防覆盖丢失
  const old = loadTokenCache();
  const rec = { access_token: j.access_token, refresh_token: j.refresh_token || (old && old.refresh_token) || null, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000, saved_at: new Date().toISOString() };
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(rec, null, 2), 'utf8');
  console.log('TOKEN_SAVED exp_hours=' + ((rec.expires_at - Date.now()) / 3600000).toFixed(2) + ' has_refresh=' + (rec.refresh_token ? 'yes' : 'no'));
}

function acquireTokenInteractive() {
  return new Promise((resolve) => {
    let authTimer = null;
    const finish = (v) => { if (authTimer) { clearTimeout(authTimer); authTimer = null; } resolve(v); };
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      const okSt = u.searchParams.get('state') === state;
      res.writeHead(err || okSt ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      if (err) { res.end('<h2>授权失败: ' + err + '</h2>'); console.log('AUTH_ERROR ' + err); server.close(); finish(null); return; }
      if (!okSt) { res.end('<h2>state 不匹配，已拒绝本次回调</h2>'); console.log('AUTH_STATE_MISMATCH 拒绝一次回调（CSRF 防护），继续等待正式回调'); return; }
      res.end('<h2>授权成功，正在自动取数并推送…请关闭此页面</h2>');
      server.close();
      if (authTimer) { clearTimeout(authTimer); authTimer = null; }
      (async () => {
        const tok = await postForm('auth.tdx.com.cn', '/token', {
          grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: REDIRECT, code_verifier: verifier
        });
        console.log('TOKEN_STATUS ' + tok.code);
        try {
          const j = JSON.parse(tok.body);
          if (j.access_token) { saveTokenCache(j); resolve(j.access_token); return; }
        } catch (e) { }
        console.log('TOKEN_FAIL ' + tok.body.slice(0, 300));
        resolve(null);
      })();
    });
    server.on('error', (e) => { console.log('AUTH_SERVER_ERROR ' + (e.code || '') + ' ' + e.message); finish(null); });
    server.listen(PORT, '127.0.0.1', () => {
      const url = 'https://auth.tdx.com.cn/tdx-oauth/page_workbuddy_oauth.html'
        + '?response_type=code&client_id=' + encodeURIComponent(CLIENT_ID)
        + '&redirect_uri=' + encodeURIComponent(REDIRECT)
        + '&scope=' + encodeURIComponent(SCOPE)
        + '&state=' + state
        + '&code_challenge=' + challenge + '&code_challenge_method=S256';
      fs.writeFileSync(path.join(WORK, 'spot18_auth_url.txt'), url, 'utf8');
      console.log('AUTH_URL_READY');
      console.log('AUTH_URL ' + url);
      authTimer = setTimeout(() => { console.log('TIMEOUT 未在有效期内完成授权'); process.exit(2); }, 3600000);
    });
  });
}

async function acquireToken() {
  const c = loadTokenCache();
  if (c && c.access_token && c.expires_at > Date.now() + 60000) {
    console.log('TOKEN_CACHE_HIT exp_hours=' + ((c.expires_at - Date.now()) / 3600000).toFixed(2));
    return c.access_token;
  }
  if (c && c.refresh_token) {
    /* n141: 刷新层重试（对齐 n134 取数层口径）——auth.tdx.com.cn 对海外 runner 瞬时不稳：
       12-22 run 51022577772 刷新 60s 超时单发即死、12-19 #32 ECONNRESET 同源。仅网络层失败(code=0)与 5xx 重试；
       4xx=刷新令牌真失效（invalid_grant），重试无意义，直接落交互/交互失败分支 */
    let r = null;
    for (let i = 0; i <= 2; i++) {
      if (i) { console.log('RETRY_REFRESH ' + i + '/2 ' + (i * 10) + 's 后重试'); await new Promise((res) => setTimeout(res, i * 10000)); }
      r = await postForm('auth.tdx.com.cn', '/token', { grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: CLIENT_ID });
      console.log('TOKEN_REFRESH_STATUS ' + r.code);
      if (r.code === 200 || (r.code !== 0 && r.code < 500)) break;
    }
    try {
      const j = JSON.parse(r.body);
      if (j.access_token) { saveTokenCache(j); console.log('TOKEN_REFRESH_OK'); return j.access_token; }
    } catch (e) { }
    console.log('TOKEN_REFRESH_FAIL ' + r.body.slice(0, 200));
  }
  /* n124: --headless 无人值守模式（Schedule 任务专用）——令牌链彻底失败时 fail-fast 秒级退出，
     不进入交互等待（原逻辑挂起最长 1 小时，拖垮定时任务窗口）。输出仍先打 NEED_INTERACTIVE_AUTH，
     与任务提示词的「立即终止并报告」分支兼容。手动跑（不带 --headless）保留交互授权路径。 */
  console.log('NEED_INTERACTIVE_AUTH');
  if (process.argv.includes('--headless')) {
    console.log('FINAL AUTH_FAILED（--headless 无人值守拒绝等待人工授权，fail-fast）');
    process.exit(2);
  }
  return acquireTokenInteractive();
}

(async () => {
  const access = await acquireToken();
  if (!access) { patrolLog('AUTH_FAILED', '令牌链彻底失败（--headless 无人值守）'); console.log('FINAL AUTH_FAILED'); process.exit(2); }

  const src = await fetchTableRetry(access, QUERY, 'f9_commodity_future_spot_price_table', 'WROTE_SOURCE', 3);
  if (!src) { patrolLog('FETCH_FAILED', '取现货价主表失败'); console.log('FINAL FETCH_FAILED'); process.exit(4); }
  const src2 = await fetchTableRetry(access, QUERY2, 'spot_average_trend', 'WROTE_SOURCE2', 3);
  if (!src2) console.log('WARN_BASIS_FETCH_FAILED 基差表未取到 spot_log 基差将留空');

  const p = runScript('parse_spot18.js', [src]);
  if (p.code === 2) { patrolLog('NO_CHANGE', 'PARSE_NO_CHANGE 线上已最新无需推送', { spot18: 'NO_CHANGE' }); console.log('FINAL ABORT_PARSE（无有效新数据，未推送）'); process.exit(2); }
  if (p.code !== 0) { patrolLog('PARSE_FAILED', 'parse_spot18 退出码=' + p.code, { spot18: 'FAIL' }); console.log('FINAL PARSE_FAILED'); process.exit(2); }
  if (p.out.indexOf('NO_CHANGE') >= 0) { patrolLog('NO_CHANGE', '线上已最新，解析脚本判定无新数据', { spot18: 'NO_CHANGE' }); console.log('FINAL NO_CHANGE（线上已最新，无需推送）'); process.exit(0); }

  const u2 = runScript('push_spot18.js', []);
  if (u2.out.indexOf('REPO_VERIFIED_SPOT18') >= 0) { patrolLog('SPOT18_PUSHED', '推送成功', { spot18: 'REPO_VERIFIED_SPOT18' }); console.log('FINAL REPO_VERIFIED_SPOT18'); process.exit(0); }
  patrolLog('PUSH_FAILED', 'push_spot18.js 未返回 REPO_VERIFIED', { spot18: 'FAIL' });
  console.log('FINAL PUSH_FAILED');
  process.exit(5);
})();
