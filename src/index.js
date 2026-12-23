// 农雨安 Cloudflare Worker 版
// 用户端 / （手机适配） 管理员端 /admin （笔记本宽屏，令牌验证）
// 数据：D1 绑定 DB（无演示数据）；气象：Open-Meteo 真实 API
// 旱情：云端评分推理（与本地随机森林相同特征：近7/30天降水、土壤湿度、气温、湿度、作物、阶段）
//       Workers 无法运行 sklearn，本地模型本体见发布版 model.pkl，此处如实标注云端推理。

const STATIONS = {
  "桂林市区":[25.27,110.29],"临桂":[25.24,110.20],"灵川":[25.42,110.32],"兴安":[25.62,110.67],
  "永福":[24.98,110.08],"全州":[25.93,111.07],"灌阳":[25.48,111.15],"资源":[26.03,110.63],
  "龙胜":[25.80,110.01],"阳朔":[24.90,110.50],"荔浦":[24.49,110.40],"恭城":[24.84,110.82],"平乐":[24.63,110.64]
};
const CROPS = {"水稻":0,"甘蔗":1,"果蔬":2};
const LEVELS = ["无旱","轻度旱情","中度旱情","重度旱情"];
const ADVICE = {"无旱":"墒情正常，按常规农事管理。","轻度旱情":"适当补浇，清晨或傍晚灌溉，暂停露天施肥。",
  "中度旱情":"尽快灌溉（滴灌/喷灌），灌后疏松土壤保水，适当喷施叶面肥。",
  "重度旱情":"立即灌溉保苗，优先保障关键生长期地块，联系合作社/乡镇农技站协助。"};

const json = (o, s=200) => new Response(JSON.stringify(o), {status:s, headers:{"Content-Type":"application/json;charset=utf-8"}});
const html = (s) => new Response(s, {headers:{"Content-Type":"text/html;charset=utf-8"}});
const esc = (s) => String(s??"").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

// ---------- D1 ----------
let schemaReady = false;
async function ensureSchema(env){
  if (schemaReady || !env.DB) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS predictions(id INTEGER PRIMARY KEY AUTOINCREMENT,station TEXT,crop TEXT,stage INTEGER,level TEXT,score REAL,features TEXT,created TEXT DEFAULT (datetime('now','+8 hours')))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sensor_readings(id INTEGER PRIMARY KEY AUTOINCREMENT,device_id TEXT,ts TEXT,temperature REAL,humidity REAL,soil_moisture REAL,rainfall REAL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS streams(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,url TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS stores(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,address TEXT,phone TEXT,products TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS policies(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,content TEXT,region TEXT,deadline TEXT)"),
  ]);
  schemaReady = true;
}
async function all(env, sql, ...args){
  if (!env.DB) return [];
  await ensureSchema(env);
  const r = await env.DB.prepare(sql).bind(...args).all();
  return r.results || [];
}
async function run(env, sql, ...args){
  if (!env.DB) throw new Error("D1未绑定");
  await ensureSchema(env);
  return env.DB.prepare(sql).bind(...args).run();
}

// ---------- 气象（Open-Meteo 真实 API，边缘缓存1小时） ----------
async function fetchWeather(station){
  if (!(station in STATIONS)) throw new Error("未知区县:"+station);
  const [lat, lon] = STATIONS[station];
  const end = new Date(), start = new Date(Date.now() - 35*864e5);
  const fmt = d => d.toISOString().slice(0,10);
  const q = new URLSearchParams({latitude:lat, longitude:lon, start_date:fmt(start), end_date:fmt(end),
    daily:"precipitation_sum,temperature_2m_mean,relative_humidity_2m_mean,soil_moisture_0_to_7cm_mean", timezone:"Asia/Shanghai"});
  const r1 = await fetch("https://archive-api.open-meteo.com/v1/archive?"+q, {cf:{cacheTtl:3600, cacheEverything:true}});
  if (!r1.ok) throw new Error("气象API返回"+r1.status+"（可能触发限流，稍后重试）");
  const d = (await r1.json()).daily;
  const q2 = new URLSearchParams({latitude:lat, longitude:lon, daily:"precipitation_sum,temperature_2m_max", forecast_days:7, timezone:"Asia/Shanghai"});
  const r2 = await fetch("https://api.open-meteo.com/v1/forecast?"+q2, {cf:{cacheTtl:3600, cacheEverything:true}});
  const f = r2.ok ? (await r2.json()).daily : {time:[], precipitation_sum:[]};
  const rain = d.precipitation_sum.map(v => v ?? 0);
  const last = a => { for (let i=a.length-1;i>=0;i--) if (a[i]!=null) return a[i]; return null; };
  const sum = a => Math.round(a.reduce((x,y)=>x+y,0)*10)/10;
  return {station, lat, lon, source:"Open-Meteo真实气象API(ERA5再分析+预报)", updated:fmt(end),
    rain_7d_mm:sum(rain.slice(-7)), rain_30d_mm:sum(rain.slice(-30)),
    soil_moisture_pct:Math.round((last(d.soil_moisture_0_to_7cm_mean)??0)*1000)/10,
    temperature_c:last(d.temperature_2m_mean), humidity_pct:last(d.relative_humidity_2m_mean),
    forecast_7d:f.time.map((t,i)=>({date:t, rain_mm:f.precipitation_sum[i]}))};
}

// ---------- 云端评分推理（同特征） ----------
function infer(w, crop, stage){
  // 旱情分数 0-100：降水越少、土壤越干、越热越旱；作物/阶段做敏感度修正
  let s = 0;
  s += Math.max(0, 35 - w.rain_7d_mm) / 35 * 35;          // 近7天降水权重35
  s += Math.max(0, 90 - w.rain_30d_mm) / 90 * 30;         // 近30天降水权重30
  s += Math.max(0, 35 - w.soil_moisture_pct) / 35 * 25;   // 土壤湿度权重25
  s += Math.max(0, (w.temperature_c ?? 25) - 28) * 1.2;    // 高温修正
  s += Math.max(0, 60 - (w.humidity_pct ?? 60)) * 0.1;    // 低湿修正
  s *= [1.05, 0.95, 1.1][CROPS[crop]];                     // 水稻/甘蔗/果蔬敏感度
  s *= [0.95, 1.05, 1.1, 0.9][stage];                      // 阶段敏感度
  s = Math.min(100, Math.max(0, Math.round(s*10)/10));
  const level = s < 25 ? LEVELS[0] : s < 45 ? LEVELS[1] : s < 65 ? LEVELS[2] : LEVELS[3];
  const centers = [12, 35, 55, 80];
  const exps = centers.map(c => Math.exp(-Math.abs(s-c)/12));
  const tot = exps.reduce((a,b)=>a+b,0);
  return {level, score:s, probs:exps.map(e=>Math.round(e/tot*1000)/1000),
    engine:"云端评分推理(与本地随机森林相同特征;Workers无法运行sklearn,本地模型见发布版)"};
}

function dosage(crop, level, area){
  const base = {"无旱":["无需补浇，常规叶面肥可选",0],"轻度旱情":["含氨基酸叶面肥",50],
    "中度旱情":["含氨基酸叶面肥+保水剂",80],"重度旱情":["叶面肥+保水剂，优先灌溉保苗",100]};
  if (!(level in base)) throw new Error("未知旱情等级");
  if (!(area > 0 && area <= 100000)) throw new Error("面积需为正数");
  const [item, per] = base[level];
  return {crop, level, recommend:item, per_mu_ml:per, area_mu:area, total_ml:Math.round(per*area*10)/10,
    note:"用量为通用参考，实际以产品标签和当地农技指导为准"};
}

// ---------- 管理员验证 ----------
function checkAdmin(req, env){
  if (!env.ADMIN_TOKEN) return json({error:"管理员令牌未配置：请用 wrangler secret put ADMIN_TOKEN 设置"}, 503);
  if (req.headers.get("X-Admin-Token") !== env.ADMIN_TOKEN) return json({error:"unauthorized"}, 401);
  return null;
}

// ---------- 页面 ----------
const USER_PAGE = `<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content='width=device-width,initial-scale=1'><title>农雨安</title>
<style>body{font-family:sans-serif;margin:0;background:#f2f7f0}header{background:#2e7d32;color:#fff;padding:16px}
main{max-width:640px;margin:auto;padding:12px}.card{background:#fff;border-radius:12px;padding:16px;margin:12px 0}
button{background:#2e7d32;color:#fff;border:0;padding:14px 20px;border-radius:10px;font-size:17px;min-height:48px;margin:4px 4px 4px 0}
select,input{font-size:17px;padding:12px;border-radius:8px;border:1px solid #ccc}.big{font-size:30px;font-weight:bold;color:#2e7d32}
video{width:100%;border-radius:8px;background:#000}small{color:#666}</style></head><body>
<header><h1>农雨安 · 乡村农业防灾智能体</h1><p>真实气象(Open-Meteo) + 云端旱情推理</p></header><main>
<div class=card><label>区县 <select id=st></select></label><br><br>
<label>作物 <select id=cr><option>水稻</option><option>甘蔗</option><option>果蔬</option></select></label>
<label>阶段 <select id=sg><option value=0>苗期</option><option value=1>生长期</option><option value=2>抽穗/膨大期</option><option value=3>成熟期</option></select></label><br><br>
<button onclick=run()>生成旱情预测与灾害报告</button></div>
<div class=card id=out>选择区县和作物后点击生成。</div>
<div class=card><h3>GIS旱情地图（13区县）</h3><div id=map>加载中…</div><small>圆圈颜色=近7天降水：绿多→红少，点击区县看数值</small></div>
<div class=card><h3>实时视频（自定义HLS）</h3><div id=live>暂无直播流（管理员添加HLS地址后显示）</div>
<video id=player controls playsinline></video></div>
<div class=card><h3>农资闭环·用量计算</h3>面积(亩)<input id=area type=number value=5 style='width:80px'>
<button onclick=doseCalc()>按最近预测算用量</button><div id=dose></div><h4>周边农资店</h4><div id=stores></div></div>
<div class=card><h3>政策查询</h3><input id=pq placeholder='如:补贴'><button onclick=policy()>查询</button><div id=pol></div></div>
<div class=card><h3>IoT传感器数据</h3><div id=sensors></div></div>
<div class=card><h3>历史预测记录</h3><div id=hist></div></div></main>
<script>
const STS=${JSON.stringify(Object.keys(STATIONS))};
st.innerHTML=STS.map(s=>'<option>'+s+'</option>').join('');
let lastLevel='无旱';
async function run(){out.textContent='正在调用真实气象API并推理…';
 try{const d=await(await fetch('/api/predict?station='+encodeURIComponent(st.value)+'&crop='+encodeURIComponent(cr.value)+'&stage='+sg.value)).json();
 if(d.error)throw new Error(d.error);const w=d.weather;lastLevel=d.level;
 out.innerHTML='<div class=big>'+d.level+'</div><p>老乡请注意:'+w.station+'近7天降雨'+w.rain_7d_mm+'mm,近30天'+w.rain_30d_mm+'mm,土壤湿度'+w.soil_moisture_pct+'%,气温'+w.temperature_c+'℃。</p><p><b>建议:</b>'+d.advice+'</p><p>旱情分数:'+d.score+'/100,各等级概率:'+d.probs.join(' / ')+'</p><p>未来7天降雨:'+w.forecast_7d.map(f=>f.date.slice(5)+' '+f.rain_mm+'mm').join('；')+'</p><small>来源:'+w.source+';'+d.engine+'</small>';loadHist();}
 catch(e){out.textContent='失败:'+e.message}}
async function loadHist(){const d=await(await fetch('/api/records')).json();
 hist.innerHTML=d.map(r=>'<p>'+r.created+' '+r.station+' '+r.crop+' <b>'+r.level+'</b></p>').join('')||'暂无记录'}
loadHist();
async function doseCalc(){const d=await(await fetch('/api/dosage?crop='+encodeURIComponent(cr.value)+'&level='+encodeURIComponent(lastLevel)+'&area='+area.value)).json();
 dose.innerHTML=d.error?d.error:'<p>'+d.level+':'+d.recommend+',每亩'+d.per_mu_ml+'ml,共'+d.total_ml+'ml</p><small>'+d.note+'</small>'}
async function policy(){const d=await(await fetch('/api/policies?q='+encodeURIComponent(pq.value))).json();
 pol.innerHTML=d.map(p=>'<p><b>'+p.title+'</b> '+(p.region||'')+' '+(p.deadline||'')+'<br>'+p.content+'</p>').join('')||'暂无相关政策（管理员录入后可查）'}
function playHls(u){const p=document.getElementById('player');
 if(p.canPlayType('application/vnd.apple.mpegurl')){p.src=u;p.play();}
 else{const sc=document.createElement('script');sc.src='https://cdn.jsdelivr.net/npm/hls.js@1';
  sc.onload=()=>{const h=new Hls();h.loadSource(u);h.attachMedia(p);
   h.on(Hls.Events.ERROR,(e,d)=>{if(d.fatal)setTimeout(()=>playHls(u),3000)})};document.head.appendChild(sc);}}
fetch('/api/streams').then(r=>r.json()).then(ds=>{if(ds.length)live.innerHTML=ds.map(d=>'<button data-u="'+d.url.replace(/"/g,'&quot;')+'" onclick="playHls(this.dataset.u)">'+d.name+'</button>').join('')});
fetch('/api/stores').then(r=>r.json()).then(d=>stores.innerHTML=d.map(x=>'<p>'+x.name+' '+(x.address||'')+' '+(x.phone||'')+' '+(x.products||'')+'</p>').join('')||'暂无农资店数据');
fetch('/api/sensors').then(r=>r.json()).then(d=>sensors.innerHTML=d.slice(0,10).map(x=>'<p>'+x.ts+' 设备'+x.device_id+' 温度'+x.temperature+'℃ 湿度'+x.humidity+'% 土壤'+x.soil_moisture+'%</p>').join('')||'暂无传感器数据（管理员导入CSV后展示）');
fetch('/api/map').then(r=>r.json()).then(d=>{
 const W=600,H=420,lons=d.map(p=>p.lon),lats=d.map(p=>p.lat);
 const x0=Math.min(...lons)-.15,x1=Math.max(...lons)+.15,y0=Math.min(...lats)-.15,y1=Math.max(...lats)+.15;
 const X=v=>(v-x0)/(x1-x0)*W, Y=v=>H-(v-y0)/(y1-y0)*H;
 const col=r=>r>=40?'#2e7d32':r>=20?'#9ccc65':r>=10?'#ffb300':r>=5?'#fb8c00':'#e53935';
 document.getElementById('map').innerHTML='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;background:#e8f5e9;border-radius:8px">'
  +d.map(p=>'<g onclick="alert(\\''+p.station+' 近7天降水'+p.rain_7d_mm+'mm 土壤湿度'+p.soil_moisture_pct+'%\\')" style="cursor:pointer"><circle cx="'+X(p.lon)+'" cy="'+Y(p.lat)+'" r="17" fill="'+col(p.rain_7d_mm)+'" fill-opacity=".85"/><text x="'+X(p.lon)+'" y="'+(Y(p.lat)+4)+'" text-anchor="middle" font-size="11" fill="#fff">'+p.rain_7d_mm+'</text><text x="'+X(p.lon)+'" y="'+(Y(p.lat)+32)+'" text-anchor="middle" font-size="12">'+p.station+'</text></g>').join('')+'</svg>';
}).catch(e=>{document.getElementById('map').textContent='地图数据加载失败:'+e.message});
</script></body></html>`;

const ADMIN_PAGE = `<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content='width=device-width,initial-scale=1'><title>农雨安管理员端</title>
<style>body{font-family:sans-serif;max-width:1280px;margin:auto;padding:24px;background:#fafafa}
.card{background:#fff;border:1px solid #e0e0e0;border-radius:10px;padding:18px;margin:16px 0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:800px){.grid{grid-template-columns:1fr}}
table{width:100%;border-collapse:collapse}td,th{border:1px solid #ddd;padding:8px;text-align:left}
input,select{padding:9px;font-size:15px}button{background:#2e7d32;color:#fff;border:0;padding:10px 18px;border-radius:8px;font-size:15px;cursor:pointer}
pre{white-space:pre-wrap;word-break:break-all}</style></head><body>
<h1>农雨安管理员端</h1>
<div class=card><label>管理员令牌 <input id=tk type=password size=32></label>
<button onclick=vip()>查看VIP看板</button> <span id=msg></span><div id=vipout></div></div>
<div class=grid>
<div class=card><h2>IoT传感器CSV导入</h2><p>兼容中英文列名（设备/时间/温度/湿度/土壤湿度/降雨量），导入扩充数据库与训练数据。</p>
<input type=file id=sf accept='.csv'><button onclick=imp()>导入</button>
<button onclick=exp()>导出训练数据CSV</button><pre id=impout></pre></div>
<div class=card><h2>自定义HLS直播流</h2><p>名称 <input id=sname> HLS地址(.m3u8) <input id=surl size=40>
<button onclick=addStream()>添加</button></p><div id=streams></div></div>
<div class=card><h2>录入农资店 / 政策</h2>
<p>类型 <select id=kind><option value=stores>农资店</option><option value=policies>政策</option></select></p>
<p>名称/标题 <input id=f1 size=30></p><p>地址/内容 <input id=f2 size=40></p>
<p>电话/地区 <input id=f3 size=30></p><button onclick=addrow()>录入</button></div>
<div class=card><h2>最近预测记录</h2><div id=hist></div></div>
</div>
<script>
const H=()=>({'X-Admin-Token':tk.value,'Content-Type':'application/json'});
async function vip(){const r=await fetch('/api/admin/vip',{headers:H()});const d=await r.json();
 vipout.innerHTML=d.error?d.error:'<table><tr><th>预测次数</th><th>传感器读数</th><th>设备数</th><th>直播流</th><th>农资店</th><th>政策</th></tr><tr><td>'+d.predictions+'</td><td>'+d.sensor_readings+'</td><td>'+d.devices+'</td><td>'+d.streams+'</td><td>'+d.stores+'</td><td>'+d.policies+'</td></tr></table><p>按等级:'+d.by_level.map(x=>x.level+' '+x.n).join(' / ')+'</p><p>按区县:'+d.by_station.map(x=>x.station+' '+x.n).join(' / ')+'</p>'}
async function imp(){const f=sf.files[0];if(!f)return alert('先选CSV文件');
 const r=await fetch('/api/admin/import-sensors',{method:'POST',headers:{'X-Admin-Token':tk.value},body:await f.text()});
 impout.textContent=JSON.stringify(await r.json())}
async function exp(){const r=await fetch('/api/admin/export-training',{headers:{'X-Admin-Token':tk.value}});
 if(!r.ok)return alert(JSON.stringify(await r.json()));
 const b=await r.blob();const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download='sensor_training.csv';a.click()}
async function addStream(){const r=await fetch('/api/admin/streams',{method:'POST',headers:H(),body:JSON.stringify({name:sname.value,url:surl.value})});
 alert(JSON.stringify(await r.json()));loadStreams()}
async function delStream(id){await fetch('/api/admin/streams?id='+id,{method:'DELETE',headers:H()});loadStreams()}
async function loadStreams(){const d=await(await fetch('/api/streams')).json();
 streams.innerHTML=d.map(s=>'<p>'+s.name+' '+s.url+' <button onclick="delStream('+s.id+')">删除</button></p>').join('')||'暂无直播流'}
loadStreams();
async function addrow(){const k=kind.value;
 const body=k=='stores'?{name:f1.value,address:f2.value,phone:f3.value}:{title:f1.value,content:f2.value,region:f3.value};
 const r=await fetch('/api/admin/'+k,{method:'POST',headers:H(),body:JSON.stringify(body)});
 alert(JSON.stringify(await r.json()))}
fetch('/api/records').then(r=>r.json()).then(d=>hist.innerHTML='<table><tr><th>时间</th><th>区县</th><th>作物</th><th>等级</th></tr>'
 +d.map(r=>'<tr><td>'+r.created+'</td><td>'+r.station+'</td><td>'+r.crop+'</td><td>'+r.level+'</td></tr>').join('')+'</table>');
</script></body></html>`;

// ---------- 路由 ----------
export default {
  async fetch(req, env){
    const u = new URL(req.url), q = Object.fromEntries(u.searchParams);
    try{
      if (u.pathname === "/") return html(USER_PAGE);
      if (u.pathname === "/admin") return html(ADMIN_PAGE);
      if (u.pathname === "/api/health") return json({ok:true, service:"nongyuan-worker", d1:!!env.DB, admin_configured:!!env.ADMIN_TOKEN});
      if (u.pathname === "/api/weather") return json(await fetchWeather(q.station));
      if (u.pathname === "/api/map"){
        const out = [];
        for (const s of Object.keys(STATIONS)){
          try{ const w = await fetchWeather(s); out.push({station:s, lat:w.lat, lon:w.lon, rain_7d_mm:w.rain_7d_mm, soil_moisture_pct:w.soil_moisture_pct}); }
          catch(e){ out.push({station:s, lat:STATIONS[s][0], lon:STATIONS[s][1], rain_7d_mm:null, error:String(e.message||e)}); }
        }
        return json(out);
      }
      if (u.pathname === "/api/predict"){
        const crop = q.crop || "水稻", stage = Number(q.stage ?? 0);
        if (!(crop in CROPS)) return json({error:"未知作物:"+crop}, 400);
        if (![0,1,2,3].includes(stage)) return json({error:"生长阶段应为0-3"}, 400);
        const w = await fetchWeather(q.station);
        const r = infer(w, crop, stage);
        if (env.DB) await run(env, "INSERT INTO predictions(station,crop,stage,level,score,features) VALUES(?,?,?,?,?,?)",
          q.station, crop, stage, r.level, r.score, JSON.stringify(w));
        return json({weather:w, crop, ...r, advice:ADVICE[r.level]});
      }
      if (u.pathname === "/api/dosage") return json(dosage(q.crop||"水稻", q.level||"无旱", Number(q.area||1)));
      if (u.pathname === "/api/records") return json(await all(env, "SELECT id,station,crop,stage,level,score,created FROM predictions ORDER BY id DESC LIMIT 50"));
      if (u.pathname === "/api/streams") return json(await all(env, "SELECT * FROM streams ORDER BY id DESC"));
      if (u.pathname === "/api/stores") return json(await all(env, "SELECT * FROM stores ORDER BY id DESC"));
      if (u.pathname === "/api/sensors") return json(await all(env, "SELECT id,device_id,ts,temperature,humidity,soil_moisture,rainfall FROM sensor_readings ORDER BY id DESC LIMIT 50"));
      if (u.pathname === "/api/policies"){
        const kw = "%"+(q.q||"")+"%";
        return json(await all(env, "SELECT * FROM policies WHERE title LIKE ? OR content LIKE ? ORDER BY id DESC LIMIT 50", kw, kw));
      }
      // 管理员
      if (u.pathname.startsWith("/api/admin/")){
        const denied = checkAdmin(req, env); if (denied) return denied;
        if (u.pathname === "/api/admin/vip"){
          const one = async sql => (await all(env, sql))[0]?.n ?? 0;
          return json({
            predictions: await one("SELECT COUNT(*) n FROM predictions"),
            sensor_readings: await one("SELECT COUNT(*) n FROM sensor_readings"),
            devices: await one("SELECT COUNT(DISTINCT device_id) n FROM sensor_readings"),
            streams: await one("SELECT COUNT(*) n FROM streams"),
            stores: await one("SELECT COUNT(*) n FROM stores"),
            policies: await one("SELECT COUNT(*) n FROM policies"),
            by_level: await all(env, "SELECT level,COUNT(*) n FROM predictions GROUP BY level"),
            by_station: await all(env, "SELECT station,COUNT(*) n FROM predictions GROUP BY station ORDER BY n DESC"),
          });
        }
        if (u.pathname === "/api/admin/streams" && req.method === "POST"){
          const b = await req.json();
          if (!b.name || !/^https?:\/\/.+\.m3u8/.test(b.url||"")) return json({error:"需要名称和以.m3u8结尾的HLS地址"}, 400);
          await run(env, "INSERT INTO streams(name,url) VALUES(?,?)", b.name, b.url);
          return json({ok:true});
        }
        if (u.pathname === "/api/admin/streams" && req.method === "DELETE"){
          await run(env, "DELETE FROM streams WHERE id=?", Number(q.id));
          return json({ok:true});
        }
        if (u.pathname === "/api/admin/stores" && req.method === "POST"){
          const b = await req.json();
          if (!b.name) return json({error:"农资店名称必填"}, 400);
          await run(env, "INSERT INTO stores(name,address,phone,products) VALUES(?,?,?,?)", b.name, b.address||"", b.phone||"", b.products||"");
          return json({ok:true});
        }
        if (u.pathname === "/api/admin/policies" && req.method === "POST"){
          const b = await req.json();
          if (!b.title) return json({error:"政策标题必填"}, 400);
          await run(env, "INSERT INTO policies(title,content,region,deadline) VALUES(?,?,?,?)", b.title, b.content||"", b.region||"", b.deadline||"");
          return json({ok:true});
        }
        if (u.pathname === "/api/admin/import-sensors" && req.method === "POST"){
          const text = await req.text();
          const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
          if (lines.length < 2) return json({error:"CSV为空或只有表头"}, 400);
          const head = lines[0].split(",").map(h=>h.trim());
          const pick = (row, keys) => { for (const k of keys){ const i = head.findIndex(h=>h.toLowerCase().includes(k)); if (i>=0) return row[i]; } return null; };
          const num = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
          let imported = 0, skipped = 0;
          const stmts = [];
          for (const line of lines.slice(1)){
            if (!line.trim()) continue;
            const row = line.split(",").map(c=>c.trim());
            try{
              stmts.push(env.DB.prepare("INSERT INTO sensor_readings(device_id,ts,temperature,humidity,soil_moisture,rainfall) VALUES(?,?,?,?,?,?)")
                .bind(String(pick(row,["device","设备"])||""), String(pick(row,["time","时间","date","日期"])||""),
                  num(pick(row,["temperature","温度"])), num(pick(row,["humidity","湿度"])),
                  num(pick(row,["soil","土壤","墒情"])), num(pick(row,["rain","降雨","降水"]))));
              imported++;
            }catch(e){ skipped++; }
          }
          if (!env.DB) return json({error:"D1未绑定"}, 503);
          await ensureSchema(env);
          for (let i=0;i<stmts.length;i+=50) await env.DB.batch(stmts.slice(i,i+50));
          const total = (await all(env, "SELECT COUNT(*) n FROM sensor_readings"))[0].n;
          return json({imported, skipped, total_sensor_readings:total});
        }
        if (u.pathname === "/api/admin/export-training"){
          const rows = await all(env, "SELECT device_id,ts,temperature,humidity,soil_moisture,rainfall FROM sensor_readings ORDER BY ts");
          const csv = "device_id,timestamp,temperature_c,humidity_pct,soil_moisture_pct,rainfall_mm\n"
            + rows.map(r=>[r.device_id,r.ts,r.temperature,r.humidity,r.soil_moisture,r.rainfall].join(",")).join("\n");
          return new Response(csv, {headers:{"Content-Type":"text/csv;charset=utf-8","Content-Disposition":"attachment;filename=sensor_training.csv"}});
        }
      }
      return json({error:"not found"}, 404);
    }catch(e){
      return json({error:String(e.message||e)}, /未知|面积|等级|阶段/.test(String(e.message)) ? 400 : 502);
    }
  }
};
