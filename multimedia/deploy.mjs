// Initial backend provisioning only. No writes to Firebase, GitHub Pages or other Workers.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {makeOrderVerifier} from './worker.mjs';
import assert from 'node:assert/strict';
const NAME='rekira-multimedia-r03', D1_NAME='rekira-multimedia-r02', ORIGIN='https://tallermantenimiento.github.io';
const required=['CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','REKIRA_VERIFICATION_ORDER_JSON','REKIRA_MEDIA_CREDENTIALS_JSON'];
class SafeError extends Error {}
function valid(ok,why){if(!ok)throw new SafeError(why)}
function settings(env){
 for(const key of required)valid(typeof env[key]==='string'&&env[key].trim().length>0,'Falta configurar el secreto '+key);
 valid(/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID),'Identificador de cuenta Cloudflare inválido');
 let sample,users;try{sample=JSON.parse(env.REKIRA_VERIFICATION_ORDER_JSON);users=JSON.parse(env.REKIRA_MEDIA_CREDENTIALS_JSON)}catch{throw Error('Los secretos JSON no tienen formato válido')}
 valid(sample&&/^[A-Za-z0-9_-]{1,120}$/.test(sample.sector||'')&&/^[A-Za-z0-9_-]{1,120}$/.test(sample.order||''),'Pedido de verificación explícito inválido');
 valid(Array.isArray(users)&&users.length>=2,'Se requieren credenciales de Central y terminal');
 const records={},tokens=new Set(),roles=new Set(),actors=new Set();
 for(const user of users){
  valid(user&&['central','terminal'].includes(user.role)&&typeof user.actor==='string'&&user.actor.length>0&&user.actor.length<=100,'Identidad multimedia incorrecta');
  valid(typeof user.token==='string'&&/^[A-Za-z0-9_-]{43,128}$/.test(user.token)&&!tokens.has(user.token),'Token multimedia repetido o inválido (mínimo 43 caracteres aleatorios)');
  if(user.role==='terminal')valid(typeof user.sector==='string'&&/^[A-Za-z0-9_-]{1,120}$/.test(user.sector),'Sector multimedia incorrecto');
  valid(!actors.has(user.actor),'Identidades multimedia deben ser únicas');actors.add(user.actor);tokens.add(user.token);roles.add(user.role);
  records[createHash('sha256').update(user.token).digest('hex')]={role:user.role,actor:user.actor,...(user.role==='terminal'?{sector:user.sector}:{})};
 }
 valid(roles.has('central')&&roles.has('terminal'),'Se requieren ambos roles');
 return {account:env.CLOUDFLARE_ACCOUNT_ID,token:env.CLOUDFLARE_API_TOKEN,sample,users,records};
}
async function run(){
 valid(process.env.GITHUB_ACTIONS==='true','Ejecutar solo en GitHub Actions');
 valid(readFileSync(new URL('./deploy-request.txt',import.meta.url),'utf8').trim()==='REKIRA_R03_FREE_AND_CLIENT_READ_AUTHORIZED','Falta confirmación de capacidad gratuita');
 const cfg=settings(process.env);
 // No Cloudflare writes before credential verification.
 const sample=cfg.sample;
 // A single explicitly authorized read, through existing rules. No other access path.
 try{await makeOrderVerifier()({FIRESTORE_READ_MODE:'existing-client-rules'},sample.sector,sample.order)}catch{throw new SafeError('Firebase: las reglas actuales no permiten verificar el pedido indicado. Detenido antes de tocar Cloudflare.');}
 const root='https://api.cloudflare.com/client/v4/accounts/'+cfg.account;
 async function cf(path,{method='GET',body}={}){
  const multipart=body instanceof FormData;
  const r=await fetch(root+path,{method,headers:{Authorization:'Bearer '+cfg.token,...(body&&!multipart?{'Content-Type':'application/json'}:{})},...(body?{body:multipart?body:JSON.stringify(body)}:{})});
  let result;try{result=await r.json()}catch{throw Error('Cloudflare: respuesta no válida ('+r.status+')')}
  if(!r.ok||!result.success)throw new SafeError('Cloudflare: operación no autorizada o fallida ('+r.status+'). Códigos: '+(result.errors||[]).map(x=>Number(x.code)||0).join(','));
  return result.result;
 }
 const sub=(await cf('/workers/subdomain')).subdomain;
 valid(/^[a-z0-9-]+$/.test(sub||''),'Cloudflare: cuenta sin subdominio workers.dev');
 const scripts=await cf('/workers/scripts');
 valid(Array.isArray(scripts),'Cloudflare: no se pudo comprobar inventario de Workers');
 valid(!scripts.some(x=>[NAME,D1_NAME].includes(x.id)||[NAME,D1_NAME].includes(x.name)),'Ya existe el Worker con el nombre previsto. No se sobrescribe automáticamente; revisar el despliegue anterior.');
 let matches=(await cf('/d1/database?name='+D1_NAME+'&per_page=100')).filter(x=>x.name===D1_NAME);
 valid(matches.length<=1,'Cloudflare: nombre de D1 ambiguo');
 const db=matches[0];
 valid(db?.uuid==='bf2c631d-8037-4ad5-a101-5de010206708','No se encuentra la D1 de REKIRA creada y verificada en el panel. No se crea otra.');
 valid(db.name===D1_NAME&&/^[0-9a-f-]{36}$/i.test(db.uuid||''),'Cloudflare: D1 no identificada');
 const query=async sql=>{
  const r=await cf('/d1/database/'+db.uuid+'/query',{method:'POST',body:{sql}});
  valid(Array.isArray(r)&&r.every(x=>x.success),'Cloudflare: consulta D1 fallida');
  return r.flatMap(x=>x.results||[]);
 };
 const tables=await query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
 valid(tables.every(x=>['media','media_chunks'].includes(x.name)),'La D1 contiene tablas ajenas. Se detiene sin modificarlas.');
 if(tables.some(x=>x.name==='media')){const count=await query('SELECT count(*) AS n FROM media');valid(count[0]?.n===0,'La D1 ya contiene registros. Se detiene sin modificarlos.')}
 const schema=readFileSync(new URL('./schema.sql',import.meta.url),'utf8').replace(/^PRAGMA[^;]*;\s*/,'').trim();
 for(const statement of schema.split(/\n(?=CREATE )/))await query(statement);
 console.log('D1 exclusiva de REKIRA preparada, sin datos reales modificados.');
 const form=new FormData();
 form.append('metadata',new Blob([JSON.stringify({main_module:'worker.mjs',compatibility_date:'2026-12-01',bindings:[
  {type:'d1',name:'MEDIA',id:db.uuid},
  {type:'plain_text',name:'CENTRAL_ORIGIN',text:ORIGIN},
  {type:'plain_text',name:'FIRESTORE_READ_MODE',text:'existing-client-rules'},
  {type:'secret_text',name:'MEDIA_KEYS_JSON',text:JSON.stringify(cfg.records)}
 ]})],{type:'application/json'}));
 for(const name of ['worker.mjs','page.mjs'])form.append(name,new Blob([readFileSync(new URL('./'+name,import.meta.url))],{type:'application/javascript+module'}),name);
 await cf('/workers/scripts/'+NAME,{method:'PUT',body:form});
 await cf('/workers/scripts/'+NAME+'/subdomain',{method:'POST',body:{enabled:true,previews_enabled:false}});
 const base='https://'+NAME+'.'+sub+'.workers.dev';
 const api=base+'/api/orders/'+sample.sector+'/'+sample.order+'?action=archive';
 const central=cfg.users.find(x=>x.role==='central'),terminal=cfg.users.find(x=>x.role==='terminal');
 const req=(url,u)=>fetch(url,{headers:u?{Authorization:'Bearer '+u.token}:{}});
 // Retry only propagation; never modify a real order or upload to it.
 let ok=false;
 for(let i=0;i<8;i++){const res=await req(base+'/api/session',central);if(res.ok){const session=await res.json();ok=session.role==='central';if(ok)break}await new Promise(r=>setTimeout(r,3000))}
 valid(ok,'Worker desplegado, pero no se pudo verificar el acceso Central. No activar producción.');
 valid((await req(base+'/api/session')).status===401,'Fallo de seguridad: acceso sin clave');
 valid((await req(api,terminal)).status===403,'Fallo de seguridad: acceso de terminal a archivos');
 valid((await req(api,central)).ok,'Fallo de integración: lectura comprobada de pedido existente');
 console.log('Backend validado (solo lectura Firebase y control de roles). URL exacta: '+base);
 console.log('La URL de REKIRA productivo permanece desactivada. Requiere revisión y activación posterior.');
}
if(process.argv.includes('--self-test')){
 assert.throws(()=>settings({}),/Falta configurar/);console.log('PASS: no se inicia sin secretos');
}else run().catch(e=>{console.error(e instanceof SafeError?e.message:'Fallo de configuración o red. No activar producción.');process.exitCode=1});
