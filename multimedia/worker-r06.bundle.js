const {PinError,stagePins,loginPin,pinIdentity,changePin,legacyBlocked,verifyMarker,recoverPins}=(()=>{
// R05: credentials are never read from a public Firestore document to authorize media.
// This feature is deliberately disabled until a private credential migration is verified.
const enc=new TextEncoder(),hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,'0')).join('');
const random=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const decodeHex=s=>Uint8Array.from(s.match(/../g)||[],x=>parseInt(x,16));
const sectorOK=s=>typeof s==='string'&&s.length>0&&s.length<=120&&/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/.test(s);
const pinOK=s=>typeof s==='string'&&s.length>0&&s.length<=128&&s===s.trim();
class PinError extends Error{constructor(status,message){super(message);this.status=status;}}
const requireThat=(ok,status,msg)=>{if(!ok)throw new PinError(status,msg)};
function keyConfigured(env){return typeof env.REKIRA_PIN_SECRET==='string'&&/^[a-f0-9]{64}$/i.test(env.REKIRA_PIN_SECRET)}
function ready(env){requireThat(env.REKIRA_PIN_AUTH_ENABLED==='true'&&keyConfigured(env),503,'Alta automática aún no habilitada.')}
async function mac(env,payload){requireThat(keyConfigured(env),503,'Claves privadas no configuradas.');const k=await crypto.subtle.importKey('raw',decodeHex(env.REKIRA_PIN_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);return hex(await crypto.subtle.sign('HMAC',k,enc.encode(JSON.stringify(payload))))}
const digest=(env,sector,salt,pin)=>mac(env,['pin-v1',sector,salt,pin]);
async function hash(value){return hex(await crypto.subtle.digest('SHA-256',enc.encode(value)))}
function same(a,b){if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0}
async function encryptBackup(env,sector,pin){
 const material=await mac(env,['rollback-aes-v1']),key=await crypto.subtle.importKey('raw',decodeHex(material),'AES-GCM',false,['encrypt']);
 const iv=crypto.getRandomValues(new Uint8Array(12));const bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(sector)},key,enc.encode(pin));
 return hex(iv)+'.'+hex(bytes);
}
// Marker required in Firestore; public old PIN must already have been replaced.
// Only the documented client data plane is used, no administrative credentials or fallback.
function makeMarkerVerifier(fetcher=fetch){
 return async function verifyMarker(env,sector,marker){
  if(env.FIRESTORE_READ_MODE!=='existing-client-rules'||!sectorOK(sector)||!/^rk-migrated-[a-f0-9]{64}$/.test(marker))return false;
  const name='projects/compras-mantenimiento-app/databases/(default)/documents/sectores/'+sector;
  const url=new URL('https://firestore.googleapis.com/v1/projects/compras-mantenimiento-app/databases/(default)/documents/sectores/'+encodeURIComponent(sector));
  url.searchParams.append('mask.fieldPaths','password');url.searchParams.append('mask.fieldPaths','rekiraPinMarker');
  try{const response=await fetcher(url.toString(),{method:'GET',redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)});
   if(!response.ok)return false;const doc=await response.json();return doc.name===name&&doc.fields?.password?.stringValue===marker&&doc.fields?.rekiraPinMarker?.stringValue===marker;
  }catch{return false}
 }
}
const verifyMarker=makeMarkerVerifier();
async function stagePins(env,user,sectors){
 ready(env);requireThat(user?.role==='central',403,'Solo Central puede migrar códigos.');
 requireThat(Array.isArray(sectors)&&sectors.length>0&&sectors.length<=50&&sectors.every(x=>sectorOK(x?.sector)&&pinOK(x?.pin)),400,'Todos los sectores necesitan un código actual no vacío.');
 requireThat(new Set(sectors.map(x=>x.sector)).size===sectors.length,400,'Sectores duplicados.');
 const db=env.MEDIA,rows=[],stmts=[];
 for(const item of sectors){
  const old=await db.prepare('SELECT marker,salt,digest FROM media_sector_pins WHERE sector=?').bind(item.sector).first();
  if(old){requireThat(same(old.digest,await digest(env,item.sector,old.salt,item.pin)),409,'El sector ya tiene otra configuración privada.');rows.push({sector:item.sector,marker:old.marker});continue;}
  const salt=random(),marker='rk-migrated-'+random(),d=await digest(env,item.sector,salt,item.pin),backup=await encryptBackup(env,item.sector,item.pin);
  stmts.push(db.prepare('INSERT INTO media_sector_pins(sector,salt,digest,marker,rollback_cipher,updated_at) VALUES(?,?,?,?,?,?)').bind(item.sector,salt,d,marker,backup,new Date().toISOString()));
  rows.push({sector:item.sector,marker});
 }
 if(stmts.length)await db.batch(stmts);return {sectors:rows};
}
async function reserve(env,scope,bucket,max){
 const db=env.MEDIA,rs=await db.prepare('INSERT INTO media_pin_attempts(scope,bucket,attempts) VALUES(?,?,1) ON CONFLICT(scope,bucket) DO UPDATE SET attempts=attempts+1 RETURNING attempts').bind(scope,bucket).first();
 requireThat(rs&&rs.attempts<=max,429,'Demasiados intentos. Espera diez minutos.');
}
async function release(env,scope,bucket){await env.MEDIA.batch([env.MEDIA.prepare('UPDATE media_pin_attempts SET attempts=MAX(0,attempts-1) WHERE scope=? AND bucket=?').bind(scope,bucket)])}
async function loginPin(env,input,ip,markerCheck=verifyMarker){
 ready(env);requireThat(sectorOK(input?.sector)&&pinOK(input?.pin),400,'Código o sector no válido.');
 const {sector,pin}=input,db=env.MEDIA,bucket=Math.floor(Date.now()/600000);
 const global='sector:'+sector,local='ip:'+await mac(env,['rate',sector,ip||'unknown']);
 await reserve(env,global,bucket,24);await reserve(env,local,bucket,8);
 const row=await db.prepare('SELECT * FROM media_sector_pins WHERE sector=?').bind(sector).first();
 requireThat(row&&row.enabled===1&&same(row.digest,await digest(env,sector,row.salt,pin)),401,'Código o sector no válido.');
 requireThat(await markerCheck(env,sector,row.marker),409,'Migración privada no verificada. No se ha habilitado el acceso.');
 const token='rk-pin-'+random(),tokenHash=await hash(token),expiresAt=new Date(Date.now()+3600000).toISOString();
 await db.batch([db.prepare('DELETE FROM media_pin_sessions WHERE expires_at<=?').bind(new Date().toISOString()),db.prepare('UPDATE media_sector_pins SET migrated=1 WHERE sector=? AND revision=? AND enabled=1').bind(sector,row.revision),db.prepare('INSERT INTO media_pin_sessions(token_hash,sector,revision,expires_at) VALUES(?,?,?,?)').bind(tokenHash,sector,row.revision,expiresAt)]);
 await release(env,global,bucket);await release(env,local,bucket);
 return {token,expiresAt,role:'terminal',sector};
}
async function pinIdentity(env,tokenHash){
 ready(env);
 const r=await env.MEDIA.prepare('SELECT s.sector FROM media_pin_sessions s JOIN media_sector_pins p ON p.sector=s.sector AND p.revision=s.revision AND p.enabled=1 WHERE s.token_hash=? AND s.expires_at>?').bind(tokenHash,new Date().toISOString()).first();
 requireThat(r,401,'Acceso del sector caducado o desactivado.');
 return {role:'terminal',sector:r.sector,actor:'Terminal '+r.sector,digest:tokenHash};
}
async function changePin(env,user,{sector,pin,enabled},markerCheck=verifyMarker){
 ready(env);requireThat(user?.role==='central',403,'Solo Central puede modificar códigos.');
 requireThat(sectorOK(sector)&&typeof enabled==='boolean'&&(!enabled||pinOK(pin)),400,'Datos de acceso no válidos.');
 const db=env.MEDIA,row=await db.prepare('SELECT marker,revision FROM media_sector_pins WHERE sector=?').bind(sector).first();
 requireThat(row&&await markerCheck(env,sector,row.marker),409,'Migración privada no verificada.');
 const salt=random(),effective=enabled?pin:random(),d=await digest(env,sector,salt,effective),backup=await encryptBackup(env,sector,effective);
 const changed=await db.prepare('UPDATE media_sector_pins SET salt=?,digest=?,rollback_cipher=?,enabled=?,migrated=1,revision=revision+1,updated_at=? WHERE sector=? AND revision=? RETURNING revision').bind(salt,d,backup,enabled?1:0,new Date().toISOString(),sector,row.revision).first();
 requireThat(changed,409,'El código cambió en otra sesión de Central. Repite la operación.');
 // La revisión nueva revoca de forma atómica todas las autorizaciones anteriores.
 return {ok:true};
}

async function legacyBlocked(env,sector,markerCheck=verifyMarker){
 if(env.REKIRA_PIN_AUTH_ENABLED!=='true')return false;
 requireThat(keyConfigured(env),503,'Claves privadas no configuradas.');
 const db=env.MEDIA,row=await db.prepare('SELECT marker,migrated FROM media_sector_pins WHERE sector=?').bind(sector).first();
 if(!row)return false;
 if(row.migrated===1)return true;
 if(!await markerCheck(env,sector,row.marker))return false;
 await db.batch([db.prepare('UPDATE media_sector_pins SET migrated=1 WHERE sector=? AND marker=?').bind(sector,row.marker)]);
 return true;
}

// Deliberate, separately enabled recovery path; never logs plaintext PINs.
async function recoverPins(env,user,sectors){
 requireThat(env.REKIRA_PIN_RECOVERY_ENABLED==='true'&&keyConfigured(env),403,'Recuperación privada deshabilitada.');
 requireThat(user?.role==='central',403,'Solo Central puede recuperar los códigos.');
 requireThat(Array.isArray(sectors)&&sectors.length>0&&sectors.length<=50&&sectors.every(sectorOK),400,'Sectores no válidos.');
 const material=await mac(env,['rollback-aes-v1']),key=await crypto.subtle.importKey('raw',decodeHex(material),'AES-GCM',false,['decrypt']),rows=[];
 for(const sector of sectors){const row=await env.MEDIA.prepare('SELECT rollback_cipher,marker,enabled FROM media_sector_pins WHERE sector=?').bind(sector).first();requireThat(row,404,'Sector no recuperable.');
 const [iv,cipher]=row.rollback_cipher.split('.');const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:decodeHex(iv),additionalData:enc.encode(sector)},key,decodeHex(cipher));
 rows.push({sector,marker:row.marker,pin:new TextDecoder().decode(bytes),enabled:!!row.enabled});}
 return {sectors:rows};
}

return {PinError,stagePins,loginPin,pinIdentity,changePin,legacyBlocked,verifyMarker,recoverPins};
})();
const page=(nonce,centralOrigin='')=>`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>REKIRA · Archivos del pedido</title><style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#111b23;color:#f1f5f9;font:16px system-ui,sans-serif}main{max-width:760px;margin:auto;padding:20px}header{border-bottom:1px solid #334155;padding:16px 0;margin-bottom:20px}header strong{color:#52d5ce;letter-spacing:2px;font-size:24px}h1{font-size:23px;margin:12px 0}h2{font-size:17px}p,small{color:#b4c3ce}section,article{background:#1b2933;border:1px solid #344752;border-radius:12px;padding:16px;margin:12px 0}button,label.pick{display:inline-block;background:#207f7d;color:white;border:0;border-radius:8px;padding:12px 16px;font:inherit;cursor:pointer;margin:4px 4px 4px 0}button.secondary,label.secondary{background:#334653}button.danger{background:#7d3036}button:disabled{opacity:.5;cursor:default}input[type=password],input[type=text]{width:100%;padding:12px;color:#fff;background:#101b22;border:1px solid #526672;border-radius:8px;font-size:16px}input[type=file]{position:absolute;width:1px;height:1px;opacity:0}label.pick:focus-within{outline:2px solid #52d5ce}#status{white-space:pre-wrap;min-height:1.5em;color:#93e5df}#status.error{color:#fca5a5}progress{width:100%}img,video{max-width:100%;max-height:70vh;display:block;margin:10px auto}article h3{margin:0 0 6px;font-size:16px;overflow-wrap:anywhere}article p{margin:5px 0;overflow-wrap:anywhere}#files{margin-top:16px}[hidden]{display:none!important}.toolbar{display:flex;flex-wrap:wrap;align-items:center}.muted{color:#aab8c5}#queue{list-style:none;padding:0}#queue li{padding:7px;overflow-wrap:anywhere}
</style></head><body><main><header><strong>REKIRA</strong> <span class="muted">· Multimedia</span></header><h1>Archivos del pedido</h1><p id="context"></p>
<section id="login"><h2>Acceso multimedia</h2><p>Introduce el código de alta de este dispositivo o tu clave multimedia. No es el PIN del sector. El código de alta se utiliza una sola vez.</p><input id="key" type="password" autocomplete="off" placeholder="Clave de acceso"><label><input id="remember" type="checkbox"> Recordar en este dispositivo privado</label><br><button id="enter">Entrar</button></section>
<section id="upload" hidden><h2>Adjuntar fotografías o vídeos</h2><p>Máximo 5 MB por foto, 20 MB por vídeo y 8 archivos activos por pedido. Los archivos solo se consultan desde Central.</p><div class="toolbar">
<label class="pick">Adjuntar foto o vídeo<input type="file" id="gallery" accept="image/*,video/*"></label></div>
<ul id="queue"></ul><button id="send" disabled>Enviar archivos</button><progress id="progress" hidden></progress></section>
<section id="archive" hidden><h2>Confirmar entrega</h2><p id="archiveSummary">Comprobando archivos adjuntos…</p><div id="archiveChoices" hidden><button id="archiveDelete" class="danger">Entregar y eliminar multimedia</button><button id="archiveKeep">Entregar y conservar multimedia</button></div><button id="archiveCancel" class="secondary">Cancelar</button><button id="archiveRetry" hidden>Reintentar finalización</button></section>
<section id="central" hidden><div class="toolbar"><h2>Adjuntos e historial</h2><button id="refresh" class="secondary">Actualizar</button></div><div id="files"></div></section>
<section id="devices" hidden><h2>Ordenadores de Central</h2><p>Genera un código de alta de un solo uso, válido durante 10 minutos. En el otro PC, abre este apartado y introduce el código. Los terminales de operarios no cambian.</p><input id="device-name" type="text" maxlength="65" placeholder="Nombre del otro PC" aria-label="Nombre del otro PC"><button id="new-device">Autorizar otro PC</button><div id="device-code" hidden><p>Código de alta temporal</p><input id="device-code-value" type="text" readonly aria-label="Código de alta"><button id="copy-code" class="secondary">Copiar código</button><p id="device-expiry"></p></div><div id="device-list"></div></section><p id="status" role="status" aria-live="polite"></p><button id="logout" class="secondary" hidden>Cerrar acceso multimedia</button><button id="finish" class="secondary">Volver a REKIRA</button>
<script nonce="${nonce}">
'use strict';
const $=id=>document.getElementById(id);
const query=new URLSearchParams(location.hash.slice(1)),sector=query.get('sector')||'',order=query.get('pedido')||'',mode=query.get('mode')||'terminal';
const valid=/^[A-Za-z0-9_-]{1,120}$/;
const validSector=s=>s.length<=120&&/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/.test(s);
const devicesMode=query.get('action')==='devices',connectMode=query.get('action')==='connect',transferMode=query.get('action')==='transfer',pinAdmin=query.get('action')==='pin-admin',privatePin=query.get('pin')==='1'&&mode==='terminal';
const configuredOrigin=${JSON.stringify(centralOrigin).replace(/</g,'\\u003c')},archiveMode=query.get('action')==='archive',operation=query.get('operation')||'',openerOrigin=query.get('origin')||'';
let choice=null,committed=false,archiveBusy=false,transferReceived=false;
const connectValid=()=>connectMode&&mode==='central'&&!!window.opener&&configuredOrigin===openerOrigin&&/^https?:/.test(openerOrigin)&&/^[0-9a-f-]{36}$/i.test(operation);
const bridgeValid=()=>!!window.opener&&configuredOrigin===openerOrigin&&/^https?:/.test(openerOrigin)&&/^[0-9a-f-]{36}$/i.test(operation);
const archiveValid=()=>archiveMode&&mode==='central'&&!!window.opener&&configuredOrigin===openerOrigin&&/^https?:/.test(openerOrigin)&&/^[0-9a-f-]{36}$/i.test(operation);

let secret='',session=null,queue=[],busy=false,urls=new Set(),offset=0;
const status=(msg,err=false)=>{$('status').textContent=msg;$('status').classList.toggle('error',err)};
const api='/api/orders/'+encodeURIComponent(sector)+'/'+encodeURIComponent(order);
const isCentral=()=>mode==='central'&&session?.role==='central';
function element(tag,text,cls){const e=document.createElement(tag);if(text)e.textContent=text;if(cls)e.className=cls;return e}
function button(text,fn,cls){const b=element('button',text,cls);b.type='button';b.onclick=fn;return b}
function revoke(){for(const url of urls)URL.revokeObjectURL(url);urls.clear()}
async function request(path,options={}){
 const response=await fetch(path,{...options,headers:{...(options.headers||{}),Authorization:'Bearer '+secret},cache:'no-store'});
 if(!response.ok){let msg='Error '+response.status;try{msg=(await response.json()).error||msg}catch{}if(response.status===401){if(!privatePin){sessionStorage.removeItem('rekira-media-'+mode);localStorage.removeItem('rekira-media-'+mode);}reset();if(privatePin)$('login').hidden=true;}throw Error(msg)}
 return response;
}
function reset(){secret='';session=null;revoke();$('files').replaceChildren();$('login').hidden=false;$('upload').hidden=true;$('central').hidden=true;$('archive').hidden=true;$('logout').hidden=true;$('devices').hidden=true;$('device-code').hidden=true;$('device-code-value').value='';$('key').value=''}
function contextValid(){return devicesMode?mode==='central':pinAdmin?mode==='central'&&bridgeValid():connectMode?connectValid():validSector(sector)&&valid.test(order)&&['central','terminal'].includes(mode)&&(!archiveMode||archiveValid())&&(!transferMode||bridgeValid())}
async function connectCentral(){
 const grant=await(await request('/api/metadata-session',{method:'POST'})).json();
 window.opener.postMessage({type:'rekira-metadata-grant',operation,token:grant.token,expiresAt:grant.expiresAt},openerOrigin);
 if(connectMode)status('Central conectada. Puedes cerrar esta ventana.');
}
async function login(key,quiet=false){
 if(!contextValid()){status('Enlace de pedido incorrecto.',true);return}
 secret=key;try{session=await(await request('/api/session')).json();
 if(session.role!==mode||(mode==='terminal'&&session.sector!==sector))throw Error('Esta clave no permite acceder desde este enlace.');
 if(!privatePin){sessionStorage.setItem('rekira-media-'+mode,key);if($('remember').checked)localStorage.setItem('rekira-media-'+mode,key);}$('key').value='';$('login').hidden=true;$('upload').hidden=archiveMode||connectMode||pinAdmin||devicesMode;$('logout').hidden=mode==='central';$('central').hidden=archiveMode||connectMode||pinAdmin||devicesMode||!isCentral();$('devices').hidden=!showDevices();if(showDevices())await listDevices();status('Acceso autorizado.');
 if(pinAdmin){window.opener.postMessage({type:'rekira-pin-admin-ready',operation},openerOrigin);status('Central autorizada · preparando acceso privado…');return}
 if(devicesMode)return;
 if(connectMode){await connectCentral();return}
 if(archiveMode){$('archive').hidden=false;await archiveCheck()}else if(transferMode){$('upload').hidden=true;if(isCentral())try{await connectCentral()}catch(_){}window.opener.postMessage({type:'rekira-transfer-ready',operation,sector,order},openerOrigin)}else if(isCentral()){await list();if(bridgeValid())await connectCentral()}
 }catch(e){reset();if(privatePin)$('login').hidden=true;if(!quiet)status(e.message,true)}
}
async function enter(){
 const key=$('key').value.trim();
 if(!key.startsWith('rk-enroll-'))return login(key);
 if(!contextValid()){status('Enlace incorrecto. No se ha utilizado el código.',true);return}
 if(!$('remember').checked){status('Selecciona Recordar en este dispositivo privado para activar el código de un solo uso.',true);return}
 $('enter').disabled=true;
 try{
  // Verificar la escritura local antes de consumir el código de alta.
  localStorage.setItem('rekira-device-check','ok');localStorage.removeItem('rekira-device-check');
  const r=await fetch('/api/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:key,mode,sector})});
  const data=await r.json();if(!r.ok)throw Error(data.error||'No se pudo activar el dispositivo.');
  localStorage.setItem('rekira-media-'+mode,data.token);
  $('key').value='';await login(data.token);
 }catch(e){status(e.message,true)}finally{$('enter').disabled=false}
}
async function archiveCheck(){
 try{const data=await(await request(api+'?action=archive')).json();$('archiveSummary').textContent=data.count?'Este pedido contiene '+data.count+' archivo(s) o cargas en curso · '+(data.bytes/1048576).toFixed(2)+' MB. ¿Deseas conservarlos en el histórico?':'No contiene archivos multimedia.';if(!data.count)archiveChoose('none');else $('archiveChoices').hidden=false}
 catch(e){status(e.message,true)}
}
function archiveChoose(decision){
 if(archiveBusy||!archiveValid())return;
 choice=decision;archiveBusy=true;$('archiveChoices').hidden=true;$('archiveCancel').disabled=true;status('Guardando entrega…');
 window.opener.postMessage({type:'rekira-archive-choice',operation,sector,order,decision},openerOrigin);
}
async function archiveFinalize(){
 if(!committed||!choice)return;
 $('archiveRetry').hidden=true;
 try{const result=await(await request(api+'?action=archive',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({decision:choice,operation})})).json();
 if(choice==='none'&&result.remaining)throw Error('Se añadieron archivos durante la entrega. Revisa multimedia desde el histórico.');
 status(choice==='delete'?'Pedido entregado. Multimedia eliminada; historial conservado.':'Pedido entregado. '+(choice==='keep'?'Multimedia conservada.':'Sin archivos multimedia.'));
 window.opener.postMessage({type:'rekira-archive-complete',operation,sector,order},openerOrigin);window.close();
 }catch(e){status('Pedido entregado. '+e.message+' Puedes reintentar o revisar desde el histórico.',true);$('archiveRetry').hidden=false;}
}
let adminBusy=false;
window.addEventListener('message',async e=>{
 if(pinAdmin&&bridgeValid()&&isCentral()&&e.origin===openerOrigin&&e.source===window.opener&&e.data?.operation===operation){
  if(e.data.type==='rekira-pin-admin-request'&&!adminBusy&&['stage','change','recover'].includes(e.data.action)){
   adminBusy=true;
   try{const response=await request('/api/pin-admin/'+e.data.action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(e.data.payload)});const result=await response.json();window.opener.postMessage({type:'rekira-pin-admin-result',operation,result},openerOrigin);status('Acceso privado preparado. Guardando cambios en REKIRA…')}
   catch(err){window.opener.postMessage({type:'rekira-pin-admin-error',operation,message:err.message},openerOrigin);status(err.message,true)}
   finally{adminBusy=false}return;
  }
  if(e.data.type==='rekira-pin-admin-complete'){status('Acceso privado actualizado.');window.close();return}
  if(e.data.type==='rekira-pin-admin-error'){status(String(e.data.message||'No se completó el cambio.'),true);return}
 }

 if(privatePin&&bridgeValid()&&e.origin===openerOrigin&&e.source===window.opener&&e.data?.operation===operation&&e.data?.sector===sector&&e.data?.order===order){
  if(e.data.type==='rekira-pin-session'&&/^rk-pin-[a-f0-9]{64}$/.test(e.data.token||'')){login(e.data.token);return}
  if(e.data.type==='rekira-pin-error'){$('login').hidden=true;status('No se pudo utilizar el código habitual del sector. Vuelve a REKIRA. '+String(e.data.message||''),true);return}
 }

 if(transferMode&&bridgeValid()&&session&&e.origin===openerOrigin&&e.source===window.opener&&e.data?.operation===operation&&e.data?.sector===sector&&e.data?.order===order&&e.data.type==='rekira-transfer-files'&&!transferReceived){
  if(!Array.isArray(e.data.files)||!e.data.files.length||e.data.files.length>8||!e.data.files.every(f=>f instanceof File)||!Array.isArray(e.data.ids)||e.data.ids.length!==e.data.files.length||!e.data.ids.every(id=>/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))||new Set(e.data.ids).size!==e.data.ids.length)return;
  transferReceived=true;$('upload').hidden=false;select(e.data.files,e.data.ids);if(queue.length===e.data.files.length)send();return;
 }
 if(connectValid()&&e.origin===openerOrigin&&e.source===window.opener&&e.data?.operation===operation&&e.data.type==='rekira-metadata-ready'){window.close();return}
 if(!archiveValid()||e.origin!==openerOrigin||e.source!==window.opener||e.data?.operation!==operation)return;
 if(e.data.type==='rekira-archive-saved'&&choice&&!committed){committed=true;archiveFinalize()}
 if(e.data.type==='rekira-archive-error'){archiveBusy=false;choice=null;$('archiveChoices').hidden=false;$('archiveCancel').disabled=false;status('No se guardó la entrega. No se ha eliminado ningún archivo.',true)}
});
$('archiveDelete').onclick=()=>archiveChoose('delete');$('archiveKeep').onclick=()=>archiveChoose('keep');$('archiveRetry').onclick=archiveFinalize;
$('archiveCancel').onclick=()=>{if(!archiveBusy)window.close()};
function drawQueue(){const root=$('queue');root.replaceChildren();for(const item of queue){const li=element('li',item.file.name+' · '+(item.file.size/1048576).toFixed(2)+' MB ');const b=button('Quitar',()=>{queue=queue.filter(x=>x!==item);drawQueue()},'secondary');b.disabled=busy||transferMode;li.append(b);root.append(li)}$('send').disabled=busy||!queue.length}
function select(files,ids=null){
 if(busy)return;let errors=[];
 for(const file of files){if(queue.length>=8){errors.push('Máximo 8 archivos por selección.');break}const allowed=['image/jpeg','image/png','image/webp','video/mp4','video/quicktime','video/webm'];const limit=file.type.startsWith('image/')?5:20;if(!allowed.includes(file.type)||!file.size||file.size>limit*1048576){errors.push(file.name+': formato o tamaño no admitido.');continue}queue.push({id:ids?ids[queue.length]:crypto.randomUUID(),file})}
 drawQueue();status(errors.join('\\n')||'Archivos preparados.',!!errors.length);
}
async function send(){if(busy||!queue.length)return;busy=true;drawQueue();$('progress').hidden=false;$('progress').max=queue.length;$('progress').value=0;
 try{while(queue.length){const item=queue[0];status('Enviando '+item.file.name+'…');const destination=api+'/'+item.id;await request(destination,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:item.file.name,mime:item.file.type,bytes:item.file.size})});for(let offset=0;offset<item.file.size;offset+=524288){status('Enviando '+item.file.name+' · '+Math.floor(100*offset/item.file.size)+'%');await request(destination+'/'+(offset/524288),{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:item.file.slice(offset,offset+524288)})}await request(destination,{method:'PATCH'});queue.shift();$('progress').value++;drawQueue()}status('Archivos enviados correctamente. Puedes volver a REKIRA.');if(transferMode&&bridgeValid()){window.opener.postMessage({type:'rekira-transfer-complete',operation,sector,order},openerOrigin);window.close();return}if(isCentral()){offset=0;await list();}}
 catch(e){status(e.message+' Los archivos pendientes siguen seleccionados; reintenta sin duplicar el pedido.',true)}finally{busy=false;$('progress').hidden=true;drawQueue()}
}
async function retrieve(f){const pieces=[];for(let i=0;i<Math.ceil(f.bytes/524288);i++){const r=await request(api+'/'+f.id+'/'+i);pieces.push(await r.arrayBuffer());}const blob=new Blob(pieces,{type:f.mime});if(blob.size!==f.bytes)throw Error('Archivo incompleto.');return blob;}
async function list(){if(!isCentral())return;try{revoke();const root=$('files');root.replaceChildren(element('p','Cargando historial…'));const {files,more}=await(await request(api+'?offset='+offset)).json();root.replaceChildren();if(!files.length)root.append(element('p','Este pedido no tiene archivos.'));for(const f of files){const card=element('article');card.append(element('h3',f.name),element('p',(f.role==='central'?'Central':'Terminal')+' · '+f.actor+' · '+new Date(f.created_at).toLocaleString('es-ES')),element('p',(f.bytes/1048576).toFixed(2)+' MB'));if(f.deleted_at){card.append(element('p','Eliminado por '+f.deleted_by+' · '+new Date(f.deleted_at).toLocaleString('es-ES')))}else{const preview=element('div');const view=button('Ver / reproducir',async()=>{if(view.disabled)return;view.disabled=true;try{const blob=await retrieve(f);const url=URL.createObjectURL(blob);urls.add(url);const media=document.createElement(f.mime.startsWith('video/')?'video':'img');media.src=url;if(media.tagName==='VIDEO'){media.controls=true;media.playsInline=true}else media.alt=f.name;preview.replaceChildren(media)}catch(e){status(e.message,true)}finally{view.disabled=false}},'secondary');
 const download=button('Descargar',async()=>{download.disabled=true;try{const blob=await retrieve(f);const url=URL.createObjectURL(blob);urls.add(url);const a=document.createElement('a');a.href=url;a.download=f.name;a.click()}catch(e){status(e.message,true)}finally{download.disabled=false}},'secondary');
 const del=button('Eliminar',async()=>{if(!confirm('¿Eliminar este archivo? Se conserva el registro en el historial.'))return;del.disabled=true;try{await request(api+'/'+f.id,{method:'DELETE'});await list();status('Archivo eliminado.')}catch(e){status(e.message,true);del.disabled=false}},'danger');card.append(view,download,del,preview)}root.append(card)}if(offset>0)root.append(button('Anterior',()=>{offset=Math.max(0,offset-100);list()},'secondary'));if(more)root.append(button('Siguiente',()=>{offset+=100;list()},'secondary'));}catch(e){status(e.message,true)}}
$('context').textContent=devicesMode?'Autorización de ordenadores de Central':pinAdmin?'Administración privada de sectores':connectMode?'Conectar el listado de Central':'Sector: '+sector+' · Pedido: '+order;
const showDevices=()=>isCentral()&&!archiveMode&&!pinAdmin&&!transferMode;
async function listDevices(){
 if(!showDevices())return;
 const root=$('device-list');root.replaceChildren(element('p','Cargando ordenadores…'));
 try{const data=await(await request('/api/central-devices')).json();root.replaceChildren();
 if(!data.devices.some(d=>d.current))root.append(element('p','Este PC utiliza un acceso anterior; los nuevos PC aparecen en esta lista.'));
 if(!data.devices.length)root.append(element('p','No hay otros ordenadores registrados.'));
 for(const d of data.devices){const row=element('article');row.append(element('h3',d.actor+(d.current?' · Este PC':'')),element('p','Alta: '+new Date(d.created_at).toLocaleString('es-ES')));if(!d.current)row.append(button('Eliminar acceso',async()=>{if(!confirm('¿Eliminar definitivamente el acceso de '+d.actor+'?'))return;try{await request('/api/central-devices/'+d.id,{method:'DELETE'});await listDevices();status('Acceso eliminado.')}catch(e){status(e.message,true)}},'danger'));root.append(row)}
 }catch(e){status(e.message,true)}
}
$('new-device').onclick=async()=>{const name=$('device-name').value.trim();if(!name){status('Indica el nombre del otro PC.',true);return}const btn=$('new-device');btn.disabled=true;try{const result=await(await request('/api/central-devices',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})})).json();$('device-code-value').value=result.code;$('device-expiry').textContent='Caduca a las '+new Date(result.expiresAt).toLocaleTimeString('es-ES');$('device-code').hidden=false;status('Código de alta generado.')}catch(e){status(e.message,true)}finally{btn.disabled=false}};
$('copy-code').onclick=async()=>{try{await navigator.clipboard.writeText($('device-code-value').value);status('Código copiado.')}catch(e){$('device-code-value').select();status('Copia el código seleccionado.')}};
if(mode==='central'&&!sessionStorage.getItem('rekira-media-'+mode)&&!localStorage.getItem('rekira-media-'+mode))$('remember').checked=true;
$('enter').onclick=enter;$('key').onkeydown=e=>{if(e.key==='Enter')$('enter').click()};
$('gallery').multiple=true;if(mode==='terminal')$('gallery').setAttribute('capture','environment');
$('gallery').onchange=e=>{if(!transferMode)select(e.target.files);e.target.value=''};if(transferMode)$('gallery').parentElement.hidden=true;
$('send').onclick=send;$('refresh').onclick=list;$('logout').onclick=()=>{if(secret.startsWith('rk-device-')&&!confirm('Si desvinculas este dispositivo necesitarás un nuevo código de alta. ¿Continuar?'))return;sessionStorage.removeItem('rekira-media-'+mode);localStorage.removeItem('rekira-media-'+mode);reset();status('Acceso cerrado.')};
$('finish').onclick=()=>{if((busy||queue.length)&&!confirm('Hay archivos pendientes. ¿Salir?'))return;window.close();status('Puedes cerrar esta pestaña y volver a REKIRA.')};
window.addEventListener('beforeunload',e=>{if(busy||queue.length){e.preventDefault();e.returnValue=''}});window.addEventListener('pagehide',revoke);
if(privatePin){$('login').hidden=true;status('Verificando autorización del terminal…');if(contextValid()&&bridgeValid())window.opener.postMessage({type:'rekira-pin-request',operation,sector,order},openerOrigin);else status('Vuelve a REKIRA para enviar el archivo.',true)}else{const remembered=sessionStorage.getItem('rekira-media-'+mode)||localStorage.getItem('rekira-media-'+mode);if(remembered)login(remembered,true)}
</script></main></body></html>`;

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
