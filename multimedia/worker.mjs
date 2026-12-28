import { page } from './page.mjs';
const LIMIT=20*1024*1024, CHUNK=512*1024;
const IDENT=/^[A-Za-z0-9_-]{1,120}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const enc=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const hash=async b=>hex(await crypto.subtle.digest('SHA-256',typeof b==='string'?enc.encode(b):b));
const b64url=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const baseHeaders={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'};
function json(body,status=200){return Response.json(body,{status,headers:baseHeaders});}
class HttpError extends Error{constructor(status,msg){super(msg);this.status=status;}}
function requireThat(ok,status,msg){if(!ok)throw new HttpError(status,msg);}
async function authorize(req,env){
 const secret=req.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
 requireThat(secret,401,'Acceso multimedia requerido.');
 let entries;try{entries=JSON.parse(env.MEDIA_KEYS_JSON||'{}');}catch{throw new HttpError(503,'Configuración multimedia incompleta.');}
 const digest=await hash(secret),entry=Object.hasOwn(entries,digest)?entries[digest]:null;
 requireThat(entry&&['central','terminal'].includes(entry.role)&&typeof entry.actor==='string'&&entry.actor.length>0&&entry.actor.length<=100,401,'Clave multimedia no válida.');
 if(entry.role==='terminal')requireThat(IDENT.test(entry.sector||''),401,'Sector no autorizado.');
 return entry;
}
let oauthCache=null;
async function googleToken(env){
 const cfg=JSON.parse(env.FIRESTORE_SERVICE_ACCOUNT_JSON||'null');
 requireThat(cfg?.client_email&&cfg?.private_key&&env.FIRESTORE_PROJECT,503,'Falta configurar la verificación de pedidos.');
 if(oauthCache?.email===cfg.client_email&&oauthCache.until>Date.now())return oauthCache.token;
 const now=Math.floor(Date.now()/1000), header=b64url(enc.encode(JSON.stringify({alg:'RS256',typ:'JWT'}))), payload=b64url(enc.encode(JSON.stringify({iss:cfg.client_email,scope:'https://www.googleapis.com/auth/datastore',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600})));
 const pk=Uint8Array.from(atob(cfg.private_key.replace(/-----[^-]+-----|\s/g,'')),c=>c.charCodeAt(0));
 const key=await crypto.subtle.importKey('pkcs8',pk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
 const assertion=header+'.'+payload+'.'+b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,enc.encode(header+'.'+payload)));
 const res=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
 requireThat(res.ok,503,'No se pudo verificar el pedido.');
 const token=await res.json();requireThat(token.access_token,503,'No se pudo verificar el pedido.');
 oauthCache={email:cfg.client_email,token:token.access_token,until:Date.now()+Math.max(0,Number(token.expires_in||0)-60)*1000};
 return oauthCache.token;
}
async function verifyOrder(env,sector,id){
 const token=await googleToken(env);
 const res=await fetch('https://firestore.googleapis.com/v1/projects/'+encodeURIComponent(env.FIRESTORE_PROJECT)+'/databases/(default)/documents/pedidos/'+encodeURIComponent(id),{headers:{Authorization:'Bearer '+token}});
 if(res.status===404)throw new HttpError(404,'Pedido no encontrado. Espera a que se sincronice y reintenta.');
 requireThat(res.ok,503,'No se pudo verificar el pedido.');
 const order=await res.json();
 requireThat(order.fields?.sector?.stringValue===sector,403,'El pedido no pertenece a ese sector.');
 return {state:order.fields?.estado?.stringValue||'pendiente',decision:order.fields?.mediaArchiveDecision?.stringValue||'',operation:order.fields?.mediaArchiveOperation?.stringValue||''};
}
function checkMime(m,b){
 const s=(a,n)=>String.fromCharCode(...b.slice(a,a+n)),eq=(...a)=>a.every((x,i)=>b[i]===x);
 return m==='image/jpeg'?eq(255,216,255):m==='image/png'?eq(137,80,78,71,13,10,26,10):m==='image/webp'?s(0,4)==='RIFF'&&s(8,4)==='WEBP':m==='video/mp4'||m==='video/quicktime'?s(4,4)==='ftyp':m==='video/webm'?eq(26,69,223,163):false;
}
async function readBounded(req,max){
 const len=Number(req.headers.get('Content-Length'));
 requireThat(!len||len<=max,413,'Archivo demasiado grande.');
 requireThat(req.body,400,'Archivo vacío.');
 const reader=req.body.getReader(),parts=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>max){await reader.cancel();throw new HttpError(413,'Archivo demasiado grande.');}parts.push(value);}}finally{reader.releaseLock();}
 requireThat(total>0,400,'Archivo vacío.');
 const out=new Uint8Array(total);let off=0;for(const p of parts){out.set(p,off);off+=p.length;}return out;
}
const publicFields='id,sector,order_id,name,mime,bytes,actor,role,created_at,deleted_at,deleted_by';
export function makeHandler({verify=verifyOrder}={}){
 return async function handle(req,env){
  try{
   const url=new URL(req.url);
   if(req.method==='GET'&&url.pathname==='/'){
    const nonce=crypto.randomUUID().replaceAll('-','');
    return new Response(page(nonce,env.CENTRAL_ORIGIN||''),{headers:{...baseHeaders,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; img-src blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
   }
   if(!url.pathname.startsWith('/api/'))return json({error:'No encontrado.'},404);
   requireThat(!req.headers.get('Origin')||req.headers.get('Origin')===url.origin,403,'Origen no autorizado.');
   const user=await authorize(req,env);
   if(url.pathname==='/api/session'&&req.method==='GET')return json({role:user.role,sector:user.sector||null,actor:user.actor});
   const [,api,resource,sector,order,id,part,extra]=url.pathname.split('/');
   requireThat(api==='api'&&resource==='orders'&&!extra&&IDENT.test(sector||'')&&IDENT.test(order||''),404,'Ruta no válida.');
   if(user.role==='terminal'){
    requireThat(user.sector===sector,403,'Sector no autorizado.');
    requireThat(['POST','PUT','PATCH'].includes(req.method)&&id,403,'Las terminales solo pueden adjuntar archivos.');
   }
   if(id)requireThat(UUID.test(id),400,'Identificador incorrecto.');
   const db=env.MEDIA;
   const lookup=()=>db.prepare('SELECT * FROM media WHERE id=? AND sector=? AND order_id=?').bind(id,sector,order).first();
   const owner=item=>item&&item.actor===user.actor&&item.role===user.role;
   const now=new Date().toISOString();
   if(req.method==='POST'&&id&&part===undefined){
    const verified=await verify(env,sector,order);
    requireThat(verified?.state!=='entregado',409,'El pedido ya está entregado. No admite nuevos archivos.');
    const raw=await readBounded(req,2048);
    let meta;try{meta=JSON.parse(new TextDecoder().decode(raw));}catch{throw new HttpError(400,'Metadatos no válidos.');}
    const mime=meta.mime;
    requireThat(['image/jpeg','image/png','image/webp','video/mp4','video/quicktime','video/webm'].includes(mime),415,'Formato no admitido.');
    const size=meta.bytes;requireThat(Number.isSafeInteger(size)&&size>0&&size<=(mime.startsWith('image/')?5*1024*1024:LIMIT),413,'Archivo demasiado grande o vacío.');
    const name=String(meta.name||'archivo').replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,180)||'archivo';
    // Elimina fragmentos de reservas abandonadas, manteniendo su rastro.
    await db.batch([db.prepare('DELETE FROM media_chunks WHERE media_id IN (SELECT id FROM media WHERE ready=0 AND deleted_at IS NULL AND expires_at<?)').bind(now),db.prepare("UPDATE media SET deleted_at=?,deleted_by='Sistema: carga caducada' WHERE ready=0 AND deleted_at IS NULL AND expires_at<?").bind(now,now)]);
    const old=await lookup();
    const same=x=>owner(x)&&!x.deleted_at&&x.name===name&&x.mime===mime&&x.bytes===size;
    if(old){requireThat(same(old),409,'Identificador ya utilizado.');return json({ok:true,id});}
    try{await db.batch([db.prepare('INSERT INTO media(id,sector,order_id,name,mime,bytes,actor,role,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,sector,order,name,mime,size,user.actor,user.role,now,new Date(Date.now()+3600000).toISOString())]);}
    catch(e){if(/quota_total|quota_order/.test(String(e)))throw new HttpError(409,'Límite multimedia alcanzado. Central debe liberar espacio.');if(same(await lookup()))return json({ok:true,id});throw e;}
    return json({ok:true,id},201);
   }
   if(req.method==='PUT'&&id&&part!==undefined){
    const item=await lookup();requireThat(owner(item)&&!item.deleted_at,404,'Carga no disponible.');
    requireThat(item.ready||item.expires_at>now,409,'La carga ha caducado. Selecciona de nuevo el archivo.');
    const seq=Number(part);requireThat(/^\d{1,2}$/.test(part)&&Number.isSafeInteger(seq)&&seq>=0&&seq<Math.ceil(item.bytes/CHUNK),400,'Fragmento incorrecto.');
    const bytes=await readBounded(req,CHUNK);
    requireThat(bytes.length===Math.min(CHUNK,item.bytes-seq*CHUNK),400,'Tamaño de fragmento incorrecto.');
    if(seq===0)requireThat(checkMime(item.mime,bytes),415,'El contenido no coincide con el tipo de archivo.');
    const digest=await hash(bytes);
    const existing=await db.prepare('SELECT sha256 FROM media_chunks WHERE media_id=? AND seq=?').bind(id,seq).first();
    if(existing){requireThat(existing.sha256===digest,409,'Fragmento diferente al anterior.');return json({ok:true});}
    requireThat(!item.ready,409,'Archivo cerrado.');
    // Inserción condicionada en SQL: no se recrean fragmentos tras una eliminación concurrente.
    await db.batch([db.prepare('INSERT OR IGNORE INTO media_chunks(media_id,seq,data,sha256) SELECT id,?,?,? FROM media WHERE id=? AND ready=0 AND deleted_at IS NULL AND expires_at>?').bind(seq,bytes.buffer,digest,id,now)]);
    const inserted=await db.prepare('SELECT sha256 FROM media_chunks WHERE media_id=? AND seq=?').bind(id,seq).first();
    requireThat(inserted?.sha256===digest,409,'La carga ya no está disponible.');
    return json({ok:true});
   }
   if(req.method==='PATCH'&&id&&part===undefined){
    const item=await lookup();requireThat(owner(item)&&!item.deleted_at,404,'Carga no disponible.');
    if(item.ready)return json({ok:true,id});
    requireThat(item.expires_at>now,409,'La carga ha caducado.');
    await db.batch([db.prepare('UPDATE media SET ready=1 WHERE id=? AND ready=0 AND deleted_at IS NULL AND expires_at>? AND (SELECT count(*) FROM media_chunks WHERE media_id=?)=? AND (SELECT sum(length(data)) FROM media_chunks WHERE media_id=?)=bytes').bind(id,now,id,Math.ceil(item.bytes/CHUNK),id)]);
    const saved=await lookup();requireThat(saved?.ready&&!saved.deleted_at,409,'Faltan fragmentos. Reintenta el envío.');
    return json({ok:true,id});
   }
   requireThat(user.role==='central',403,'Solo Central puede consultar los archivos.');
   if(!id&&part===undefined&&url.searchParams.get('action')==='archive'){
    if(req.method==='GET'){
     const verified=await verify(env,sector,order);
     const summary=await db.prepare('SELECT count(*) AS count,coalesce(sum(bytes),0) AS bytes FROM media WHERE sector=? AND order_id=? AND deleted_at IS NULL').bind(sector,order).first();
     return json({count:summary.count,bytes:summary.bytes,state:verified?.state||'pendiente'});
    }
    if(req.method==='POST'){
     let data;try{data=JSON.parse(new TextDecoder().decode(await readBounded(req,2048)));}catch(e){if(e instanceof HttpError)throw e;throw new HttpError(400,'Decisión incorrecta.');}
     requireThat(['keep','delete','none'].includes(data?.decision)&&UUID.test(data?.operation||''),400,'Decisión incorrecta.');
     const verified=await verify(env,sector,order);
     requireThat(verified?.state==='entregado'&&verified?.decision===data.decision&&verified?.operation===data.operation,409,'Primero debe confirmarse la entrega del pedido desde Central.');
     if(data.decision==='delete'){
      await db.batch([db.prepare('DELETE FROM media_chunks WHERE media_id IN (SELECT id FROM media WHERE sector=? AND order_id=? AND deleted_at IS NULL)').bind(sector,order),db.prepare('UPDATE media SET deleted_at=?,deleted_by=? WHERE sector=? AND order_id=? AND deleted_at IS NULL').bind(now,'Entrega: '+user.actor,sector,order)]);
     }
     const remaining=await db.prepare('SELECT count(*) AS count FROM media WHERE sector=? AND order_id=? AND deleted_at IS NULL').bind(sector,order).first();
     return json({ok:true,decision:data.decision,remaining:remaining.count});
    }
    return json({error:'Operación no admitida.'},405);
   }
   if(req.method==='GET'&&!id&&part===undefined){
    const offset=Number(url.searchParams.get('offset')||0);requireThat(Number.isSafeInteger(offset)&&offset>=0&&offset<=1000000,400,'Página incorrecta.');
    const rows=await db.prepare('SELECT '+publicFields+' FROM media WHERE sector=? AND order_id=? AND (ready=1 OR deleted_at IS NOT NULL) ORDER BY created_at DESC,id DESC LIMIT 101 OFFSET ?').bind(sector,order,offset).all();
    const files=rows.results||[];return json({files:files.slice(0,100),more:files.length>100});
   }
   if(id&&req.method==='GET'&&part!==undefined){
    const item=await lookup();requireThat(item&&item.ready&&!item.deleted_at,404,'Archivo no disponible.');
    const seq=Number(part);requireThat(/^\d{1,2}$/.test(part)&&Number.isSafeInteger(seq)&&seq>=0&&seq<Math.ceil(item.bytes/CHUNK),400,'Fragmento incorrecto.');
    const row=await db.prepare('SELECT data FROM media_chunks WHERE media_id=? AND seq=?').bind(id,seq).first();
    requireThat(row,404,'Fragmento no disponible.');
    return new Response(new Uint8Array(row.data),{headers:{...baseHeaders,'Content-Type':'application/octet-stream'}});
   }
   if(id&&req.method==='DELETE'&&part===undefined){
    const item=await lookup();requireThat(item,404,'Archivo no encontrado.');
    if(!item.deleted_at)await db.batch([db.prepare('UPDATE media SET deleted_at=?,deleted_by=? WHERE id=? AND deleted_at IS NULL').bind(new Date().toISOString(),user.actor,id),db.prepare('DELETE FROM media_chunks WHERE media_id=?').bind(id)]);
    return json({ok:true});
   }
   return json({error:'Operación no admitida.'},405);
  }catch(e){return e instanceof HttpError?json({error:e.message},e.status):json({error:'Servicio multimedia no disponible. Reintenta más tarde.'},503);}
 };
}
export default {fetch:makeHandler()};
