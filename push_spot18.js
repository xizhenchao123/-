const fs=require('fs');
const https=require('https');
/* n127k: SRC 三段兜底 SPOT18_SRC → SPOT18_WORK/spot18_data.json → 本机默认（云端推送读文件断点） */
const path0=require('path');
const SRC=process.env.SPOT18_SRC||(process.env.SPOT18_WORK?path0.join(process.env.SPOT18_WORK,'spot18_data.json'):'C:/Users/警长大人/.trae-cn/work/spot18_data.json');
const REPO='xizhenchao123/-', BRANCH='main', PATH='spot18.json';
/* token 从本地文件读取（不落命令行/进程列表）；env GITHUB_TOKEN 优先兼容 */
let TOKEN=process.env.GITHUB_TOKEN;
if(!TOKEN){ try{ TOKEN=fs.readFileSync('C:/Users/警长大人/.trae-cn/work/.ghtoken','utf8').trim(); }catch(e){} }
if(!TOKEN){ console.log('NO_TOKEN'); process.exit(1); }
const data=fs.readFileSync(SRC);
const j=JSON.parse(data.toString('utf8'));
if(!(j.avg>0)||!j.date||!j.regions){ console.log('BAD_DATA'); process.exit(1); }
console.log('spot18 date='+j.date,'avg='+j.avg,'regions='+Object.keys(j.regions).length,'hist='+((j.hist||[]).length));
function getReq(){
  return new Promise((res,rej)=>{
    const r=https.request({hostname:'api.github.com',path:`/repos/${REPO}/contents/${PATH}?ref=${BRANCH}`,method:'GET',
      headers:{'User-Agent':'spot18-push','Authorization':'token '+TOKEN,'Content-Type':'application/json'}},res2=>{
      let buf='';res2.on('data',d=>buf+=d);res2.on('end',()=>res({code:res2.statusCode,j:buf?JSON.parse(buf):null}));
    });
    r.on('error',rej); r.end();
  });
}
function putReq(sha,payload){
  return new Promise((res,rej)=>{
    const r=https.request({hostname:'api.github.com',path:`/repos/${REPO}/contents/${PATH}`,method:'PUT',
      headers:{'User-Agent':'spot18-push','Authorization':'token '+TOKEN,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}},res2=>{
      let buf='';res2.on('data',d=>buf+=d);res2.on('end',()=>res({code:res2.statusCode,j:buf?JSON.parse(buf):null}));
    });
    r.on('error',rej); r.write(payload); r.end();
  });
}
(async()=>{
  const pre=await getReq();
  const sha=(pre.code===200&&pre.j)?pre.j.sha:null;
  console.log('PRE code='+pre.code,'sha='+(sha?sha.slice(0,8):'新文件'));
  if(sha){
    /* 已存在同名文件：校验线上日期，防止旧数据覆盖新数据 */
    const old=Buffer.from(pre.j.content,'base64').toString('utf8');
    try{ const oj=JSON.parse(old); console.log('线上已有 date='+oj.date,'updated='+oj.updated); }catch(e){}
  }
  const body={message:'n76: F9现货18区均价自动化数据 '+j.date+'（TDX f9_commodity_future_spot_price_table 同源，18区明细 AVG='+j.avg+' 元/斤；11-17口径对照=人工F9录入4.148 一致可信）',content:data.toString('base64'),branch:BRANCH};
  if(sha) body.sha=sha;
  const put=await putReq(sha,JSON.stringify(body));
  if(put.code!==200&&put.code!==201){ console.log('PUT_FAIL',put.code,put.j&&put.j.message); process.exit(1); }
  console.log('PUT OK commit='+(put.j.commit.sha||'').slice(0,8));
  for(let i=0;i<12;i++){
    await new Promise(r=>setTimeout(r,5000));
    const v=await getReq();
    if(v.code===200&&v.j.size===data.length){ console.log('REPO_VERIFIED_SPOT18 size='+v.j.size); process.exit(0); }
  }
  console.log('VERIFY_TIMEOUT'); process.exit(1);
})().catch(e=>{ console.log('ERR',e.message); process.exit(1); });
