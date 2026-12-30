export const page=(nonce,centralOrigin='')=>`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>REKIRA · Archivos del pedido</title><style nonce="${nonce}">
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
