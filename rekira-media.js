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
  window.RekiraMedia=Object.freeze({available:!!base,prepare,open,form,addButton});
})();
