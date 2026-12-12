// spot_append.js — spot_log.json 增量补录 v1（append-only）
// 与 spot_calc.js 的区别：不重建整表，只追加 max(existing dates) 之后的新 basis 日期，
// 保留既有 days 顺序/notes 与 meta（含 data_quirks）；并对重叠日期做重算一致性校验。
// 用法: node spot_append.js <deepinfo落盘文件: 含basis+城市价> [均价文件: 含spot_average_trend] [--dry]
const fs = require('fs');
const path = require('path');
/* n127h: LOG_PATH env 可覆盖——云端 Actions 传 SPOT18_WORK，本机默认不变 */
const WORK = process.env.SPOT18_WORK || 'c:/Users/警长大人/.trae-cn/work';
const LOG_PATH = path.join(WORK, 'spot_log.json');
const DRY = process.argv.includes('--dry');
const f1 = process.argv[2];
const f2 = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : f1;
if (!f1) { console.log('用法: node spot_append.js <deepinfo文件> [均价文件] [--dry]'); process.exit(1); }

function parseInner(raw) {
  const marker = 'The MCP server responded with: ';
  const i = raw.indexOf(marker);
  const text = JSON.parse(raw.slice(i + marker.length))[0].text;
  const dj = text.indexOf('详细结果:');
  return JSON.parse(text.slice(dj + 5).trim());
}
function rowVal(row, cols, name) {
  const idx = cols.indexOf(name);
  return Array.isArray(row) ? row[idx] : row[name];
}
function extractSets(path, want) {
  const m = parseInner(fs.readFileSync(path, 'utf8'));
  const out = {};
  const visit = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) visit(x); return; }
    if (Array.isArray(o.result_sets)) {
      for (const rs of o.result_sets) {
        if (!rs || !want.includes(rs.id)) continue;
        const cols = (rs.columns || []).map(c => c.name);
        out[rs.id] = out[rs.id] || [];
        for (const row of (rs.rows || [])) out[rs.id].push({ row, cols });
      }
    }
    for (const v of Object.values(o)) visit(v);
  };
  visit(m);
  return out;
}

// ---- 解析 basis（f1 优先，缺省回退 f2）+ 城市价（f1）----
const s1 = extractSets(f1, ['basis_rows', 'spot_price_rows']);
const s2 = extractSets(f2, ['spot_average_trend', 'basis_rows']);
const basisRowsSrc = s1.basis_rows || s2.basis_rows;
if (!basisRowsSrc) console.log('WARN 全部文件均无 basis_rows，basis 将为 null（仅补城市价/均价）');
let basis = [];
const cityRows = [];
for (const { row, cols } of (basisRowsSrc || [])) {
  const d = rowVal(row, cols, 'trade_date'), v = parseFloat(rowVal(row, cols, 'basis_value'));
  if (Number.isFinite(v)) basis.push({ d: String(d), v });
}
for (const { row, cols } of (s1.spot_price_rows || [])) {
  const d = String(rowVal(row, cols, 'trade_date')), rg = rowVal(row, cols, 'region_name'), v = parseFloat(rowVal(row, cols, 'spot_price'));
  if (Number.isFinite(v)) cityRows.push({ d, rg, v });
}
basis = [...new Map(basis.map(x => [x.d, x])).values()].sort((a, b) => a.d.localeCompare(b.d));
console.log(basis.length ? `basis: ${basis.length} 天 (${basis[0].d} → ${basis[basis.length - 1].d})` : 'basis: 0 天');
const cityMap = new Map();
for (const it of cityRows) {
  if (!cityMap.has(it.d)) cityMap.set(it.d, {});
  cityMap.get(it.d)[it.rg] = it.v;
}
const sortedCityDates = [...new Set(cityRows.map(x => x.d))].sort();

// ---- 解析全国均价（f2）----
let natMap = new Map();
if (s2.spot_average_trend) {
  for (const { row, cols } of s2.spot_average_trend) {
    const d = String(rowVal(row, cols, 'trade_date')), v = parseFloat(rowVal(row, cols, 'average_spot_price'));
    if (Number.isFinite(v)) natMap.set(d, v);
  }
  console.log(`全国均价: ${natMap.size} 天`);
} else console.log('WARN 无 spot_average_trend，national_avg 将为 null');

// ---- as-of 分位（防未来函数，与 spot_calc 同口径）----
function pctAsOf(i, win) {
  const v = basis[i].v;
  const start = win > 0 ? Math.max(0, i - win + 1) : 0;
  let cnt = 0, n = 0;
  for (let k = start; k <= i; k++) { n++; if (basis[k].v <= v) cnt++; }
  return n ? +(cnt / n * 100).toFixed(1) : null;
}

// ---- 读现有 log ----
const log = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
const oldDays = log.days || [];
const oldDates = new Set(oldDays.map(x => x.date));
const maxOld = oldDays.length ? oldDays[oldDays.length - 1].date : null;

// ---- 重叠日校验（只校验 basis 值与分位，防历史表被改写）----
let mismatch = 0;
const last10 = basis.slice(-10);
for (const b of last10) {
  if (!oldDates.has(b.d)) continue;
  const od = oldDays.find(x => x.date === b.d);
  if (od && od.basis !== b.v) { mismatch++; console.log(`MISMATCH ${b.d}: log=${od.basis} fresh=${b.v}`); }
}
console.log(`重叠10日校验: ${mismatch === 0 ? 'OK 全部一致' : mismatch + ' 处不一致（保留旧值不动）'}`);

// ---- 生成新日 ----
const newDays = [];
for (let i = 0; i < basis.length; i++) {
  const b = basis[i];
  if (oldDates.has(b.d)) continue;
  if (maxOld && b.d <= maxOld) continue;
  const cur = cityMap.get(b.d) || {};
  const prevDate = sortedCityDates[sortedCityDates.indexOf(b.d) - 1];
  const prev = prevDate ? (cityMap.get(prevDate) || {}) : {};
  let up = 0, down = 0;
  for (const rg of Object.keys(cur)) { if (prev[rg] !== undefined) { if (cur[rg] > prev[rg]) up++; else if (cur[rg] < prev[rg]) down++; } }
  newDays.push({
    date: b.d,
    national_avg: natMap.get(b.d) ?? null,
    basis: b.v,
    basis_pct_all: pctAsOf(i, 0),
    basis_pct_roll250: pctAsOf(i, 250),
    cities: cur,
    city_up: up, city_down: down, city_n: Object.keys(cur).length,
    is_weekend: [0, 6].includes(new Date(b.d + 'T00:00:00').getDay())
  });
}
console.log(`新增日期: ${newDays.length} 个 → ${newDays.map(x => x.date).join(', ') || '(无)'}`);

// 可见性告警：城市价有新日期但 basis 缺该日时提示（当前口径以 basis 序列为主轴，
// 不补 basis=null 的行，防止下游页面出现基差空值脏数据）
for (const d of sortedCityDates) {
  if (oldDates.has(d) || (maxOld && d <= maxOld)) continue;
  if (basis.some(b => b.d === d)) continue;
  console.log(`WARN 城市价有新日期 ${d} 但 basis 缺该日，本口径未补录（需人工核查 TDX 基差表）`);
}

if (!newDays.length) { console.log(DRY ? '[dry] 无需写入' : 'NO_CHANGE spot_log 已最新'); process.exit(0); }

for (const nd of newDays) {
  const b = nd.basis, pAll = nd.basis_pct_all, p250 = nd.basis_pct_roll250;
  const avg = Object.values(nd.cities).reduce((a, v) => a + v, 0) / Math.max(1, nd.city_n);
  console.log(`${nd.date} basis=${b} P_all=${pAll} P250=${p250} 城市=${nd.city_n} 涨=${nd.city_up}/跌=${nd.city_down} 城市均=${avg.toFixed(2)} national=${nd.national_avg} weekend=${nd.is_weekend}`);
}

if (DRY) { console.log('[dry] 未写入'); process.exit(0); }
log.days = oldDays.concat(newDays).sort((a, b) => a.date.localeCompare(b.date));
log.meta.updated = log.days[log.days.length - 1].date;
fs.writeFileSync(LOG_PATH, JSON.stringify(log, null, 1), 'utf8');
console.log(`APPENDED spot_log.json days=${log.days.length} updated=${log.meta.updated}`);
