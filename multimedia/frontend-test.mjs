import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const script=readFileSync(new URL('../rekira-media.js',import.meta.url),'utf8');
class Element {
 constructor(tag){this.tagName=tag;this.children=[];this.style={};this.hidden=false;this.checked=false;this.isConnected=true;this.events={}}
 append(...args){this.children.push(...args)}
 appendChild(a){this.append(a);return a}
 replaceChildren(...args){this.children=args}
 setAttribute(){}
 addEventListener(name,fn){this.events[name]=fn}
}
function setup({base='',grant=false,rows=[],all=false}={}){
 const root=new Element('root'),scheduled=[],store=new Map(),fetches=[],token='rk-count-'+'a'.repeat(64);
 if(grant)store.set('rekira-media-count-session-v031',JSON.stringify({base,token,expiresAt:new Date(Date.now()+3600000).toISOString()}));
 const sessionStorage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 const document={createElement:t=>new Element(t),createTextNode:s=>s,addEventListener(){},hidden:false};
 const window={REKIRA_MEDIA_WORKER:base,REKIRA_MEDIA_ALL_SECTORS:all,REKIRA_MEDIA_PILOT_SECTORS:['construccion'],addEventListener(){},removeEventListener(){},open(){throw Error('popup inesperado')}};
 const context={window,document,sessionStorage,URL,URLSearchParams,location:{origin:'https://central.example',hostname:'central.example'},crypto,setTimeout:f=>{scheduled.push(f);return scheduled.length},clearTimeout(){},setInterval(){},clearInterval(){},fetch:async(url,opt)=>{fetches.push([url,opt]);return Response.json({orders:rows})},alert(){},confirm(){throw Error('confirm inesperado')},console};
 vm.runInNewContext(script,context);
 const drain=async()=>{while(scheduled.length){await scheduled.shift()();await new Promise(r=>setImmediate(r));}};
 return {root,api:window.RekiraMedia,drain,fetches};
}
test('Desactivada: sin botones ni cambios de entrega ni campos extra',async()=>{
 const {api,root}=setup();api.addButton(root,'construccion','id');api.form(root,'construccion','central');assert.equal(root.children.length,0);
 let saved;await api.deliver('construccion','id',(...a)=>{saved=a});assert.deepEqual(saved,[null,null]);
});
test('El piloto no altera los demás sectores',async()=>{
 const {api,root}=setup({base:'https://worker.example'});assert.equal(api.availableFor('electricidad'),false);
 api.addButton(root,'electricidad','id');api.addButton(root,'electricidad','id','terminal');assert.equal(root.children.length,0);
 let saved;await api.deliver('electricidad','id',(...a)=>{saved=a});assert.deepEqual(saved,[null,null]);
});
test('Central: botón debajo del material solo si hay adjuntos, terminal nunca hace consultas',async()=>{
 const {api,root,drain,fetches}=setup({base:'https://worker.example',grant:true,rows:[{sector:'construccion',id:'con',count:2,reserved:0,history:0}]});
 api.addButton(root,'construccion','con');api.addButton(root,'construccion','sin');api.addButton(root,'construccion','historial','central',true);api.addButton(root,'construccion','terminal','terminal');
 assert.equal(root.children[0].hidden,true);assert.equal(root.children[1].hidden,true);
 await drain();
 assert.equal(root.children[0].hidden,false);assert.equal(root.children[0].textContent,'📎 Adjuntar foto o vídeo (2)');assert.equal(root.children[1].hidden,true);
 assert.equal(root.children[2].textContent,'📎 Adjuntar foto o vídeo');assert.equal(root.children[3].textContent,'📎 Adjuntar foto o vídeo');
 assert.ok(fetches.every(([,req])=>JSON.parse(req.body).orders.every(o=>o.id!=='terminal')));
 let saved;await api.deliver('construccion','sin',(...a)=>{saved=a});assert.deepEqual(saved,[null,null]);
});

test('R04: todos los sectores actuales y futuros, sin normalizar identidades',()=>{
 const {api,root}=setup({base:'https://worker.example',all:true});
 for(const sector of ['construccion','electricidad','electro-mecanico','FONTANERIA','gastos comunes','los del hierros','palets','pintura','pladur','toni','nuevo-sector']){
  assert.equal(api.availableFor(sector),true);const r=new Element('root');api.form(r,sector,'terminal');assert.equal(r.children[0].hidden,false);assert.equal(r.children[0].children[0].textContent,'📎 Adjuntar foto o vídeo');
 }
 for(const s of ['../otro','a/b','a%20b',' a','a  b',''])assert.equal(api.availableFor(s),false);
 api.form(root,'construccion','central');assert.equal(root.children[0].children.length,3);
});
