// 农雨安 Cloudflare Worker 完整版 v2.1
// 用户端 / 手机窄栏+底部导航；管理员端 /admin 笔记本宽屏左侧栏（令牌验证）
// D1绑定DB无演示数据；Open-Meteo真实气象；云端评分推理(同本地模型特征,如实标注)
// v2.1: 地块作物季档案、预警闭环、多灾种风险、农户一页报告、灌溉量估算
const STATIONS={
"秀峰":[25.28,110.29],"叠彩":[25.30,110.30],"象山":[25.25,110.28],"七星":[25.26,110.32],
"临桂":[25.24,110.20],"阳朔":[24.90,110.50],"灵川":[25.42,110.32],"全州":[25.93,111.07],
"兴安":[25.62,110.67],"永福":[24.98,110.08],"灌阳":[25.48,111.15],"龙胜":[25.80,110.01],
"资源":[26.03,110.63],"平乐":[24.63,110.64],"荔浦":[24.49,110.40],"恭城":[24.84,110.82]};
STATIONS["桂林市区"]=STATIONS["七星"];
const CROPS={"水稻":0,"甘蔗":1,"果蔬":2,"柑橘":2,"玉米":0,"蔬菜":2};
const STAGES=["苗期","生长期","抽穗/膨大期","成熟期"];
const LEVELS=["无旱","轻度旱情","中度旱情","重度旱情"];
const ADVICE={"无旱":"墒情正常，按常规农事管理。","轻度旱情":"适当补浇，清晨或傍晚灌溉，暂停露天施肥。",
"中度旱情":"尽快灌溉（滴灌/喷灌），灌后疏松土壤保水，适当喷施叶面肥。",
"重度旱情":"立即灌溉保苗，优先保障关键生长期地块，联系合作社/乡镇农技站协助。"};
const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{"Content-Type":"application/json;charset=utf-8"}});
const html=s=>new Response(s,{headers:{"Content-Type":"text/html;charset=utf-8"}});
let schemaReady=false;
async function ensureSchema(env){if(schemaReady||!env.DB)return;
 await env.DB.batch([
 "CREATE TABLE IF NOT EXISTS predictions(id INTEGER PRIMARY KEY AUTOINCREMENT,station TEXT,crop TEXT,stage INTEGER,level TEXT,score REAL,features TEXT,created TEXT DEFAULT (datetime('now','+8 hours')))",
 "CREATE TABLE IF NOT EXISTS sensor_readings(id INTEGER PRIMARY KEY AUTOINCREMENT,device_id TEXT,ts TEXT,temperature REAL,humidity REAL,soil_moisture REAL,rainfall REAL)",
 "CREATE TABLE IF NOT EXISTS streams(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,url TEXT)",
 "CREATE TABLE IF NOT EXISTS stores(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,address TEXT,phone TEXT,products TEXT)",
 "CREATE TABLE IF NOT EXISTS policies(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,content TEXT,region TEXT,deadline TEXT)",
 "CREATE TABLE IF NOT EXISTS parcels(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT,name TEXT,county TEXT,village TEXT,area_mu REAL,crop TEXT,sowing_date TEXT,stage INTEGER DEFAULT 1,irrigation_type TEXT,water_source TEXT,low_lying INTEGER DEFAULT 0,created TEXT DEFAULT (datetime('now','+8 hours')))",
 "CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT,parcel_id INTEGER,county TEXT,crop TEXT,hazard TEXT,level TEXT,score REAL,evidence TEXT,status TEXT DEFAULT '待确认',created TEXT DEFAULT (datetime('now','+8 hours')),ack_at TEXT,closed_at TEXT)",
 "CREATE TABLE IF NOT EXISTS alert_actions(id INTEGER PRIMARY KEY AUTOINCREMENT,alert_id INTEGER,action TEXT,note TEXT,created TEXT DEFAULT (datetime('now','+8 hours')))"
 ].map(s=>env.DB.prepare(s)));schemaReady=true;}
async function all(env,sql,...a){if(!env.DB)return[];await ensureSchema(env);return (await env.DB.prepare(sql).bind(...a).all()).results||[];}
async function run(env,sql,...a){if(!env.DB)throw new Error("D1未绑定");await ensureSchema(env);return env.DB.prepare(sql).bind(...a).run();}
const r1=v=>Math.round(v*10)/10;
async function fetchWeather(station){
 if(!(station in STATIONS))throw new Error("未知区县:"+station);
 const[lat,lon]=STATIONS[station],end=new Date(),start=new Date(Date.now()-35*864e5),fmt=d=>d.toISOString().slice(0,10);
 const daily="precipitation_sum,temperature_2m_mean,temperature_2m_max,temperature_2m_min,relative_humidity_2m_mean,soil_moisture_0_to_7cm_mean,wind_speed_10m_max,shortwave_radiation_sum,et0_fao_evapotranspiration";
 const q=new URLSearchParams({latitude:lat,longitude:lon,start_date:fmt(start),end_date:fmt(end),daily,timezone:"Asia/Shanghai"});
 const r=await fetch("https://archive-api.open-meteo.com/v1/archive?"+q,{cf:{cacheTtl:3600,cacheEverything:true}});
 if(!r.ok)throw new Error("气象API返回"+r.status+"（可能触发限流，稍后重试）");
 const d=(await r.json()).daily;
 const q2=new URLSearchParams({latitude:lat,longitude:lon,daily,forecast_days:7,timezone:"Asia/Shanghai"});
 const r2=await fetch("https://api.open-meteo.com/v1/forecast?"+q2,{cf:{cacheTtl:3600,cacheEverything:true}});
 const f=r2.ok?(await r2.json()).daily:{time:[],precipitation_sum:[],temperature_2m_mean:[],temperature_2m_max:[],temperature_2m_min:[],wind_speed_10m_max:[]};
 const rain=d.precipitation_sum.map(v=>v??0),last=a=>{for(let i=a.length-1;i>=0;i--)if(a[i]!=null)return a[i];return null;};
 const sum=a=>r1(a.reduce((x,y)=>x+(y||0),0));
 let dry=0;for(let i=rain.length-1;i>=0;i--){if(rain[i]<1)dry++;else break;}
 const fc=f.time.map((t,i)=>({date:t,rain_mm:f.precipitation_sum[i]??0,tmean:f.temperature_2m_mean?.[i],tmax:f.temperature_2m_max?.[i],tmin:f.temperature_2m_min?.[i],wind:f.wind_speed_10m_max?.[i]}));
 return{station,lat,lon,source:"Open-Meteo真实气象API(ERA5再分析+预报)",updated:fmt(end),
 rain_1d_mm:r1(rain.at(-1)||0),rain_3d_mm:sum(rain.slice(-3)),rain_7d_mm:sum(rain.slice(-7)),rain_30d_mm:sum(rain.slice(-30)),
 dry_days:dry,soil_moisture_pct:r1((last(d.soil_moisture_0_to_7cm_mean)??0)*100),
 temperature_c:last(d.temperature_2m_mean),tmax_c:last(d.temperature_2m_max),tmin_c:last(d.temperature_2m_min),
 humidity_pct:last(d.relative_humidity_2m_mean),wind_kmh:last(d.wind_speed_10m_max),
 radiation:last(d.shortwave_radiation_sum),et0_mm:last(d.et0_fao_evapotranspiration),
 recent:d.time.slice(-7).map((t,i)=>{const j=d.time.length-7+i;return{date:t,rain_mm:rain[j],tmean:d.temperature_2m_mean[j],tmax:d.temperature_2m_max[j],tmin:d.temperature_2m_min[j]};}),
 forecast_7d:fc,forecast_3d_rain_mm:sum(fc.slice(0,3).map(x=>x.rain_mm)),forecast_7d_rain_mm:sum(fc.map(x=>x.rain_mm))};}
function infer(w,crop,stage){let s=0;
 s+=Math.max(0,35-w.rain_7d_mm)/35*35;s+=Math.max(0,90-w.rain_30d_mm)/90*30;
 s+=Math.max(0,35-w.soil_moisture_pct)/35*25;s+=Math.max(0,(w.temperature_c??25)-28)*1.2;
 s+=Math.max(0,60-(w.humidity_pct??60))*.1;s*=[1.05,.95,1.1][CROPS[crop]??0];s*=[.95,1.05,1.1,.9][stage];
 s=Math.min(100,Math.max(0,r1(s)));
 const level=s<25?LEVELS[0]:s<45?LEVELS[1]:s<65?LEVELS[2]:LEVELS[3];
 const exps=[12,35,55,80].map(c=>Math.exp(-Math.abs(s-c)/12)),tot=exps.reduce((a,b)=>a+b,0);
 return{level,score:s,probs:exps.map(e=>Math.round(e/tot*1000)/1000),
 engine:"云端评分推理(与本地随机森林相同特征;Workers无法运行sklearn,本地模型见发布版)"};}
// 多灾种风险:规则评分+证据,阈值为通用参考待本地农技校准
function hazards(w,crop,stage,lowLying){
 const ev=(n,v,t)=>({指标:n,数值:v,阈值:t});
 const mk=(name,score,evidence,action)=>({hazard:name,score:Math.min(100,Math.max(0,Math.round(score))),
  level:score>=65?"高":score>=45?"中":score>=25?"低":"无",evidence,action});
 const drought=infer(w,crop,stage).score;
 const flood=Math.max(0,(w.rain_3d_mm-30))*1.1+Math.max(0,(w.forecast_3d_rain_mm-40))*0.9+(lowLying?18:0)+Math.max(0,w.rain_1d_mm-25)*1.2;
 const coldDays=w.recent.filter(x=>x.tmean!=null&&x.tmean<12).length;
 const coldWet=Math.min(45,coldDays*7)+(w.rain_7d_mm>20?14:0)+((w.radiation??15)<8?12:0);
 const hotDays=w.forecast_7d.filter(x=>x.tmax!=null&&x.tmax>=35).length;
 const heat=hotDays*20+Math.max(0,(w.tmax_c??30)-33)*8+(stage===2?15:0);
 const fcMin=Math.min(...w.forecast_7d.map(x=>x.tmean??99)),fcWind=Math.max(...w.forecast_7d.map(x=>x.wind??0));
 const coldWind=(crop==="水稻"&&stage===2)?20+Math.max(0,20-fcMin)*5+Math.max(0,fcWind-25)*1.2:Math.max(0,12-fcMin)*2;
 const fcTmin=Math.min(...w.forecast_7d.map(x=>x.tmin??99));
 const frost=Math.max(0,2-fcTmin)*14+(fcTmin<=2&&(crop==="柑橘"||crop==="果蔬")?12:0);
 return[
  mk("干旱",drought,[ev("近7天降水mm",w.rain_7d_mm,"<35偏少"),ev("近30天降水mm",w.rain_30d_mm,"<90偏少"),ev("土壤湿度%",w.soil_moisture_pct,"<35偏干"),ev("连续无雨天",w.dry_days,"≥7关注")],ADVICE[infer(w,crop,stage).level]),
  mk("洪涝/渍害",flood,[ev("近3天降水mm",w.rain_3d_mm,">30关注"),ev("未来3天预报mm",w.forecast_3d_rain_mm,">40关注"),ev("地块低洼",lowLying?"是":"否","是则加权")],"提前疏通排水沟，低洼地块备抽水设备，雨后及时排涝防烂根。"),
  mk("低温阴雨",coldWet,[ev("近7天均温<15℃天数",coldDays,"≥3关注"),ev("近7天降水mm",w.rain_7d_mm,">20"),ev("日辐射MJ/m²",w.radiation,"<8寡照")],"推迟移栽/施肥，覆盖保温，注意苗期立枯病防治。"),
  mk("高温热害",heat,[ev("未来7天≥35℃天数",hotDays,"≥2关注"),ev("今日最高温℃",w.tmax_c,">33"),ev("生育期",STAGES[stage],"抽穗期最敏感")],"深水调温、避开正午作业，叶面喷水降温，防花粉败育。"),
  mk("寒露风",coldWind,[ev("未来7天最低日均温℃",fcMin===99?null:fcMin,"<20关注"),ev("未来7天最大风速km/h",fcWind,">25"),ev("作物/生育期",crop+"/"+STAGES[stage],"晚稻抽穗期重点")],"灌深水保温，喷施叶面肥增强抗性，关注天气预报提前防范。"),
  mk("霜冻",frost,[ev("未来7天最低温℃",fcTmin===99?null:fcTmin,"≤2关注"),ev("作物",crop,"柑橘/果树重点")],"果园熏烟/覆盖/灌水保温，霜后及时修剪受冻枝。")];}
function irrigation(w,crop,stage,areaMu){
 const Kc={"水稻":[1.05,1.1,1.2,0.9],"甘蔗":[0.6,1.0,1.25,0.75],"果蔬":[0.6,0.9,1.05,0.8],"柑橘":[0.7,0.8,0.85,0.75],"玉米":[0.5,0.9,1.15,0.7],"蔬菜":[0.6,0.9,1.05,0.8]};
 const kc=(Kc[crop]||Kc["水稻"])[stage],et0=w.et0_mm??Math.max(1,(w.temperature_c??25)*0.14);
 const etc=r1(kc*et0),effRain=r1(Math.min(w.rain_7d_mm,etc*7)*0.8/7);
 const deficit=Math.max(0,r1(etc-effRain-(w.soil_moisture_pct>30?1:0)));
 const mm=r1(deficit*3); // 建议一次补3天缺水
 return{kc,et0_mm:r1(et0),etc_mm_day:etc,effective_rain_mm_day:effRain,deficit_mm_day:deficit,
 suggest_mm:mm,suggest_m3_per_mu:r1(mm*0.667),area_mu:areaMu||null,
 total_m3:areaMu?r1(mm*0.667*areaMu):null,
 note:"ETc=Kc×ET0简易水量平衡估算,Kc为通用参考;实际以墒情和农技指导为准"+(w.et0_mm==null?"(ET0缺测,温度估算)":"")};}
function dosage(crop,level,area){const base={"无旱":["无需补浇，常规叶面肥可选",0],"轻度旱情":["含氨基酸叶面肥",50],
 "中度旱情":["含氨基酸叶面肥+保水剂",80],"重度旱情":["叶面肥+保水剂，优先灌溉保苗",100]};
 if(!(level in base))throw new Error("未知旱情等级");if(!(area>0&&area<=100000))throw new Error("面积需为正数");
 const[item,per]=base[level];return{crop,level,recommend:item,per_mu_ml:per,area_mu:area,total_ml:r1(per*area),
 note:"用量为通用参考，实际以产品标签和当地农技指导为准"};}
function checkAdmin(req,env){if(!env.ADMIN_TOKEN)return json({error:"管理员令牌未配置"},503);
 if(req.headers.get("X-Admin-Token")!==env.ADMIN_TOKEN)return json({error:"unauthorized"},401);return null;}
const CSS=`*{box-sizing:border-box}body{font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;margin:0;background:#eef5ea;color:#1c2b1a}
header{background:linear-gradient(135deg,#1b5e20,#43a047);color:#fff;padding:18px 16px 14px}
header h1{margin:0;font-size:24px}header p{margin:4px 0 0;opacity:.9;font-size:13px}
main{max-width:640px;margin:auto;padding:10px 12px 84px}
.card{background:#fff;border-radius:14px;padding:16px;margin:12px 0;box-shadow:0 2px 10px rgba(27,94,32,.08)}
.card h3{margin:0 0 10px;font-size:17px}.big{font-size:32px;font-weight:800;color:#2e7d32}
button{background:#2e7d32;color:#fff;border:0;padding:13px 18px;border-radius:10px;font-size:16px;min-height:48px;margin:4px 4px 4px 0;cursor:pointer}
button.alt{background:#e8f5e9;color:#2e7d32}button.on{background:#1b5e20}
select,input,textarea{font-size:16px;padding:11px;border-radius:8px;border:1px solid #c8d6c5;width:100%;margin:4px 0}
label{font-size:14px;color:#455a43}.row{display:flex;gap:8px}.row>*{flex:1}
video{width:100%;border-radius:10px;background:#000}small{color:#6b7d68}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.stat{background:#f1f8e9;border-radius:12px;padding:12px}.stat b{font-size:22px;color:#1b5e20;display:block}
.chip{display:inline-block;padding:6px 12px;border-radius:999px;background:#e8f5e9;margin:3px;cursor:pointer;font-size:14px}
.chip.on{background:#2e7d32;color:#fff}
.tag{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;color:#fff}
.lv高{background:#e53935}.lv中{background:#fb8c00}.lv低{background:#fdd835;color:#5d4037}.lv无{background:#43a047}
.hz{border:1px solid #e0ead9;border-radius:12px;padding:12px;margin:8px 0}
.bar{height:8px;background:#e8f5e9;border-radius:99px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,#9ccc65,#fb8c00,#e53935)}
nav{position:fixed;bottom:0;left:0;right:0;background:#fff;border-top:1px solid #dce8d8;display:flex;z-index:9}
nav button{flex:1;background:none;color:#607d5b;font-size:13px;min-height:58px;margin:0;border-radius:0}
nav button.on{color:#1b5e20;font-weight:800;background:#e8f5e9}
.view{display:none}.view.on{display:block}
.rank{display:flex;justify-content:space-between;padding:7px 4px;border-bottom:1px solid #eef3ea;cursor:pointer}
.legend span{margin-right:10px;font-size:13px}.dot{display:inline-block;width:12px;height:12px;border-radius:50%;vertical-align:-1px}
.alert{border-left:5px solid #fb8c00;background:#fff8e1;border-radius:10px;padding:12px;margin:8px 0}
table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #eef3ea;padding:7px;text-align:left;font-size:14px}`;
const USER_PAGE=`<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content='width=device-width,initial-scale=1'><title>农雨安</title><style>${CSS}</style></head><body>
<header><h1>🌾 农雨安</h1><p>乡村农业防灾智能体 · 真实气象 + 多灾种风险 + 预警闭环</p></header><main>
<section class="view on" id=v-home>
 <div class=card><h3>今日状态</h3><div class=grid id=stats><div class=stat>加载中…</div></div>
 <div id=homeAlerts></div></div>
 <div class=card><h3>旱情预测与灾害报告</h3>
 <label>区县</label><select id=st></select>
 <div class=row><div><label>作物</label><select id=cr><option>水稻</option><option>柑橘</option><option>蔬菜</option><option>玉米</option><option>甘蔗</option><option>果蔬</option></select></div>
 <div><label>生育期</label><select id=sg><option value=0>苗期</option><option value=1 selected>生长期</option><option value=2>抽穗/膨大期</option><option value=3>成熟期</option></select></div></div>
 <button onclick=runPredict()>生成预测与报告</button><div id=out></div></div>
 <div class=card><h3>多灾种风险（证据可查）</h3><div id=hazards>生成预测后显示六灾种风险。</div>
 <small>规则评分，阈值为通用参考，待本地农技校准；非确诊结论。</small></div>
 <div class=card><h3>历史预测</h3><div id=hist></div></div>
</section>
<section class=view id=v-map><div class=card><h3>GIS一张图 · 桂林16区县</h3>
 <div id=metrics></div><div id=map>加载气象数据中…</div>
 <p class=legend><span><i class=dot style="background:#2e7d32"></i> 良好</span><span><i class=dot style="background:#9ccc65"></i> 较好</span><span><i class=dot style="background:#ffb300"></i> 关注</span><span><i class=dot style="background:#fb8c00"></i> 警惕</span><span><i class=dot style="background:#e53935"></i> 高风险</span><span><i class=dot style="background:#bdbdbd"></i> 暂无数据</span></p>
 <div id=mapDetail></div><h3>区县排名</h3><div id=rank></div></div></section>
<section class=view id=v-video><div class=card><h3>实时视频 · 自定义HLS</h3>
 <div id=live>暂无直播流（管理员添加HLS地址后显示，不放演示画面）</div>
 <video id=player controls playsinline></video>
 <div class=row><button class=alt onclick=player.requestFullscreen&&player.requestFullscreen()>全屏</button>
 <button class=alt onclick=if(curUrl)playHls(curUrl)>回到直播</button></div></div></section>
<section class=view id=v-agri>
 <div class=card><h3>农资闭环 · 用量与灌溉</h3>
 <label>面积(亩)</label><input id=area type=number value=5>
 <button onclick=doseCalc()>按最近预测算用量</button><div id=dose></div><div id=irr></div>
 <h3>周边农资店</h3><div id=stores></div></div>
 <div class=card><h3>政策查询</h3><div id=pchips></div>
 <input id=pq placeholder='关键词，如 补贴'><button onclick=policy()>查询</button><div id=pol></div>
 <small>政策为辅助参考，最终以主管部门审核为准。</small></div>
 <div class=card><h3>IoT传感器</h3><div id=sensors></div></div>
</section>
<section class=view id=v-mine>
 <div class=card><h3>我的档案</h3><label>农户名（本地档案，数据按此归属）</label>
 <input id=owner placeholder='如 张三'><button onclick=saveOwner()>保存</button><span id=ownerMsg></span></div>
 <div class=card><h3>我的地块与作物季</h3><div id=parcels></div>
 <label>地块名</label><input id=pname placeholder='如 河边田'>
 <div class=row><div><label>区县</label><select id=pcounty></select></div>
 <div><label>面积(亩)</label><input id=parea type=number value=3></div></div>
 <div class=row><div><label>作物</label><select id=pcrop><option>水稻</option><option>柑橘</option><option>蔬菜</option><option>玉米</option><option>甘蔗</option></select></div>
 <div><label>生育期</label><select id=pstage><option value=0>苗期</option><option value=1 selected>生长期</option><option value=2>抽穗/膨大期</option><option value=3>成熟期</option></select></div></div>
 <label>村/屯</label><input id=pvillage><label>灌溉方式</label><input id=pirr placeholder='如 滴灌/沟灌'>
 <label><input type=checkbox id=plow style="width:auto"> 低洼地块（洪涝加权）</label><br>
 <button onclick=addParcel()>新建地块</button></div>
 <div class=card><h3>预警中心</h3><button onclick=scanAlerts()>扫描生成预警</button>
 <div id=alerts></div></div>
 <div class=card><h3>农户一页报告</h3><div id=report>先建地块，再点地块上的「报告」。</div>
 <button class=alt onclick=window.print()>打印/保存PDF</button></div>
</section>
</main>
<nav>
<button class=on onclick="go('home',this)">🏠<br>首页</button>
<button onclick="go('map',this)">🗺️<br>地图</button>
<button onclick="go('video',this)">📹<br>视频</button>
<button onclick="go('agri',this)">🧺<br>农资</button>
<button onclick="go('mine',this)">👨‍🌾<br>我的</button></nav>
<script>
const STS=${JSON.stringify(Object.keys(STATIONS).filter(s=>s!=="桂林市区"))};
const $=id=>document.getElementById(id);
st.innerHTML=STS.map(s=>'<option'+(s==='阳朔'?' selected':'')+'>'+s+'</option>').join('');
pcounty.innerHTML=STS.map(s=>'<option>'+s+'</option>').join('');
let lastLevel='无旱',lastWeather=null,curUrl='',mapData=[],metric='risk';
function go(v,b){document.querySelectorAll('.view').forEach(x=>x.classList.remove('on'));$('v-'+v).classList.add('on');
 document.querySelectorAll('nav button').forEach(x=>x.classList.remove('on'));b.classList.add('on');
 if(v==='map'&&!mapData.length)loadMap();window.scrollTo(0,0)}
const owner=()=>localStorage.getItem('ny_owner')||'';
ownerEl=$('owner');ownerEl.value=owner();
function saveOwner(){localStorage.setItem('ny_owner',ownerEl.value.trim());ownerMsg.textContent='已保存';loadParcels();loadAlerts();loadStats()}
async function api(u,o){const r=await fetch(u,o);const d=await r.json();if(d.error)throw new Error(d.error);return d}
async function loadStats(){try{const d=await api('/api/overview?owner='+encodeURIComponent(owner()));
 stats.innerHTML='<div class=stat><b>'+d.parcels+'</b>我的地块</div><div class=stat><b>'+d.open_alerts+'</b>待处置预警</div>'
 +'<div class=stat><b>'+d.streams+'</b>直播流</div><div class=stat><b>'+d.sensors+'</b>传感器读数</div>';
 homeAlerts.innerHTML=d.open_alerts?'<p>⚠️ 有 '+d.open_alerts+' 条预警待处置，去「我的→预警中心」确认。</p>':'<p>暂无待处置预警。</p>';
 }catch(e){stats.innerHTML='状态加载失败:'+e.message}}
async function runPredict(){out.textContent='正在调用真实气象API并推理…';
 try{const d=await api('/api/predict?station='+encodeURIComponent(st.value)+'&crop='+encodeURIComponent(cr.value)+'&stage='+sg.value);
 const w=d.weather;lastLevel=d.level;lastWeather=w;
 out.innerHTML='<div class=big>'+d.level+'</div><p>老乡请注意：'+w.station+'近7天降雨<b>'+w.rain_7d_mm+'mm</b>，近30天'+w.rain_30d_mm+'mm，连续无雨'+w.dry_days+'天，土壤湿度'+w.soil_moisture_pct+'%，气温'+w.temperature_c+'℃。</p>'
 +'<p><b>今日行动：</b>'+d.advice+'</p><p>旱情分数 '+d.score+'/100 · 各等级概率 '+d.probs.join(' / ')+'</p>'
 +'<p><b>灌溉估算：</b>作物需水'+d.irrigation.etc_mm_day+'mm/天，缺水'+d.irrigation.deficit_mm_day+'mm/天，建议一次补<b>'+d.irrigation.suggest_mm+'mm（约'+d.irrigation.suggest_m3_per_mu+'m³/亩）</b></p>'
 +'<p>未来7天：'+w.forecast_7d.map(f=>f.date.slice(5)+' '+f.rain_mm+'mm').join('；')+'</p>'
 +'<small>来源：'+w.source+'；'+d.engine+'；'+d.irrigation.note+'</small>';
 renderHazards(d.hazards);loadHist();loadStats();
 }catch(e){out.textContent='失败：'+e.message}}
function renderHazards(hs){hazards.innerHTML=hs.map(h=>'<div class=hz><b>'+h.hazard+'</b> <span class="tag lv'+h.level+'">'+h.level+'风险 '+h.score+'</span>'
 +'<div class=bar><i style="width:'+h.score+'%"></i></div><small>证据：'+h.evidence.map(e=>e.指标+'='+e.数值+'（'+e.阈值+'）').join('；')+'</small><p>'+h.action+'</p></div>').join('')}
async function loadHist(){try{const d=await api('/api/records');
 hist.innerHTML=d.map(r=>'<p>'+r.created+' '+r.station+' '+r.crop+' <b>'+r.level+'</b></p>').join('')||'暂无记录'}catch(e){}}
const METRICS={risk:'综合风险',rain_7d_mm:'近7天降水',forecast_3d_rain_mm:'未来3天降水',soil_moisture_pct:'土壤湿度'};
metrics.innerHTML=Object.entries(METRICS).map(([k,v])=>'<span class="chip'+(k===metric?' on':'')+'" onclick="setMetric(\\''+k+'\\',this)">'+v+'</span>').join('');
function setMetric(k,el){metric=k;document.querySelectorAll('#metrics .chip').forEach(c=>c.classList.remove('on'));el.classList.add('on');drawMap()}
async function loadMap(){try{mapData=await api('/api/map');drawMap()}catch(e){map.textContent='地图加载失败：'+e.message}}
function mval(p){return metric==='risk'?p.risk:p[metric]}
function mcolor(p){const v=mval(p);if(v==null)return'#bdbdbd';
 if(metric==='risk')return v>=65?'#e53935':v>=45?'#fb8c00':v>=25?'#ffb300':'#2e7d32';
 if(metric==='forecast_3d_rain_mm')return v>=80?'#e53935':v>=50?'#fb8c00':v>=25?'#ffb300':'#2e7d32';
 return v>=40?'#2e7d32':v>=20?'#9ccc65':v>=10?'#ffb300':v>=5?'#fb8c00':'#e53935'}
function drawMap(){const W=640,H=460,lons=mapData.map(p=>p.lon),lats=mapData.map(p=>p.lat);
 const x0=Math.min(...lons)-.12,x1=Math.max(...lons)+.12,y0=Math.min(...lats)-.12,y1=Math.max(...lats)+.12;
 const X=v=>(v-x0)/(x1-x0)*W,Y=v=>H-(v-y0)/(y1-y0)*H;
 map.innerHTML='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;background:linear-gradient(#e3f2fd,#e8f5e9);border-radius:12px">'
 +mapData.map((p,i)=>{const v=mval(p);return '<g onclick="mapPick('+i+')" style="cursor:pointer"><circle cx="'+X(p.lon)+'" cy="'+Y(p.lat)+'" r="'+(15+Math.min(14,Math.abs(v||0)/6))+'" fill="'+mcolor(p)+'" fill-opacity=".88" stroke="#fff" stroke-width="2"/>'
 +'<text x="'+X(p.lon)+'" y="'+(Y(p.lat)+4)+'" text-anchor=middle font-size=11 fill=#fff font-weight=bold>'+(v==null?'—':v)+'</text>'
 +'<text x="'+X(p.lon)+'" y="'+(Y(p.lat)+36)+'" text-anchor=middle font-size=12>'+p.station+'</text></g>'}).join('')+'</svg>';
 const sorted=[...mapData].sort((a,b)=>(mval(b)??-1)-(mval(a)??-1));
 rank.innerHTML=sorted.map(p=>'<div class=rank onclick="mapPick('+mapData.indexOf(p)+')"><span>'+p.station+'</span><b>'+(mval(p)==null?'暂无数据':mval(p))+'</b></div>').join('')}
function mapPick(i){const p=mapData[i];
 mapDetail.innerHTML='<div class=hz><b>'+p.station+'</b> 综合风险 '+(p.risk??'暂无')+' · 近7天降水 '+(p.rain_7d_mm??'—')+'mm · 未来3天 '+(p.forecast_3d_rain_mm??'—')+'mm · 土壤湿度 '+(p.soil_moisture_pct??'—')+'%'
 +(p.error?'<br><small>'+p.error+'</small>':'')+'<br><button class=alt onclick="st.value=\\''+p.station+'\\';go(\\'home\\',document.querySelector(\\'nav button\\'));runPredict()">看该区县报告</button></div>'}
function playHls(u){curUrl=u;const p=$('player');
 if(p.canPlayType('application/vnd.apple.mpegurl')){p.src=u;p.play()}
 else{const sc=document.createElement('script');sc.src='https://cdn.jsdelivr.net/npm/hls.js@1';
  sc.onload=()=>{const h=new Hls();h.loadSource(u);h.attachMedia(p);
   h.on(Hls.Events.ERROR,(e,d)=>{if(d.fatal)setTimeout(()=>playHls(u),3000)})};document.head.appendChild(sc)}}
async function doseCalc(){try{const d=await api('/api/dosage?crop='+encodeURIComponent(cr.value)+'&level='+encodeURIComponent(lastLevel)+'&area='+area.value);
 dose.innerHTML='<p>'+d.level+'：'+d.recommend+'，每亩'+d.per_mu_ml+'ml，共<b>'+d.total_ml+'ml</b></p><small>'+d.note+'</small>';
 if(lastWeather){const r=await api('/api/irrigation?station='+encodeURIComponent(st.value)+'&crop='+encodeURIComponent(cr.value)+'&stage='+sg.value+'&area='+area.value);
  irr.innerHTML='<p>灌溉：建议补'+r.suggest_mm+'mm，'+area.value+'亩约需<b>'+r.total_m3+'m³</b>水。</p><small>'+r.note+'</small>'}
 }catch(e){dose.textContent=e.message}}
pchips.innerHTML=['补贴','甘蔗','水稻','柑橘','农机'].map(k=>'<span class=chip onclick="pq.value=\\''+k+'\\';policy()">'+k+'</span>').join('');
async function policy(){try{const d=await api('/api/policies?q='+encodeURIComponent(pq.value));
 pol.innerHTML=d.map(p=>'<p><b>'+p.title+'</b> '+(p.region||'')+' '+(p.deadline?'截止'+p.deadline:'')+'<br>'+p.content+'</p>').join('')||'暂无相关政策（管理员录入后可查）'}catch(e){pol.textContent=e.message}}
async function loadParcels(){if(!owner()){parcels.innerHTML='先保存农户名，再建地块。';return}
 try{const d=await api('/api/parcels?owner='+encodeURIComponent(owner()));
 parcels.innerHTML=d.map(p=>'<div class=hz><b>'+p.name+'</b> '+p.county+(p.village?'·'+p.village:'')+' '+p.area_mu+'亩 '+p.crop+'<br>'
 +'<button class=alt onclick="parcelReport('+p.id+')">一页报告</button>'
 +'<button class=alt onclick="delParcel('+p.id+')">删除</button></div>').join('')||'暂无地块，新建后报告/预警按地块出数。'}catch(e){parcels.textContent=e.message}}
async function addParcel(){if(!owner())return alert('先保存农户名');
 try{await api('/api/parcels',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(
 {owner:owner(),name:pname.value,county:pcounty.value,village:pvillage.value,area_mu:Number(parea.value),
 crop:pcrop.value,stage:Number(pstage.value),irrigation_type:pirr.value,low_lying:plow.checked?1:0})});
 loadParcels();loadStats()}catch(e){alert(e.message)}}
async function delParcel(id){await api('/api/parcels?id='+id+'&owner='+encodeURIComponent(owner()),{method:'DELETE'});loadParcels();loadStats()}
async function parcelReport(id){report.textContent='生成中…';
 try{const d=await api('/api/report?parcel_id='+id+'&owner='+encodeURIComponent(owner()));const p=d.parcel,w=d.weather;
 report.innerHTML='<h3>📋 '+p.name+' 今日报告</h3><p>'+p.county+' '+(p.village||'')+' · '+p.area_mu+'亩 · '+p.crop+' · '+d.stage_name+'</p>'
 +'<div class=big>'+d.level+'</div><p><b>证据：</b>近7天降水'+w.rain_7d_mm+'mm，近30天'+w.rain_30d_mm+'mm，土壤湿度'+w.soil_moisture_pct+'%，连续无雨'+w.dry_days+'天，未来3天预报'+w.forecast_3d_rain_mm+'mm。</p>'
 +'<p><b>今日行动：</b>'+d.advice+'</p><p><b>灌溉量：</b>建议补'+d.irrigation.suggest_mm+'mm，全地块约'+d.irrigation.total_m3+'m³。</p>'
 +d.hazards.filter(h=>h.score>=25).map(h=>'<p><span class="tag lv'+h.level+'">'+h.hazard+' '+h.score+'</span> '+h.action+'</p>').join('')
 +'<p><b>预警状态：</b>'+(d.open_alerts.length?d.open_alerts.map(a=>a.hazard+'('+a.status+')').join('、'):'无待处置预警')+'</p>'
 +'<small>来源：'+w.source+'；'+d.engine+'</small>';
 }catch(e){report.textContent='失败：'+e.message}}
async function scanAlerts(){if(!owner())return alert('先保存农户名');
 try{const d=await api('/api/alerts/scan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({owner:owner()})});
 alert('扫描完成：新生成'+d.created+'条，合并升级'+d.merged+'条');loadAlerts();loadStats()}catch(e){alert(e.message)}}
async function loadAlerts(){if(!owner()){alerts.innerHTML='保存农户名后查看预警。';return}
 try{const d=await api('/api/alerts?owner='+encodeURIComponent(owner()));
 alerts.innerHTML=d.map(a=>'<div class=alert><b>'+a.hazard+'</b> <span class="tag lv'+a.level+'">'+a.level+' '+a.score+'</span> '+a.county+' '+a.crop+'<br>'
 +'<small>'+a.created+' · 状态：'+a.status+'<br>证据：'+a.evidence+'</small><br>'
 +(a.status==='待确认'?'<button class=alt onclick="alertAct('+a.id+',\\'ack\\')">确认收到</button>':'')
 +(a.status!=='已关闭'?'<button class=alt onclick="alertAct('+a.id+',\\'resolve\\')">处置完成关闭</button>':'')
 +'</div>').join('')||'暂无预警。建地块后点「扫描生成预警」。'}catch(e){alerts.textContent=e.message}}
async function alertAct(id,act){const note=act==='resolve'?prompt('处置记录（做了什么）','已灌溉'):'';
 await api('/api/alerts/'+act,{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({id,owner:owner(),note:note||''})});loadAlerts();loadStats()}
fetch('/api/streams').then(r=>r.json()).then(ds=>{if(ds.length)live.innerHTML=ds.map(d=>'<button data-u="'+d.url.replace(/"/g,'&quot;')+'" onclick="playHls(this.dataset.u)">▶ '+d.name+'</button>').join('')}).catch(()=>{});
fetch('/api/stores').then(r=>r.json()).then(d=>stores.innerHTML=d.map(x=>'<p>'+x.name+' '+(x.address||'')+' '+(x.phone||'')+' '+(x.products||'')+'</p>').join('')||'暂无农资店数据（管理员录入后显示）').catch(()=>{});
fetch('/api/sensors').then(r=>r.json()).then(d=>sensors.innerHTML=d.slice(0,10).map(x=>'<p>'+x.ts+' 设备'+x.device_id+' 温度'+x.temperature+'℃ 湿度'+x.humidity+'% 土壤'+x.soil_moisture+'%</p>').join('')||'暂无传感器数据（管理员导入CSV后展示）').catch(()=>{});
loadStats();loadHist();loadParcels();loadAlerts();
</script></body></html>`;
const ADMIN_PAGE=`<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content='width=device-width,initial-scale=1'><title>农雨安管理员端</title>
<style>${CSS}
body{display:flex}aside{width:220px;min-height:100vh;background:#1b5e20;color:#fff;padding:20px 14px;position:sticky;top:0}
aside h2{margin:0 0 6px;font-size:20px}aside button{display:block;width:100%;text-align:left;background:none;color:#dcedc8}
aside button.on{background:#2e7d32;color:#fff}main{flex:1;max-width:1100px;padding:20px 24px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:900px){.grid{grid-template-columns:1fr}aside{width:64px}aside span{display:none}}
pre{white-space:pre-wrap;word-break:break-all}</style></head><body>
<aside><h2>🌾<span> 农雨安</span></h2><p><span>管理员工作台</span></p>
<button class=on onclick="av('dash',this)">📊<span> VIP看板</span></button>
<button onclick="av('iot',this)">📡<span> 传感器接入</span></button>
<button onclick="av('video',this)">📹<span> HLS直播流</span></button>
<button onclick="av('data',this)">🧺<span> 农资/政策录入</span></button>
<button onclick="av('alerts',this)">⚠️<span> 预警监管</span></button></aside>
<main><div class=card><label>管理员令牌</label><div class=row>
<input id=tk type=password placeholder='输入ADMIN_TOKEN'><button onclick=vip()>连接并刷新</button></div>
<span id=msg></span></div>
<section class="view on" id=a-dash><div class=card><h3>VIP看板（G/B端）</h3><div id=vipout>输入令牌后查看。</div></div>
<div class=card><h3>最近预测</h3><div id=hist></div></div></section>
<section class=view id=a-iot><div class=card><h3>IoT传感器CSV导入</h3>
<p>兼容中英文列名（设备/时间/温度/湿度/土壤湿度/降雨量），导入扩充数据库与训练数据。Excel请另存为CSV。</p>
<input type=file id=sf accept='.csv'><button onclick=imp()>导入</button>
<button class=alt onclick=exp()>导出训练数据CSV</button><pre id=impout></pre></div></section>
<section class=view id=a-video><div class=card><h3>自定义HLS直播流</h3>
<label>名称</label><input id=sname><label>HLS地址(.m3u8)</label><input id=surl>
<button onclick=addStream()>添加直播流</button><div id=streams></div>
<p><small>萤石/乐橙：先在云平台开通直播并取得HLS地址，再在此添加；密钥不填前端。</small></p></div></section>
<section class=view id=a-data><div class=grid>
<div class=card><h3>录入农资店</h3><label>名称</label><input id=stname><label>地址</label><input id=staddr>
<label>电话</label><input id=stphone><label>经营产品</label><input id=stprod>
<button onclick=addStore()>录入农资店</button><div id=stores></div></div>
<div class=card><h3>录入政策</h3><label>标题</label><input id=potitle><label>内容</label><textarea id=pocontent rows=4></textarea>
<label>地区</label><input id=poregion><label>截止日期</label><input id=podeadline placeholder='2026-12-31'>
<button onclick=addPolicy()>录入政策</button><div id=policies></div></div></div></section>
<section class=view id=a-alerts><div class=card><h3>全部预警（监管）</h3>
<button onclick=loadAdminAlerts()>刷新</button><div id=aalerts></div></div></section>
</main><script>
const $=id=>document.getElementById(id);
function av(v,b){document.querySelectorAll('.view').forEach(x=>x.classList.remove('on'));$('a-'+v).classList.add('on');
 document.querySelectorAll('aside button').forEach(x=>x.classList.remove('on'));b.classList.add('on')}
const H=()=>({'X-Admin-Token':tk.value,'Content-Type':'application/json'});
async function vip(){const r=await fetch('/api/admin/vip',{headers:H()});const d=await r.json();
 if(d.error){vipout.textContent=d.error;return}msg.textContent='已连接';
 vipout.innerHTML='<div class=grid>'
 +[['预测次数',d.predictions],['地块数',d.parcels],['待处置预警',d.open_alerts],['预警总数',d.alerts],
 ['传感器读数',d.sensor_readings],['设备数',d.devices],['直播流',d.streams],['农资店',d.stores],['政策',d.policies]]
 .map(x=>'<div class=stat><b>'+x[1]+'</b>'+x[0]+'</div>').join('')+'</div>'
 +'<p>按旱情等级：'+d.by_level.map(x=>x.level+' '+x.n).join(' / ')+'</p>'
 +'<p>按区县：'+d.by_station.map(x=>x.station+' '+x.n).join(' / ')+'</p>'
 +'<p>预警状态：'+d.by_alert_status.map(x=>x.status+' '+x.n).join(' / ')+'</p>';loadAdminAlerts()}
async function imp(){const f=sf.files[0];if(!f)return alert('先选CSV');
 const r=await fetch('/api/admin/import-sensors',{method:'POST',headers:{'X-Admin-Token':tk.value},body:await f.text()});
 impout.textContent=JSON.stringify(await r.json())}
async function exp(){const r=await fetch('/api/admin/export-training',{headers:{'X-Admin-Token':tk.value}});
 if(!r.ok)return alert(JSON.stringify(await r.json()));
 const b=await r.blob(),a=document.createElement('a');a.href=URL.createObjectURL(b);a.download='sensor_training.csv';a.click()}
async function addStream(){const r=await fetch('/api/admin/streams',{method:'POST',headers:H(),body:JSON.stringify({name:sname.value,url:surl.value})});
 alert(JSON.stringify(await r.json()));loadStreams()}
async function delStream(id){await fetch('/api/admin/streams?id='+id,{method:'DELETE',headers:H()});loadStreams()}
async function loadStreams(){const d=await(await fetch('/api/streams')).json();
 streams.innerHTML=d.map(s=>'<p>'+s.name+'<br><small>'+s.url+'</small> <button class=alt onclick="delStream('+s.id+')">删除</button></p>').join('')||'暂无直播流'}
async function addStore(){const r=await fetch('/api/admin/stores',{method:'POST',headers:H(),body:JSON.stringify({name:stname.value,address:staddr.value,phone:stphone.value,products:stprod.value})});
 alert(JSON.stringify(await r.json()));loadStores()}
async function addPolicy(){const r=await fetch('/api/admin/policies',{method:'POST',headers:H(),body:JSON.stringify({title:potitle.value,content:pocontent.value,region:poregion.value,deadline:podeadline.value})});
 alert(JSON.stringify(await r.json()));loadPolicies()}
async function loadStores(){const d=await(await fetch('/api/stores')).json();stores.innerHTML=d.map(s=>'<p>'+s.name+' '+(s.address||'')+'</p>').join('')}
async function loadPolicies(){const d=await(await fetch('/api/policies?q=')).json();policies.innerHTML=d.map(p=>'<p>'+p.title+'</p>').join('')}
async function loadAdminAlerts(){const r=await fetch('/api/admin/alerts',{headers:H()});const d=await r.json();
 aalerts.innerHTML=d.error?d.error:(d.map(a=>'<div class=alert><b>'+a.hazard+'</b> '+a.owner+' '+a.county+' '+a.crop+' 状态:'+a.status+'<br><small>'+a.created+' '+a.evidence+'</small></div>').join('')||'暂无预警')}
fetch('/api/records').then(r=>r.json()).then(d=>hist.innerHTML='<table><tr><th>时间</th><th>区县</th><th>作物</th><th>等级</th></tr>'
 +d.map(r=>'<tr><td>'+r.created+'</td><td>'+r.station+'</td><td>'+r.crop+'</td><td>'+r.level+'</td></tr>').join('')+'</table>');
loadStreams();loadStores();loadPolicies();
</script></body></html>`;

export default{async fetch(req,env){
 const u=new URL(req.url),q=Object.fromEntries(u.searchParams);
 try{
  if(u.pathname==="/")return html(USER_PAGE);
  if(u.pathname==="/admin")return html(ADMIN_PAGE);
  if(u.pathname==="/api/health")return json({ok:true,service:"nongyuan-worker",version:"2.1",d1:!!env.DB,admin_configured:!!env.ADMIN_TOKEN});
  if(u.pathname==="/api/weather")return json(await fetchWeather(q.station));
  if(u.pathname==="/api/overview"){
   const one=async(sql,...a)=>(await all(env,sql,...a))[0]?.n??0;
   return json({parcels:q.owner?await one("SELECT COUNT(*) n FROM parcels WHERE owner=?",q.owner):0,
    open_alerts:q.owner?await one("SELECT COUNT(*) n FROM alerts WHERE owner=? AND status!='已关闭'",q.owner):0,
    streams:await one("SELECT COUNT(*) n FROM streams"),
    sensors:await one("SELECT COUNT(*) n FROM sensor_readings")});}
  if(u.pathname==="/api/map"){
   const names=Object.keys(STATIONS).filter(s=>s!=="桂林市区");
   const out=await Promise.all(names.map(async s=>{
    try{const w=await fetchWeather(s);const hz=hazards(w,"水稻",1,false);
     return{station:s,lat:w.lat,lon:w.lon,rain_7d_mm:w.rain_7d_mm,forecast_3d_rain_mm:w.forecast_3d_rain_mm,
      soil_moisture_pct:w.soil_moisture_pct,risk:Math.max(...hz.map(h=>h.score))};}
    catch(e){return{station:s,lat:STATIONS[s][0],lon:STATIONS[s][1],rain_7d_mm:null,forecast_3d_rain_mm:null,soil_moisture_pct:null,risk:null,error:String(e.message||e)};}}));
   return json(out);}
  if(u.pathname==="/api/predict"||u.pathname==="/api/risk"){
   const crop=q.crop||"水稻",stage=Number(q.stage??1);
   if(!(crop in CROPS))return json({error:"未知作物:"+crop},400);
   if(![0,1,2,3].includes(stage))return json({error:"生长阶段应为0-3"},400);
   const w=await fetchWeather(q.station),r=infer(w,crop,stage);
   if(u.pathname==="/api/predict"&&env.DB)await run(env,
    "INSERT INTO predictions(station,crop,stage,level,score,features) VALUES(?,?,?,?,?,?)",
    q.station,crop,stage,r.level,r.score,JSON.stringify({rain_7d_mm:w.rain_7d_mm,rain_30d_mm:w.rain_30d_mm,soil:w.soil_moisture_pct}));
   return json({weather:w,crop,stage,...r,advice:ADVICE[r.level],
    hazards:hazards(w,crop,stage,q.low_lying==="1"),irrigation:irrigation(w,crop,stage,Number(q.area)||null)});}
  if(u.pathname==="/api/irrigation"){const w=await fetchWeather(q.station);
   return json(irrigation(w,q.crop||"水稻",Number(q.stage??1),Number(q.area)||null));}
  if(u.pathname==="/api/dosage")return json(dosage(q.crop||"水稻",q.level||"无旱",Number(q.area||1)));
  if(u.pathname==="/api/records")return json(await all(env,"SELECT id,station,crop,stage,level,score,created FROM predictions ORDER BY id DESC LIMIT 50"));
  if(u.pathname==="/api/streams")return json(await all(env,"SELECT * FROM streams ORDER BY id DESC"));
  if(u.pathname==="/api/stores")return json(await all(env,"SELECT * FROM stores ORDER BY id DESC"));
  if(u.pathname==="/api/sensors")return json(await all(env,"SELECT id,device_id,ts,temperature,humidity,soil_moisture,rainfall FROM sensor_readings ORDER BY id DESC LIMIT 50"));
  if(u.pathname==="/api/policies"){const kw="%"+(q.q||"")+"%";
   return json(await all(env,"SELECT * FROM policies WHERE title LIKE ? OR content LIKE ? ORDER BY id DESC LIMIT 50",kw,kw));}
  // 地块
  if(u.pathname==="/api/parcels"&&req.method==="GET"){
   if(!q.owner)return json({error:"需要农户名"},400);
   return json(await all(env,"SELECT * FROM parcels WHERE owner=? ORDER BY id DESC",q.owner));}
  if(u.pathname==="/api/parcels"&&req.method==="POST"){const b=await req.json();
   if(!b.owner||!b.name||!(b.county in STATIONS))return json({error:"农户名、地块名、有效区县必填"},400);
   if(!(b.area_mu>0))return json({error:"面积需为正数"},400);
   const r=await run(env,"INSERT INTO parcels(owner,name,county,village,area_mu,crop,stage,irrigation_type,low_lying) VALUES(?,?,?,?,?,?,?,?,?)",
    b.owner,b.name,b.county,b.village||"",b.area_mu,b.crop||"水稻",b.stage??1,b.irrigation_type||"",b.low_lying?1:0);
   return json({ok:true,id:r.meta?.last_row_id});}
  if(u.pathname==="/api/parcels"&&req.method==="DELETE"){
   await run(env,"DELETE FROM parcels WHERE id=? AND owner=?",Number(q.id),q.owner||"");return json({ok:true});}
  if(u.pathname==="/api/report"){
   const p=(await all(env,"SELECT * FROM parcels WHERE id=? AND owner=?",Number(q.parcel_id),q.owner||""))[0];
   if(!p)return json({error:"地块不存在或不属于该农户"},404);
   const w=await fetchWeather(p.county),r=infer(w,p.crop,p.stage);
   return json({parcel:p,stage_name:STAGES[p.stage],weather:w,...r,advice:ADVICE[r.level],
    hazards:hazards(w,p.crop,p.stage,!!p.low_lying),irrigation:irrigation(w,p.crop,p.stage,p.area_mu),
    open_alerts:await all(env,"SELECT hazard,level,status FROM alerts WHERE parcel_id=? AND status!='已关闭'",p.id)});}
  // 预警闭环
  if(u.pathname==="/api/alerts"&&req.method==="GET"){
   if(!q.owner)return json({error:"需要农户名"},400);
   return json(await all(env,"SELECT * FROM alerts WHERE owner=? ORDER BY id DESC LIMIT 100",q.owner));}
  if(u.pathname==="/api/alerts/scan"&&req.method==="POST"){const b=await req.json();
   if(!b.owner)return json({error:"需要农户名"},400);
   const parcels=await all(env,"SELECT * FROM parcels WHERE owner=?",b.owner);
   let created=0,merged=0;
   for(const p of parcels){const w=await fetchWeather(p.county);
    for(const h of hazards(w,p.crop,p.stage,!!p.low_lying)){
     if(h.score<45)continue;
     const exist=(await all(env,"SELECT id FROM alerts WHERE parcel_id=? AND hazard=? AND status!='已关闭' AND created>=datetime('now','+8 hours','-1 day')",p.id,h.hazard))[0];
     const ev=h.evidence.map(e=>e.指标+"="+e.数值).join("；");
     if(exist){await run(env,"UPDATE alerts SET score=?,level=?,evidence=? WHERE id=?",h.score,h.level,ev,exist.id);merged++;}
     else{await run(env,"INSERT INTO alerts(owner,parcel_id,county,crop,hazard,level,score,evidence) VALUES(?,?,?,?,?,?,?,?)",
      b.owner,p.id,p.county,p.crop,h.hazard,h.level,h.score,ev);created++;}}}
   return json({ok:true,parcels:parcels.length,created,merged});}
  if((u.pathname==="/api/alerts/ack"||u.pathname==="/api/alerts/resolve")&&req.method==="POST"){
   const b=await req.json(),ack=u.pathname.endsWith("ack");
   const r=await run(env,ack
    ?"UPDATE alerts SET status='已确认',ack_at=datetime('now','+8 hours') WHERE id=? AND owner=? AND status='待确认'"
    :"UPDATE alerts SET status='已关闭',closed_at=datetime('now','+8 hours') WHERE id=? AND owner=? AND status!='已关闭'",
    b.id,b.owner||"");
   await run(env,"INSERT INTO alert_actions(alert_id,action,note) VALUES(?,?,?)",b.id,ack?"确认":"处置关闭",b.note||"");
   return json({ok:true,changed:r.meta?.changes??0});}
  // 管理员
  if(u.pathname.startsWith("/api/admin/")){
   const denied=checkAdmin(req,env);if(denied)return denied;
   if(u.pathname==="/api/admin/alerts")return json(await all(env,"SELECT * FROM alerts ORDER BY id DESC LIMIT 100"));
   if(u.pathname==="/api/admin/vip"){
    const one=async sql=>(await all(env,sql))[0]?.n??0;
    return json({predictions:await one("SELECT COUNT(*) n FROM predictions"),
     parcels:await one("SELECT COUNT(*) n FROM parcels"),
     alerts:await one("SELECT COUNT(*) n FROM alerts"),
     open_alerts:await one("SELECT COUNT(*) n FROM alerts WHERE status!='已关闭'"),
     sensor_readings:await one("SELECT COUNT(*) n FROM sensor_readings"),
     devices:await one("SELECT COUNT(DISTINCT device_id) n FROM sensor_readings"),
     streams:await one("SELECT COUNT(*) n FROM streams"),
     stores:await one("SELECT COUNT(*) n FROM stores"),
     policies:await one("SELECT COUNT(*) n FROM policies"),
     by_level:await all(env,"SELECT level,COUNT(*) n FROM predictions GROUP BY level"),
     by_station:await all(env,"SELECT station,COUNT(*) n FROM predictions GROUP BY station ORDER BY n DESC"),
     by_alert_status:await all(env,"SELECT status,COUNT(*) n FROM alerts GROUP BY status")});}
   if(u.pathname==="/api/admin/streams"&&req.method==="POST"){const b=await req.json();
    if(!b.name||!/^https?:\/\/.+\.m3u8/.test(b.url||""))return json({error:"需要名称和以.m3u8结尾的HLS地址"},400);
    await run(env,"INSERT INTO streams(name,url) VALUES(?,?)",b.name,b.url);return json({ok:true});}
   if(u.pathname==="/api/admin/streams"&&req.method==="DELETE"){
    await run(env,"DELETE FROM streams WHERE id=?",Number(q.id));return json({ok:true});}
   if(u.pathname==="/api/admin/stores"&&req.method==="POST"){const b=await req.json();
    if(!b.name)return json({error:"农资店名称必填"},400);
    await run(env,"INSERT INTO stores(name,address,phone,products) VALUES(?,?,?,?)",b.name,b.address||"",b.phone||"",b.products||"");
    return json({ok:true});}
   if(u.pathname==="/api/admin/policies"&&req.method==="POST"){const b=await req.json();
    if(!b.title)return json({error:"政策标题必填"},400);
    await run(env,"INSERT INTO policies(title,content,region,deadline) VALUES(?,?,?,?)",b.title,b.content||"",b.region||"",b.deadline||"");
    return json({ok:true});}
   if(u.pathname==="/api/admin/import-sensors"&&req.method==="POST"){
    const text=await req.text(),lines=text.replace(/^\uFEFF/,"").trim().split(/\r?\n/);
    if(lines.length<2)return json({error:"CSV为空或只有表头"},400);
    const head=lines[0].split(",").map(h=>h.trim());
    const pick=(row,keys)=>{for(const k of keys){const i=head.findIndex(h=>h.toLowerCase().includes(k));if(i>=0)return row[i];}return null;};
    const num=v=>{const n=parseFloat(v);return isNaN(n)?null:n;};
    if(!env.DB)return json({error:"D1未绑定"},503);await ensureSchema(env);
    let imported=0,skipped=0;const stmts=[];
    for(const line of lines.slice(1)){if(!line.trim())continue;
     const row=line.split(",").map(c=>c.trim());
     const soil=pick(row,["soil","土壤","墒情"]),hum=pick(row,["humidity","湿度"]);
     stmts.push(env.DB.prepare("INSERT INTO sensor_readings(device_id,ts,temperature,humidity,soil_moisture,rainfall) VALUES(?,?,?,?,?,?)")
      .bind(String(pick(row,["device","设备"])||""),String(pick(row,["time","时间","date","日期"])||""),
       num(pick(row,["temperature","温度"])),num(hum),num(soil),num(pick(row,["rain","降雨","降水"]))));imported++;}
    for(let i=0;i<stmts.length;i+=50)await env.DB.batch(stmts.slice(i,i+50));
    const total=(await all(env,"SELECT COUNT(*) n FROM sensor_readings"))[0].n;
    return json({imported,skipped,total_sensor_readings:total});}
   if(u.pathname==="/api/admin/export-training"){
    const rows=await all(env,"SELECT device_id,ts,temperature,humidity,soil_moisture,rainfall FROM sensor_readings ORDER BY ts");
    const csv="device_id,timestamp,temperature_c,humidity_pct,soil_moisture_pct,rainfall_mm\n"
     +rows.map(r=>[r.device_id,r.ts,r.temperature,r.humidity,r.soil_moisture,r.rainfall].join(",")).join("\n");
    return new Response(csv,{headers:{"Content-Type":"text/csv;charset=utf-8","Content-Disposition":"attachment;filename=sensor_training.csv"}});}
  }
  return json({error:"not found"},404);
 }catch(e){return json({error:String(e.message||e)},/未知|面积|等级|阶段|需要|必填/.test(String(e.message))?400:502);}
}};
