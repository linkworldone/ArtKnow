const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.ARTKNOW_DATA_FILE || path.join(__dirname, 'data', 'store.json');
const statuses = new Set(['UNVERIFIED','UNDER_REVIEW','COMMUNITY_SUPPORTED','SOURCE_VERIFIED','EXPERT_REVIEWED','DISPUTED','REJECTED','SUPERSEDED']);
const seed = [
 {id:'AK-000001',title:'星夜',artist:'文森特·梵高',year:'1889',type:'绘画',movement:'后印象派',medium:'布面油画',image:'https://images.unsplash.com/photo-1579783902614-a3fb3927b6a5?auto=format&fit=crop&w=900&q=85',source:'MoMA',claims:[]},
 {id:'AK-000002',title:'睡莲池',artist:'克劳德·莫奈',year:'约 1899',type:'绘画',movement:'印象派',medium:'油彩',image:'https://images.unsplash.com/photo-1577083552431-6e5fd01aa342?auto=format&fit=crop&w=900&q=85',source:'开放馆藏资料示例',claims:[]},
 {id:'AK-000003',title:'古典雕像',artist:'古希腊雕塑家（佚名）',year:'公元前 1 世纪',type:'雕塑',movement:'希腊化时期',medium:'大理石',image:'https://images.unsplash.com/photo-1577720643272-265f09367456?auto=format&fit=crop&w=900&q=85',source:'待社区核实',claims:[]}
];
function load(){try{const d=JSON.parse(fs.readFileSync(DATA_FILE,'utf8'));return {artworks:Array.isArray(d.artworks)?d.artworks:seed,contributions:Array.isArray(d.contributions)?d.contributions:[],votes:Array.isArray(d.votes)?d.votes:[]}}catch{return {artworks:seed,contributions:[],votes:[]}}}
let db=load();
function save(){fs.mkdirSync(path.dirname(DATA_FILE),{recursive:true});const tmp=DATA_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(db,null,2));fs.renameSync(tmp,DATA_FILE)}
function send(res,status,data,type='application/json; charset=utf-8'){res.writeHead(status,{'Content-Type':type,'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'});res.end(type.startsWith('application/json')?JSON.stringify(data):data)}
function body(req){return new Promise((resolve,reject)=>{let s='';req.on('data',x=>{s+=x;if(s.length>1e6)reject(Error('Request too large'))});req.on('end',()=>{try{resolve(JSON.parse(s||'{}'))}catch{reject(Error('Invalid JSON'))}});req.on('error',reject)})}
function clean(s,max=500){return typeof s==='string'?s.trim().slice(0,max):''}
const server=http.createServer(async(req,res)=>{if(req.method==='OPTIONS'){send(res,204,{});return}const url=new URL(req.url,'http://localhost');
 try{
  if(req.method==='GET'&&url.pathname==='/api/health')return send(res,200,{status:'ok',service:'ArtKnow API'});
  if(req.method==='GET'&&url.pathname==='/api/docs')return send(res,200,{title:'ArtKnow Public API',version:'1.0.0',baseUrl:'https://YOUR_DOMAIN',authentication:'No API key required for current public read endpoints',endpoints:[{method:'GET',path:'/api/health',description:'Service status'},{method:'GET',path:'/api/artworks',query:{q:'Search title, artist, or movement',type:'Optional artwork category'},response:{items:'Artwork[]',total:'number'}},{method:'GET',path:'/api/artworks/{id}',description:'Artwork details and related contributions'},{method:'GET',path:'/api/contributions?status=UNDER_REVIEW',description:'Review queue'},{method:'POST',path:'/api/contributions',body:{artworkId:'AK-000001',field:'Creation date',value:'1889',source:'https://museum.example/object/1',contributor:'Your name'},response:'201 { item: Contribution }'},{method:'POST',path:'/api/contributions/{id}/votes',body:{choice:'support | oppose | insufficient_evidence',voter:'Your name'}},{method:'POST',path:'/api/recognize',description:'Returns 503 RECOGNITION_NOT_CONFIGURED until a visual search provider is configured'}],notes:['Community votes do not certify facts.','Use JSON request bodies for POST endpoints.','Production deployments should enable authentication, abuse controls, and durable database storage.']});
  if(req.method==='GET'&&url.pathname==='/api/artworks'){const q=clean(url.searchParams.get('q'),100).toLowerCase(),type=clean(url.searchParams.get('type'),40);let list=db.artworks.filter(a=>(!type||a.type===type)&&(!q||[a.title,a.artist,a.movement].join(' ').toLowerCase().includes(q)));return send(res,200,{items:list.map(publicArtwork),total:list.length})}
  const match=url.pathname.match(/^\/api\/artworks\/([^/]+)$/);if(req.method==='GET'&&match){const a=db.artworks.find(x=>x.id===decodeURIComponent(match[1]));return a?send(res,200,publicArtwork(a)):send(res,404,{error:'Artwork not found'})}
  if(req.method==='GET'&&url.pathname==='/api/contributions'){const status=clean(url.searchParams.get('status'),30);return send(res,200,{items:db.contributions.filter(c=>!status||c.status===status)})}
  if(req.method==='POST'&&url.pathname==='/api/contributions'){const b=await body(req),art=db.artworks.find(x=>x.id===clean(b.artworkId,40));const field=clean(b.field,80),value=clean(b.value,500),source=clean(b.source,1000),contributor=clean(b.contributor,80)||'Guest';if(!art||!field||!value||!source)return send(res,400,{error:'artworkId, field, value, and source are required'});if(!/^https?:\/\//i.test(source)&&source.length<12)return send(res,400,{error:'Provide a source URL or a meaningful bibliographic reference'});const c={id:crypto.randomUUID(),artworkId:art.id,field,value,source,contributor,status:'UNDER_REVIEW',createdAt:new Date().toISOString(),history:[{status:'UNDER_REVIEW',at:new Date().toISOString(),by:contributor}]};db.contributions.unshift(c);save();return send(res,201,{item:c})}
  const voteMatch=url.pathname.match(/^\/api\/contributions\/([^/]+)\/votes$/);if(req.method==='POST'&&voteMatch){const c=db.contributions.find(x=>x.id===decodeURIComponent(voteMatch[1]));if(!c)return send(res,404,{error:'Contribution not found'});const b=await body(req),choice=clean(b.choice,30),voter=clean(b.voter,80)||'Guest';if(!['support','oppose','insufficient_evidence'].includes(choice))return send(res,400,{error:'Invalid vote'});db.votes.push({id:crypto.randomUUID(),contributionId:c.id,choice,voter,createdAt:new Date().toISOString()});c.history.push({event:'vote',choice,at:new Date().toISOString(),by:voter});save();return send(res,201,{contributionId:c.id,votes:db.votes.filter(v=>v.contributionId===c.id)})}
  if(req.method==='POST'&&url.pathname==='/api/recognize')return send(res,503,{error:'Visual similarity search is not configured',code:'RECOGNITION_NOT_CONFIGURED'});
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/index.html')){const html=fs.readFileSync(path.join(__dirname,'index.html'));return send(res,200,html.toString(),'text/html; charset=utf-8')}
  if(req.method==='GET'&&url.pathname==='/favicon.ico')return send(res,204,'','text/plain');
  send(res,404,{error:'Not found'});
 }catch(e){send(res,e.message==='Invalid JSON'?400:500,{error:e.message||'Internal server error'})}
});
function publicArtwork(a){return {...a,claims:a.claims||[],contributions:db.contributions.filter(c=>c.artworkId===a.id)}}
server.listen(PORT,()=>console.log(`ArtKnow running at http://localhost:${PORT}`));

