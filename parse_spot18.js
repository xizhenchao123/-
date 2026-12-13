/* n76 管线脚本：TDX MCP deep_info 输出文件 → spot18_data.json
   用法：node parse_spot18.js [mcp输出文件路径]（默认上次会话的文件；每日任务须传本次新落盘文件）
   日期自动取 price_table 内最大 trade_date；当日区数<10 视为无有效数据退出（exit 2），防过期覆盖 */
const fs=require('fs');
const IN=process.argv[2]||'c:/Users/警长大人/.trae-cn/work/.trae/mcp-output/44eb9bec-7eb0-44e5-ac02-4adb224237e6.txt';
/* n127k: OUT 三段兜底 SPOT18_OUT → SPOT18_WORK/spot18_data.json → 本机默认（云端 Pipeline A 曾经 PARSE_FAILED 根因：只认 SPOT18_OUT） */
const path=require('path');
const OUT=process.env.SPOT18_OUT||(process.env.SPOT18_WORK?path.join(process.env.SPOT18_WORK,'spot18_data.json'):'c:/Users/警长大人/.trae-cn/work/spot18_data.json');
const raw=fs.readFileSync(IN,'utf8');
function scan(s,from,open,close){
  let dep=0,inS=false,q='';
  for(let i=from;i<s.length;i++){
    const c=s[i];
    if(inS){ if(c==='\\'){i++;continue;} if(c===q){inS=false;} continue; }
    if(c==='"'||c==="'"){inS=true;q=c;continue;}
    if(c===open)dep++;
    else if(c===close){dep--; if(dep===0)return i+1;}
  }
  return -1;
}
const a=raw.indexOf('[');
const wrap=JSON.parse(raw.slice(a,scan(raw,a,'[',']')));
const txt=wrap[0].text;
const mk=txt.indexOf('详细结果');
const start=txt.indexOf('{',mk>0?mk:0);
const j=JSON.parse(txt.slice(start,scan(txt,start,'{','}')));
const d=j.data||{};
const ex=d.executions||j.executions||[];
const exec0=ex.find(e=>e.tool_id==='f9_commodity_future_spot_price_table');
if(!exec0){ console.log('NO_PRICE_TABLE'); process.exit(2); }
const rows=((exec0.data.result_sets)[0]).rows;
if(!rows||!rows.length){ console.log('NO_ROWS'); process.exit(2); }
const dates=rows.map(r=>r.trade_date).sort();
const date=dates[dates.length-1];
const today=rows.filter(r=>r.trade_date===date);
console.log('latest date='+date+' regions='+today.length);
if(today.length<10){ console.log('INSUFFICIENT_REGIONS('+today.length+')_ABORT'); process.exit(2); }
let sum=0; const reg={};
for(const r of today){ reg[r.region_name]=+r.spot_price; sum+=+r.spot_price; }
const avg=+(sum/today.length).toFixed(3);
console.log('AVG='+avg+' regions='+JSON.stringify(reg));
/* 全历史每日均价（与页面 prev/环比口径一致：不跳周末报价日） */
const days={};
for(const r of rows){ (days[r.trade_date]=days[r.trade_date]||[]).push(+r.spot_price); }
const histArr=Object.keys(days).sort().map(k=>({d:k,avg:+(days[k].reduce((x,y)=>x+y,0)/days[k].length).toFixed(3)}));
console.log('hist days='+histArr.length+' last3='+JSON.stringify(histArr.slice(-3)));
/* 防旧盖新：新 AVG 与历史末条完全相同且日期未推进时视为无新数据
   n126: 基准文件缺失（云端首次跑/预置失败）不再崩——old=null 时跳过去重判定，按新数据处理 */
let old=null; try{ old=JSON.parse(fs.readFileSync(OUT,'utf8')); }catch(e){ console.log('OLD_BASE_MISSING'); }
if(old&&old.date===date&&old.avg===avg){ console.log('NO_CHANGE date='+date+' avg='+avg+'（线上已是最新，无需推送）'); process.exit(0); }
if(old&&date<old.date){ console.log('STALE_INPUT date='+date+' < 线上 '+old.date+'，拒绝覆盖'); process.exit(2); }
fs.writeFileSync(OUT,JSON.stringify({date,avg,regions:reg,hist:histArr,src:'通达信F9 现货18地区均价(经TDX接口)',updated:new Date().toISOString()},null,0));
console.log('WROTE spot18_data.json date='+date+' avg='+avg+' (prev '+old.date+'='+old.avg+')');
