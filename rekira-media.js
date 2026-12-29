/* REKIRA Multimedia R05 candidata; archivos y credenciales de dispositivo permanecen en el Worker. */
(() => {
  'use strict';
  let base=null;
  try {
    const raw=window.REKIRA_MEDIA_WORKER;
    if(raw){
      const u=new URL(raw);
      const local=['localhost','127.0.0.1'].includes(location.hostname)&&['localhost','127.0.0.1'].includes(u.hostname);
      if((u.protocol==='https:'||local&&u.protocol==='http:')&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/')base=u.origin;
    }
  } catch(_){}
  const valid=/^[A-Za-z0-9_-]{1,120}$/;
  const pilot=new Set(Array.isArray(window.REKIRA_MEDIA_PILOT_SECTORS)?window.REKIRA_MEDIA_PILOT_SECTORS:[]);
  const validSector=s=>typeof s==="string"&&s.length<=120&&/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/.test(s);
  const availableFor=sector=>!!base&&validSector(sector)&&(window.REKIRA_MEDIA_ALL_SECTORS===true||pilot.has(sector));
  const scope='rekira-media-count-session-v031';
  const privateTerminals=new Set(),pinSessions=new Map();
  function usePrivateTerminal(sector){if(validSector(sector))privateTerminals.add(sector)}
  async function loginTerminal(sector,pin){
    usePrivateTerminal(sector);pinSessions.delete(sector);
    if(!base||!availableFor(sector)||typeof pin!=='string'||!pin)throw Error('Introduce el código habitual del sector.');
    const response=await fetch(base+'/api/terminal-auth',{method:'POST',mode:'cors',credentials:'omit',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({sector,pin})});
    let data;try{data=await response.json()}catch{throw Error('Servicio de acceso no disponible.')}
    if(!response.ok)throw Error(data.error||'No se pudo verificar el código.');
    if(data.role!=='terminal'||data.sector!==sector||!/^rk-pin-[a-f0-9]{64}$/.test(data.token||'')||Date.parse(data.expiresAt)<=Date.now())throw Error('Respuesta de acceso inválida.');
    pinSessions.set(sector,data);return true;
  }
  async function terminalToken(sector){
    // Renew against the current private code on every new upload; cached media authorizations never bypass revocation.
    await loginTerminal(sector,localStorage.getItem('pwd_'+sector)||'');
    return pinSessions.get(sector).token;
  }

  const entries=new Set(),counts=new Map(),connectionButtons=new Set();
  let grant=null,refreshTimer=null,refreshing=false,refreshAgain=false;
  try{const saved=JSON.parse(sessionStorage.getItem(scope)||'null');if(saved?.base===base&&/^rk-count-[a-f0-9]{64}$/.test(saved.token)&&Date.parse(saved.expiresAt)>Date.now())grant=saved}catch(_){}
  const hasGrant=()=>!!grant&&Date.parse(grant.expiresAt)>Date.now();
  function setGrant(g){
    grant=g&&{base,token:g.token,expiresAt:g.expiresAt};
    try{if(grant)sessionStorage.setItem(scope,JSON.stringify(grant));else sessionStorage.removeItem(scope)}catch(_){}
    if(!grant)counts.clear();
    connectionButtons.forEach(b=>{b.hidden=hasGrant();b.style.display=hasGrant()?'none':'inline-block'});
    paint();
  }
  function url(sector,id,mode){
    if(!availableFor(sector)||!valid.test(id)||!['central','terminal'].includes(mode))return null;
    return base+'/#'+new URLSearchParams({sector,pedido:id,mode}).toString();
  }
  function prepare(wanted,sector){
    if(!availableFor(sector)||!wanted)return null;
    const w=window.open('about:blank','_blank');
    if(w){try{w.document.body.textContent='Guardando pedido…'}catch(_){}}
    return w;
  }
  const accepted='image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm';
  // Android camera/gallery files can be backed by a temporary content URI.
  // Read them in the selecting document before clearing the input or transferring.
  const bufferedFiles=new WeakMap();
  function bufferFile(file){
    let task=bufferedFiles.get(file);
    if(!task){
      task=(async()=>{const bytes=await file.arrayBuffer();if(bytes.byteLength!==file.size)throw Error('No se pudo leer el archivo completo.');return new File([bytes],file.name,{type:file.type,lastModified:file.lastModified});})();
      bufferedFiles.set(file,task);task.catch(()=>{});
    }
    return task;
  }
  function prepareFiles(files){return Promise.all(files.map(file=>bufferedFiles.get(file)||Promise.resolve(file)));}
  function picker(mode,change,shouldBuffer=()=>false){
    const input=document.createElement('input');input.type='file';input.accept='image/*,video/*';input.hidden=true;
    if(mode==='terminal')input.setAttribute('capture','environment');else input.multiple=true;
    let selection=0;
    input.addEventListener('change',()=>{const seq=++selection,files=Array.from(input.files||[]);if(!files.length)return;
      if(files.length>8||files.some(f=>!accepted.split(',').includes(f.type)||!f.size||f.size>(f.type.startsWith('image/')?5:20)*1048576)){input.value='';alert('Formato o tamaño no admitido (5 MB por foto, 20 MB por vídeo; hasta 8 archivos).');return}
      if(shouldBuffer()){
        const ready=Promise.all(files.map(bufferFile));
        ready.then(()=>{if(seq===selection)input.value='';},()=>{if(seq===selection)input.value='';});
        // Keep the user gesture: open the popup synchronously; send only after
        // the memory-backed files have been created.
        change(files);
      }else{input.value='';change(files);}
    });return input;
  }
  function launch(sector,id,mode,w=null,fallback=null,files=[],ids=files.map(()=>crypto.randomUUID())){
    if(!url(sector,id,mode)){w?.close();return}
    const operation=crypto.randomUUID(),transfer=files.length>0,privatePin=mode==='terminal'&&privateTerminals.has(sector);
    const target=base+'/#'+new URLSearchParams({sector,pedido:id,mode,operation,origin:location.origin,...(transfer?{action:'transfer'}:{}),...(privatePin?{pin:'1'}:{})});
    if(!w||w.closed)w=window.open('about:blank','_blank','popup,width=800,height=760');
    const retry=()=>{
      if(!fallback){alert('No se pudo abrir Multimedia. Permite ventanas emergentes y vuelve a adjuntar.');return}
      fallback.replaceChildren();const b=document.createElement('button');b.type='button';b.className='btn-sm';b.textContent='Reintentar adjuntar';b.onclick=()=>launch(sector,id,mode,null,fallback,files,ids);fallback.append(b);
    };
    if(!w){retry();return}
    let completed=false,sending=false,directFallback=false;
    const clean=()=>{clearInterval(timer);window.removeEventListener('message',onMessage)};
    const onMessage=async e=>{
      if(e.origin!==base||e.source!==w||e.data?.operation!==operation)return;
      if(privatePin&&e.data.type==='rekira-pin-request'&&e.data.sector===sector&&e.data.order===id){try{const token=await terminalToken(sector);if(!w.closed)w.postMessage({type:'rekira-pin-session',operation,sector,order:id,token},base)}catch(err){if(!w.closed)w.postMessage({type:'rekira-pin-error',operation,sector,order:id,message:err.message},base)}return}
      if(mode==='central'&&e.data.type==='rekira-metadata-grant'&&/^rk-count-[a-f0-9]{64}$/.test(e.data.token||'')&&Date.parse(e.data.expiresAt)>Date.now()){setGrant(e.data);schedule();return}
      if(e.data.sector!==sector||e.data.order!==id)return;
      if(transfer&&e.data.type==='rekira-transfer-ready'&&!sending&&!directFallback){
        if(!privatePin){w.postMessage({type:'rekira-transfer-files',operation,sector,order:id,files,ids},base);return;}
        sending=true;
        try{
          const ready=await prepareFiles(files);
          if(!w.closed)w.postMessage({type:'rekira-transfer-files',operation,sector,order:id,files:ready,ids},base);
        }catch(err){
          // Nothing has been sent yet: direct camera/gallery selection in the
          // authorized Worker window is safe, with no duplicate attachment.
          directFallback=true;
          if(fallback)fallback.textContent='No se pudo leer la foto del terminal. Selecciónala directamente en Multimedia.';
          if(!w.closed)w.location.replace(base+'/?rk-direct='+encodeURIComponent(operation)+'#'+new URLSearchParams({sector,pedido:id,mode,operation,origin:location.origin,...(privatePin?{pin:'1'}:{})}).toString());
        }
      }
      if(transfer&&e.data.type==='rekira-transfer-complete'){completed=true;if(fallback)fallback.textContent='Adjunto enviado.';clean();schedule()}
    };
    window.addEventListener('message',onMessage);
    const timer=setInterval(()=>{if(w.closed){clean();if(transfer&&!completed&&!directFallback)retry();schedule()}},500);
    w.location.replace(target);
    if(transfer&&fallback)fallback.textContent='Enviando adjuntos…';
  }
  function open(sector,id,mode,w=null,fallback=null,files=[]){launch(sector,id,mode,w,fallback,files)}
  function form(root,sector=null,mode='terminal'){
    if(!base||!root)return {checked:false,files:[],reset(){},setSector(){},status:null};
    const outer=document.createElement('div');outer.hidden=true;
    const status=document.createElement('div');status.setAttribute('role','status');status.style.cssText='font-size:13px;color:inherit';
    let selected=[],current=null;
    const input=picker(mode,files=>{selected=files;status.textContent=files.map(f=>f.name).join(', ');},()=>mode==='terminal'&&privateTerminals.has(current));
    const b=document.createElement('button');b.type='button';b.className=mode==='terminal'?'btn-mini':'btn-sm';b.textContent='📎 Adjuntar foto o vídeo';b.addEventListener('click',()=>input.click());
    outer.append(b,input,status);root.append(outer);
    const reset=()=>{selected=[];input.value='';status.replaceChildren()};
    const setSector=s=>{if(s!==current){reset();current=s}outer.hidden=!availableFor(s)};
    setSector(sector);
    return {get checked(){return !outer.hidden&&selected.length>0},get files(){return selected.slice()},reset,setSector,status};
  }
  function addButton(root,sector,id,mode='central',force=false){
    if(!root||!availableFor(sector)||!valid.test(id))return;
    const b=document.createElement('button');b.type='button';b.className=mode==='terminal'?'btn-mini':'btn-sm';
    b.textContent='📎 Adjuntar foto o vídeo';
    if(mode==='terminal'){
      const status=document.createElement('span');status.setAttribute('role','status');
      const input=picker(mode,files=>launch(sector,id,mode,null,status,files),()=>privateTerminals.has(sector));
      b.addEventListener('click',()=>input.click());root.append(b,input,status);
    }else{
      b.title='Adjuntar o consultar fotos y vídeos de este pedido';b.addEventListener('click',()=>open(sector,id,mode));root.append(b);
      if(!force){b.style.marginTop='4px';if(hasGrant()){b.hidden=true;b.style.display='none'}entries.add({b,sector,id,kind:'count'});schedule()}
    }
  }
  function paint(){
    for(const entry of entries){
      if(!entry.b.isConnected){entries.delete(entry);continue}
      const item=hasGrant()?counts.get(entry.sector+'/'+entry.id):null;
      const n=item?.count||0,reserved=item?.reserved||0;
      const visible=entry.kind==='review'?(!!item&&n+reserved>0):(!item||n>0);
      entry.b.hidden=!visible;entry.b.style.display=visible?'inline-block':'none';
      if(entry.kind==='count')entry.b.textContent=n?'📎 Adjuntar foto o vídeo ('+n+')':'📎 Adjuntar foto o vídeo';
    }
    connectionButtons.forEach(b=>{b.hidden=hasGrant();b.style.display=hasGrant()?'none':'inline-block'});
  }
  async function getCounts(orders){
    if(!hasGrant()){setGrant(null);throw Error('Abre los adjuntos desde Central.')}
    const used=grant,output=new Map();
    for(let i=0;i<orders.length;i+=200){
      const part=orders.slice(i,i+200);
      const response=await fetch(base+'/api/metadata',{method:'POST',mode:'cors',credentials:'omit',cache:'no-store',headers:{Authorization:'Bearer '+used.token,'Content-Type':'application/json'},body:JSON.stringify({orders:part})});
      if(!response.ok){if(response.status===401||response.status===403){if(grant===used)setGrant(null)}throw Error('No se pudo consultar multimedia.')}
      const data=await response.json();
      if(grant!==used)throw Error('La sesión multimedia ha cambiado.');
      part.forEach(x=>output.set(x.sector+'/'+x.id,{count:0,reserved:0,history:0}));
      for(const row of data.orders||[]){
        const key=row.sector+'/'+row.id;if(output.has(key))output.set(key,{count:Number(row.count)||0,reserved:Number(row.reserved)||0,history:Number(row.history)||0});
      }
    }
    return output;
  }
  async function refresh(){
    if(refreshing){refreshAgain=true;return}
    if(!hasGrant()){setGrant(null);return}
    for(const e of entries)if(!e.b.isConnected)entries.delete(e);
    const unique=[...new Map([...entries].map(e=>[e.sector+'/'+e.id,{sector:e.sector,id:e.id}])).values()];
    if(!unique.length)return;
    refreshing=true;
    try{const result=await getCounts(unique);for(const [k,v] of result)counts.set(k,{...v,checked:Date.now()});paint()}
    catch(_){/* un fallo temporal no se interpreta como cero adjuntos */}
    finally{refreshing=false;if(refreshAgain){refreshAgain=false;schedule()}}
  }
  function schedule(){if(!base)return;clearTimeout(refreshTimer);refreshTimer=setTimeout(refresh,100)}
  if(base){setInterval(()=>{if(!document.hidden)refresh()},20000);window.addEventListener('focus',schedule);document.addEventListener('visibilitychange',()=>{if(!document.hidden)schedule()})}
  function adminPin(action,payload,commit){
    if(!base||!['stage','change'].includes(action))return Promise.reject(Error('Gestión privada no disponible.'));
    const operation=crypto.randomUUID(),target=base+'/#'+new URLSearchParams({mode:'central',action:'pin-admin',operation,origin:location.origin});
    const popup=window.open(target,'_blank','popup,width=720,height=700');
    if(!popup)return Promise.reject(Error('Permite ventanas emergentes para actualizar accesos.'));
    let sent=false,saving=false,done=false;
    return new Promise((resolve,reject)=>{
      const clean=()=>{clearInterval(timer);window.removeEventListener('message',handler)};
      const handler=async e=>{
        if(e.origin!==base||e.source!==popup||e.data?.operation!==operation)return;
        if(e.data.type==='rekira-pin-admin-ready'&&!sent){sent=true;popup.postMessage({type:'rekira-pin-admin-request',operation,action,payload},base)}
        if(e.data.type==='rekira-pin-admin-error'){done=true;clean();reject(Error(e.data.message||'No se actualizó el acceso.'));return}
        if(e.data.type==='rekira-pin-admin-result'&&sent&&!saving){
          saving=true;try{if(commit)await commit(e.data.result);done=true;popup.postMessage({type:'rekira-pin-admin-complete',operation},base);clean();resolve(e.data.result)}
          catch(err){done=true;popup.postMessage({type:'rekira-pin-admin-error',operation,message:err.message},base);clean();reject(err)}
        }
      };
      window.addEventListener('message',handler);
      const timer=setInterval(()=>{if(popup.closed&&!saving&&!done){done=true;clean();reject(Error('Actualización cancelada. Comprueba el estado antes de reintentar.'))}},500);
    });
  }
  function archivePopup(sector,id,save){
    const operation=crypto.randomUUID();
    const target=base+'/#'+new URLSearchParams({sector,pedido:id,mode:'central',action:'archive',operation,origin:location.origin}).toString();
    const popup=window.open(target,'_blank','popup,width=720,height=700');
    if(!popup)return Promise.reject(Error('Permite ventanas emergentes para confirmar la entrega.'));
    return new Promise((resolve,reject)=>{
      let saved=false,saving=false,finished=false;
      const clean=()=>{clearInterval(timer);window.removeEventListener('message',onMessage)};
      const onMessage=async e=>{
        if(e.origin!==base||e.source!==popup||e.data?.operation!==operation||e.data?.sector!==sector||e.data?.order!==id)return;
        if(e.data.type==='rekira-archive-choice'&&!saved&&!saving&&['keep','delete','none'].includes(e.data.decision)){
          saving=true;
          try{await save(e.data.decision,operation);saved=true;popup.postMessage({type:'rekira-archive-saved',operation},base)}
          catch(err){popup.postMessage({type:'rekira-archive-error',operation},base)}
          finally{saving=false;}
        }
        if(e.data.type==='rekira-archive-complete'&&saved){finished=true;clean();schedule();resolve(true)}
      };
      window.addEventListener('message',onMessage);
      const timer=setInterval(()=>{if(popup.closed&&!saving&&!finished){clean();schedule();if(saved){alert('Entrega guardada. Si la gestión de multimedia no se completó, revisa los adjuntos desde el histórico.');resolve(true)}else resolve(false)}},500);
    });
  }
  async function deliver(sector,id,save){
    if(!availableFor(sector))return save(null,null);
    if(!valid.test(id))throw Error('Pedido no válido.');
    const key=sector+'/'+id,known=counts.get(key);
    // Solo omitir el diálogo con un recuento autenticado previo y uno nuevo justo antes de guardar.
    // Una carga concurrente jamás se elimina: si termina entre ambas operaciones, queda para revisar en histórico.
    if(hasGrant()&&known&&known.count+known.reserved===0&&Date.now()-known.checked<30000){
      let current;
      try{current=(await getCounts([{sector,id}])).get(key)}catch(_){
        if(!confirm('No se puede consultar Multimedia. ¿Entregar conservando todos los posibles archivos para revisar después?'))return false;
        await save('keep',crypto.randomUUID());schedule();return true;
      }
      counts.set(key,{...current,checked:Date.now()});paint();
      if(current.count+current.reserved===0){
        await save(null,null);schedule();return true;
      }
      throw Error('Se han recibido adjuntos. Pulsa Entregado nuevamente para decidir si conservarlos o eliminarlos.');
    }
    if(!hasGrant()){await save('keep',crypto.randomUUID());schedule();return true;}
    return archivePopup(sector,id,save);
  }
  function reviewButton(root,sector,id,save){
    if(!availableFor(sector)||!root)return;
    const b=document.createElement('button');b.type='button';b.className='btn-sm';b.textContent='Revisar multimedia';b.title='Resolver conservación o eliminación al entregar';
    b.hidden=true;b.style.display='none';
    b.onclick=()=>archivePopup(sector,id,save).catch(e=>alert(e.message));root.append(b);
    entries.add({b,sector,id,kind:'review'});schedule();
  }
  window.RekiraMedia=Object.freeze({available:!!base,availableFor,prepare,prepareFiles,open,form,addButton,deliver,reviewButton,usePrivateTerminal,loginTerminal,adminPin});
})();
