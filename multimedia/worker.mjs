import { page } from './page.mjs';
import { PinError,stagePins,loginPin,pinIdentity,changePin,legacyBlocked,verifyMarker,recoverPins } from './pin-auth.mjs';
const LIMIT=20*1024*1024, CHUNK=512*1024;
const IDENT=/^[A-Za-z0-9_-]{1,120}$/;
const SECTOR=/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/;
const validSector=s=>typeof s==="string"&&s.length<=120&&SECTOR.test(s);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const enc=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const hash=async b=>hex(await crypto.subtle.digest('SHA-256',typeof b==='string'?enc.encode(b):b));
const baseHeaders={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'};
function json(body,status=200){return Response.json(body,{status,headers:baseHeaders});}
class HttpError extends Error{constructor(status,msg){super(msg);this.status=status;}}
function requireThat(ok,status,msg){if(!ok)throw new HttpError(status,msg);}
const randomToken=prefix=>prefix+hex(crypto.getRandomValues(new Uint8Array(32)));
async function identity(digest,env){
 let entries;try{entries=JSON.parse(env.MEDIA_KEYS_JSON||'{}');}catch{throw new HttpError(503,'Configuración multimedia incompleta.');}
 let entry=Object.hasOwn(entries,digest)?entries[digest]:null;
 if(!entry)entry=await env.MEDIA.prepare('SELECT role,sector,actor FROM media_devices WHERE token_hash=? AND revoked_at IS NULL').bind(digest).first();
 requireThat(entry&&['central','terminal'].includes(entry.role)&&typeof entry.actor==='string'&&entry.actor.length>0&&entry.actor.length<=100,401,'Clave multimedia no válida.');
 if(entry.role==='terminal')requireThat(validSector(entry.sector),401,'Sector no autorizado.');
 return {...entry,digest};
}
async function authorize(req,env){
 const secret=req.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
 requireThat(secret,401,'Acceso multimedia requerido.');
 if(secret.startsWith('rk-pin-'))return pinIdentity(env,await hash(secret));
 const user=await identity(await hash(secret),env);
 if(user.role==='terminal')requireThat(!await legacyBlocked(env,user.sector),401,'El código del sector se gestiona ahora desde REKIRA.');
 return user;
}
async function bodyJSON(req,max=2048){
 try{return JSON.parse(new TextDecoder().decode(await readBounded(req,max)));}
 catch(e){if(e instanceof HttpError)throw e;throw new HttpError(400,'Datos no válidos.');}
}
async function enroll(req,env){
 const data=await bodyJSON(req);
 requireThat(/^rk-enroll-[a-f0-9]{64}$/.test(data?.code||'')&&['central','terminal'].includes(data?.mode),401,'Código de alta no válido o caducado.');
 const sector=data.mode==='terminal'?data.sector:null;
 requireThat(data.mode==='central'||validSector(sector),400,'Sector no válido.');
 if(data.mode==='terminal')requireThat(!await legacyBlocked(env,sector),403,'El sector utiliza su código habitual de REKIRA.');
 const digest=await hash(data.code),token=randomToken('rk-device-'),tokenHash=await hash(token),id=crypto.randomUUID(),now=new Date().toISOString();
 const db=env.MEDIA;
 await db.batch([
  db.prepare("UPDATE media_enrollments SET consumed_at=?,device_id=? WHERE code_hash=? AND role=? AND (role='central' OR sector=?) AND consumed_at IS NULL AND expires_at>?").bind(now,id,digest,data.mode,sector,now),
  db.prepare('INSERT INTO media_devices(id,token_hash,role,sector,actor,created_at) SELECT ?,?,role,sector,actor,? FROM media_enrollments WHERE code_hash=? AND device_id=? AND consumed_at=?').bind(id,tokenHash,now,digest,id,now)
 ]);
 const created=await db.prepare('SELECT id FROM media_devices WHERE id=? AND token_hash=?').bind(id,tokenHash).first();
 requireThat(created,401,'Código de alta no válido para este dispositivo, ya utilizado o caducado.');
 return json({token});
}
async function manageCentralDevices(req,env,user,url){
 requireThat(user.role==='central',403,'Solo Central puede gestionar ordenadores.');
 const db=env.MEDIA,now=new Date().toISOString();
 if(req.method==='GET'&&url.pathname==='/api/central-devices'){
  const rows=await db.prepare("SELECT id,actor,created_at,CASE WHEN token_hash=? THEN 1 ELSE 0 END AS current FROM media_devices WHERE role='central' AND revoked_at IS NULL ORDER BY created_at DESC").bind(user.digest).all();
  return json({devices:rows.results||[]});
 }
 requireThat(req.headers.get('Origin')===url.origin,403,'Origen no autorizado.');
 if(req.method==='POST'&&url.pathname==='/api/central-devices'){
  const data=await bodyJSON(req),name=typeof data?.name==='string'?data.name.trim():'';
  requireThat(name.length>=1&&name.length<=65,400,'Indica un nombre de ordenador de hasta 65 caracteres.');
  const code=randomToken('rk-enroll-'),expiresAt=new Date(Date.now()+10*60000).toISOString();
  await db.batch([
   db.prepare("DELETE FROM media_enrollments WHERE role='central' AND (expires_at<=? OR consumed_at IS NOT NULL)").bind(now),
   db.prepare("INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,'central',NULL,?,?)").bind(await hash(code),name,expiresAt)
  ]);
  return json({code,expiresAt});
 }
 const id=url.pathname.split('/')[3];
 if(req.method==='DELETE'&&UUID.test(id||'')){
  const device=await db.prepare("SELECT token_hash FROM media_devices WHERE role='central' AND id=? AND revoked_at IS NULL").bind(id).first();
  requireThat(device,404,'Ordenador no encontrado.');
  requireThat(device.token_hash!==user.digest,409,'No puedes eliminar el acceso de este ordenador.');
  await db.batch([
   db.prepare('DELETE FROM media_metadata_sessions WHERE owner_hash=?').bind(device.token_hash),
   db.prepare("DELETE FROM media_enrollments WHERE role='central' AND device_id=?").bind(id),
   db.prepare("DELETE FROM media_devices WHERE role='central' AND id=? AND token_hash=?").bind(id,device.token_hash)
  ]);
  return json({ok:true});
 }
 return json({error:'Operación no admitida.'},405);
}
async function issueMetadata(user,env){
 requireThat(user.role==='central',403,'Solo Central puede consultar los recuentos.');
 const token=randomToken('rk-count-'),digest=await hash(token),expiresAt=new Date(Date.now()+8*3600000).toISOString();
 const db=env.MEDIA;
 await db.batch([
  db.prepare('DELETE FROM media_metadata_sessions WHERE expires_at<=?').bind(new Date().toISOString()),
  db.prepare('INSERT INTO media_metadata_sessions(token_hash,owner_hash,expires_at) VALUES(?,?,?)').bind(digest,user.digest,expiresAt)
 ]);
 return json({token,expiresAt});
}
function corsHeaders(origin){return {'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Max-Age':'600','Vary':'Origin'};}
async function terminalAuth(req,env,markerCheck){
 const origin=req.headers.get('Origin');
 if(!origin||origin!==env.CENTRAL_ORIGIN)return json({error:'Origen no autorizado.'},403);
 const cors=corsHeaders(origin);
 if(req.method==='OPTIONS')return new Response(null,{status:204,headers:{...baseHeaders,...cors}});
 const result=(body,status=200)=>Response.json(body,{status,headers:{...baseHeaders,...cors}});
 try{requireThat(req.method==='POST',405,'Operación no admitida.');return result(await loginPin(env,await bodyJSON(req),req.headers.get('CF-Connecting-IP')||'',markerCheck));}
 catch(e){return e instanceof PinError||e instanceof HttpError?result({error:e.message},e.status):result({error:'Autenticación no disponible.'},503);}
}
async function metadata(req,env){
 const origin=req.headers.get('Origin');
 if(!origin||origin!==env.CENTRAL_ORIGIN)return json({error:'Origen no autorizado.'},403);
 const cors=corsHeaders(origin);
 if(req.method==='OPTIONS')return new Response(null,{status:204,headers:{...baseHeaders,...cors}});
 const result=(body,status=200)=>Response.json(body,{status,headers:{...baseHeaders,...cors}});
 try{
  requireThat(req.method==='POST',405,'Operación no admitida.');
  const token=req.headers.get('Authorization')?.match(/^Bearer (rk-count-[a-f0-9]{64})$/)?.[1];
  requireThat(token,401,'Conecta multimedia desde Central.');
  const session=await env.MEDIA.prepare('SELECT owner_hash FROM media_metadata_sessions WHERE token_hash=? AND expires_at>?').bind(await hash(token),new Date().toISOString()).first();
  requireThat(session,401,'Sesión multimedia caducada.');
  const owner=await identity(session.owner_hash,env);
  requireThat(owner.role==='central',403,'Solo Central puede consultar los recuentos.');
  const data=await bodyJSON(req,60000);
  requireThat(Array.isArray(data?.orders)&&data.orders.length<=200&&data.orders.every(x=>typeof x.sector==='string'&&typeof x.id==='string'&&validSector(x.sector)&&IDENT.test(x.id)),400,'Pedidos no válidos.');
  const orders=[...new Map(data.orders.map(x=>[x.sector+'/'+x.id,x])).values()],out=[];
  for(let i=0;i<orders.length;i+=40){
   const part=orders.slice(i,i+40),where=part.map(()=>'(sector=? AND order_id=?)').join(' OR ');
   const rows=await env.MEDIA.prepare("SELECT sector,order_id AS id,SUM(CASE WHEN ready=1 AND deleted_at IS NULL THEN 1 ELSE 0 END) AS count,SUM(CASE WHEN ready=0 AND deleted_at IS NULL AND expires_at>? THEN 1 ELSE 0 END) AS reserved,SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS history FROM media WHERE "+where+" GROUP BY sector,order_id").bind(new Date().toISOString(),...part.flatMap(x=>[x.sector,x.id])).all();
   out.push(...(rows.results||[]));
  }
  return result({orders:out});
 }catch(e){return e instanceof HttpError?result({error:e.message},e.status):result({error:'Recuento multimedia no disponible.'},503);}
}
// R03: only the normal Firestore client dataplane; existing Security Rules apply.
export function makeOrderVerifier(fetcher=fetch){
 return async function verifyOrder(env,sector,id){
  requireThat(env.FIRESTORE_READ_MODE==='existing-client-rules',503,'Verificación de pedidos no habilitada.');
  requireThat(validSector(sector)&&IDENT.test(id),400,'Pedido no válido.');
  const project='compras-mantenimiento-app';
  const name='projects/'+project+'/databases/(default)/documents/pedidos/'+id;
  const url=new URL('https://firestore.googleapis.com/v1/'+name);
  for(const field of ['sector','estado','mediaArchiveDecision','mediaArchiveOperation'])url.searchParams.append('mask.fieldPaths',field);
  const res=await fetcher(url.toString(),{method:'GET',redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)});
  if(res.status===404)throw new HttpError(404,'Pedido no encontrado. Espera a que se sincronice y reintenta.');
  // Never retry with another identity, impersonate a browser, or change rules.
  requireThat(res.ok,503,'La política actual de Firebase no permite verificar el pedido.');
  const order=await res.json();
  requireThat(order.name===name&&order.fields?.sector?.stringValue===sector,403,'El pedido no pertenece a ese sector.');
  const state=order.fields?.estado?.stringValue;
  requireThat(['pendiente','pedido','recibido','entregado'].includes(state),409,'Estado del pedido no verificable.');
  return {state,decision:order.fields?.mediaArchiveDecision?.stringValue||'',operation:order.fields?.mediaArchiveOperation?.stringValue||''};
 };
}
const verifyOrder=makeOrderVerifier();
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
export function makeHandler({verify=verifyOrder,markerCheck=verifyMarker}={}){
 return async function handle(req,env){
  try{
   const url=new URL(req.url);
   if(req.method==='GET'&&url.pathname==='/'){
    const nonce=crypto.randomUUID().replaceAll('-','');
    return new Response(page(nonce,env.CENTRAL_ORIGIN||''),{headers:{...baseHeaders,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; img-src blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
   }
   if(!url.pathname.startsWith('/api/'))return json({error:'No encontrado.'},404);
   if(url.pathname==='/api/metadata')return metadata(req,env);
   if(url.pathname==='/api/terminal-auth')return terminalAuth(req,env,markerCheck);
   requireThat(!req.headers.get('Origin')||req.headers.get('Origin')===url.origin,403,'Origen no autorizado.');
   if(url.pathname==='/api/enroll'&&req.method==='POST')return await enroll(req,env);
   const user=await authorize(req,env);
   if(url.pathname==='/api/central-devices'||url.pathname.startsWith('/api/central-devices/'))return await manageCentralDevices(req,env,user,url);
   if(url.pathname==='/api/pin-admin/stage'&&req.method==='POST')return json(await stagePins(env,user,(await bodyJSON(req,20000)).sectors));
   if(url.pathname==='/api/pin-admin/recover'&&req.method==='POST')return json(await recoverPins(env,user,(await bodyJSON(req,20000)).sectors));
   if(url.pathname==='/api/pin-admin/change'&&req.method==='POST')return json(await changePin(env,user,await bodyJSON(req),markerCheck));
   if(url.pathname==='/api/session'&&req.method==='GET')return json({role:user.role,sector:user.sector||null,actor:user.actor});
   if(url.pathname==='/api/metadata-session'&&req.method==='POST')return await issueMetadata(user,env);
   const [,api,resource,rawSector,order,id,part,extra]=url.pathname.split('/');
   let sector;try{sector=decodeURIComponent(rawSector||'')}catch{throw new HttpError(400,'Sector no válido.');}
   requireThat(api==='api'&&resource==='orders'&&!extra&&validSector(sector)&&IDENT.test(order||''),404,'Ruta no válida.');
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
    catch(e){if(/order_sector_mismatch/.test(String(e)))throw new HttpError(409,'Pedido ya vinculado a otro sector. Central debe revisar la vinculación.');if(/quota_total|quota_order/.test(String(e)))throw new HttpError(409,'Límite multimedia alcanzado. Central debe liberar espacio.');if(same(await lookup()))return json({ok:true,id});throw e;}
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
    const verified=await verify(env,sector,order);
    requireThat(verified?.state!=='entregado',409,'El pedido ya está entregado. No admite nuevos archivos.');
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
  }catch(e){return e instanceof HttpError||e instanceof PinError?json({error:e.message},e.status):json({error:'Servicio multimedia no disponible. Reintenta más tarde.'},503);}
 };
}
export default {fetch:makeHandler()};
