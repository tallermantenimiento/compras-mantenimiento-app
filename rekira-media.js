/* REKIRA Multimedia R01 | El navegador de REKIRA no recibe claves ni archivos. */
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
  function url(sector,id,mode){
    if(!base||!valid.test(sector)||!valid.test(id)||!['central','terminal'].includes(mode))return null;
    return base+'/#'+new URLSearchParams({sector,pedido:id,mode}).toString();
  }
  function prepare(wanted){
    if(!base||!wanted)return null;
    const w=window.open('about:blank','_blank');
    if(w){try{w.opener=null;w.document.body.textContent='Guardando pedido…';}catch(_){}}
    return w;
  }
  function open(sector,id,mode,w=null,fallback=null){
    const target=url(sector,id,mode);
    if(!target){if(w)w.close();return;}
    if(w&&!w.closed){w.location.replace(target);return;}
    if(fallback){
      fallback.replaceChildren();
      const a=document.createElement('a');a.textContent='Pedido guardado · Abrir adjuntos';a.href=target;a.target='_blank';a.rel='noopener noreferrer';
      fallback.append(a);return;
    }
    const a=document.createElement('a');a.href=target;a.target='_blank';a.rel='noopener noreferrer';a.click();
  }
  function form(root){
    if(!base||!root)return {checked:false,reset(){},status:null};
    const line=document.createElement('label');line.style.cssText='display:flex;align-items:center;gap:8px;font-size:13px;margin:6px 0;cursor:pointer';
    const input=document.createElement('input');input.type='checkbox';input.style.cssText='width:auto;min-width:16px';
    line.append(input,document.createTextNode(' Adjuntar fotos o vídeos al guardar'));
    const status=document.createElement('div');status.setAttribute('role','status');status.style.cssText='font-size:13px;color:inherit';
    root.append(line,status);
    return {get checked(){return input.checked},reset(){input.checked=false},status};
  }
  function addButton(root,sector,id,mode='central'){
    if(!base||!root||!valid.test(sector)||!valid.test(id))return;
    const b=document.createElement('button');b.type='button';b.className=mode==='terminal'?'btn-mini':'btn-sm';b.textContent=mode==='terminal'?'📎 Adjuntar':'📎 Adjuntos';b.title=mode==='terminal'?'Enviar archivos a Central':'Consultar o añadir archivos (solo Central)';
    b.addEventListener('click',()=>open(sector,id,mode));root.append(b);
  }
  function deliver(sector,id,save){
    if(!base)return Promise.resolve(save(null,null));
    if(!valid.test(sector)||!valid.test(id))return Promise.reject(Error('Pedido no válido.'));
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
        if(e.data.type==='rekira-archive-complete'&&saved){finished=true;clean();resolve(true)}
      };
      window.addEventListener('message',onMessage);
      const timer=setInterval(()=>{if(popup.closed&&!saving&&!finished){clean();if(saved){alert('Entrega guardada. Si la gestión de multimedia no se completó, revisa los adjuntos desde el histórico.');resolve(true)}else resolve(false)}},500);
    });
  }
  function reviewButton(root,sector,id,save){
    if(!base||!root)return;
    const b=document.createElement('button');b.type='button';b.className='btn-sm';b.textContent='Revisar multimedia';b.title='Resolver conservación o eliminación al entregar';
    b.onclick=()=>deliver(sector,id,save).catch(e=>alert(e.message));root.append(b);
  }
  window.RekiraMedia=Object.freeze({available:!!base,prepare,open,form,addButton,deliver,reviewButton});
})();
