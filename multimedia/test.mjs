import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeHandler,makeOrderVerifier} from './worker.mjs';
import {page} from './page.mjs';
import vm from 'node:vm';
const sql=new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));sql.exec('CREATE TABLE media_sector_pins(sector TEXT PRIMARY KEY,marker TEXT,migrated INTEGER)');
class Statement {
 constructor(query,args=[]){this.query=query;this.args=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v)}
 bind(...args){return new Statement(this.query,args)}
 async first(){return sql.prepare(this.query).get(...this.args)||null}
 async all(){return {results:sql.prepare(this.query).all(...this.args)}}
 run(){return sql.prepare(this.query).run(...this.args)}
}
const MEDIA={prepare:q=>new Statement(q),async batch(stmts){sql.exec('BEGIN');try{const results=stmts.map(s=>s.run());sql.exec('COMMIT');return results}catch(e){sql.exec('ROLLBACK');throw e}}};
const central='central-test-key-123456789012345678901',a='terminal-a-test-key-123456789012345678',b='terminal-b-test-key-123456789012345678';
const sha=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
const env={MEDIA,MEDIA_KEYS_JSON:JSON.stringify({[await sha(central)]:{role:'central',actor:'Central test'},[await sha(a)]:{role:'terminal',actor:'Operario A',sector:'a'},[await sha(b)]:{role:'terminal',actor:'Operario B',sector:'b'}})};
const state={orderA:{state:'pendiente'},orderB:{state:'pendiente'}};const verify=async(_env,sector,id)=>{if(!({orderA:'a',orderB:'b'}[id]===sector))throw Error('No matching order');return state[id]};
const handle=makeHandler({verify});
const origin='https://test.example',path='/api/orders/a/orderA';
const request=(key,route=path,method='GET',body,headers={})=>handle(new Request(origin+route,{method,headers:{...(key?{Authorization:'Bearer '+key}:{}),...headers},...(body?{body}:{})}),env);
const CHUNK=524288;
const send=async(key,id,bytes,route=path,type='image/jpeg')=>{
 const destination=route+'/'+id;
 const initial=await request(key,destination,'POST',JSON.stringify({name:'prueba.jpg',mime:type,bytes:bytes.length}),{'Content-Type':'application/json'});
 if(!initial.ok)return initial;
 for(let offset=0;offset<bytes.length;offset+=CHUNK){const r=await request(key,destination+'/'+(offset/CHUNK),'PUT',bytes.slice(offset,offset+CHUNK));if(!r.ok)return r}
 const final=await request(key,destination,'PATCH');
 return final.ok?initial:final;
};
const retrieve=async(key,id,bytes,route=path)=>{
 const out=new Uint8Array(bytes);
 for(let offset=0;offset<bytes;offset+=CHUNK){const r=await request(key,route+'/'+id+'/'+(offset/CHUNK));assert.equal(r.status,200);out.set(new Uint8Array(await r.arrayBuffer()),offset)}
 return out;
};
const photo=new Uint8Array(900000);photo.set([255,216,255,1,2,3]);photo[photo.length-1]=42;
const video=new Uint8Array(20*1024*1024);video.set([0,0,0,24,102,116,121,112,105,115,111,109]);video[video.length-1]=59;
const id=crypto.randomUUID(),id2=crypto.randomUUID();
test('HTML del Worker y CSP',async()=>{new vm.Script(page('nonce').match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]);const r=await request(null,'/');assert.equal(r.status,200);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/)});
test('Autorización: sin clave, origen externo, sector ajeno',async()=>{assert.equal((await request(null)).status,401);assert.equal((await request('incorrecta')).status,401);assert.equal((await request(central,path,'GET',null,{Origin:'https://otro.example'})).status,403);assert.equal((await send(b,id,photo)).status,403)});
test('Terminal adjunta foto con reintento sin duplicación',async()=>{assert.equal((await send(a,id,photo)).status,201);assert.equal((await send(a,id,photo)).status,200);assert.equal(sql.prepare('SELECT count(*) n FROM media').get().n,1);assert.equal(sql.prepare('SELECT count(*) n FROM media_chunks').get().n,2)});
test('Terminal no lista, reproduce ni elimina, ni sus propios archivos',async()=>{for(const key of [a,b]){assert.equal((await request(key)).status,403);assert.equal((await request(key,path+'/'+id+'/0')).status,403);assert.equal((await request(key,path+'/'+id,'DELETE')).status,403)}});
test('Central lista, descarga íntegra y conserva historial tras borrar',async()=>{const r=await request(central);const {files}=await r.json();assert.equal(files.length,1);assert.equal(files[0].actor,'Operario A');assert.deepEqual(await retrieve(central,id,photo.length),photo);assert.equal((await request(central,path+'/'+id,'DELETE')).status,200);assert.equal((await request(central,path+'/'+id+'/0')).status,404);assert.equal(sql.prepare('SELECT count(*) n FROM media_chunks').get().n,0);const hist=(await(await request(central)).json()).files[0];assert.equal(hist.deleted_by,'Central test');assert.ok(hist.deleted_at);assert.equal((await send(a,id,photo)).status,409)});
test('Central adjunta vídeo fragmentado de 20 MB y lo recupera íntegro',async()=>{assert.equal((await send(central,id2,video,path,'video/mp4')).status,201);assert.equal(sql.prepare('SELECT count(*) n FROM media_chunks').get().n,40);assert.deepEqual(await retrieve(central,id2,video.length),video)});
test('Tipo, tamaño, pedido inexistente y sector impostor',async()=>{assert.equal((await send(a,crypto.randomUUID(),photo,path,'text/html')).status,415);const bad=crypto.randomUUID();assert.equal((await send(a,bad,new Uint8Array(6))).status,415);assert.equal((await request(central,path+'/'+bad,'DELETE')).status,200);assert.equal((await send(a,crypto.randomUUID(),new Uint8Array(6*1024*1024))).status,413);assert.notEqual((await send(a,crypto.randomUUID(),photo,'/api/orders/a/orderB')).status,201);assert.equal((await request(central,'/api/orders/b/orderB/'+id2+'/0')).status,404)});
test('Cuota por pedido impide más de 8 activos y no crea fragmentos huérfanos',async()=>{for(let i=0;i<7;i++)assert.equal((await send(a,crypto.randomUUID(),photo)).status,201);assert.equal((await send(a,crypto.randomUUID(),photo)).status,409);assert.equal(sql.prepare('SELECT count(*) n FROM media WHERE deleted_at IS NULL').get().n,8);assert.equal(sql.prepare('SELECT count(*) n FROM media_chunks').get().n,54)});
test('Cuota global 128 MiB limita nuevos archivos',async()=>{for(let i=0;i<5;i++){const r=await send(b,crypto.randomUUID(),video,'/api/orders/b/orderB','video/mp4');assert.equal(r.status,201)}const r=await send(b,crypto.randomUUID(),video,'/api/orders/b/orderB','video/mp4');assert.equal(r.status,409)});

test('Una carga incompleta no se publica; no permite fragmentos de otra identidad',async()=>{const orphan=crypto.randomUUID(),route='/api/orders/b/orderB/'+orphan;const created=await request(b,route,'POST',JSON.stringify({name:'pendiente.jpg',mime:'image/jpeg',bytes:photo.length}),{'Content-Type':'application/json'});assert.equal(created.status,201);assert.equal((await request(b,route,'PATCH')).status,409);assert.equal((await request(a,route+'/0','PUT',photo.slice(0,CHUNK))).status,403);assert.equal((await request(central,route+'/0','PUT',photo.slice(0,CHUNK))).status,404);assert.equal((await request(central,route+'/0')).status,404);assert.equal((await(await request(central,'/api/orders/b/orderB')).json()).files.some(x=>x.id===orphan),false);assert.equal((await request(central,route,'DELETE')).status,200)});

test('Entrega: Central puede consultar cantidad; terminal no',async()=>{const r=await request(central,path+'?action=archive');assert.equal(r.status,200);assert.equal((await r.json()).count,8);assert.equal((await request(a,path+'?action=archive')).status,403)});
test('No elimina antes de confirmar entrega ni con operación equivocada',async()=>{const operation=crypto.randomUUID();const payload=JSON.stringify({decision:'delete',operation});assert.equal((await request(central,path+'?action=archive','POST',payload)).status,409);state.orderA={state:'entregado',decision:'keep',operation};assert.equal((await request(central,path+'?action=archive','POST',payload)).status,409);assert.equal((await request(a,path+'?action=archive','POST',payload)).status,403);assert.equal(sql.prepare("SELECT count(*) n FROM media WHERE order_id='orderA' AND deleted_at IS NULL").get().n,8)});
test('Conservar al entregar mantiene todos los archivos y rechaza nuevas cargas',async()=>{const operation=crypto.randomUUID();state.orderA={state:'entregado',decision:'keep',operation};const res=await request(central,path+'?action=archive','POST',JSON.stringify({decision:'keep',operation}));assert.equal(res.status,200);assert.equal((await res.json()).remaining,8);assert.deepEqual(await retrieve(central,id2,video.length),video);assert.equal((await send(a,crypto.randomUUID(),photo)).status,409)});
test('Eliminar al entregar libera los fragmentos y conserva historial, sin afectar a otros pedidos',async()=>{const operation=crypto.randomUUID();state.orderA={state:'entregado',decision:'delete',operation};const payload=JSON.stringify({decision:'delete',operation});const otherBefore=sql.prepare("SELECT count(*) n FROM media_chunks WHERE media_id IN(SELECT id FROM media WHERE order_id='orderB')").get().n;const r=await request(central,path+'?action=archive','POST',payload);assert.equal(r.status,200);assert.equal((await r.json()).remaining,0);assert.equal(sql.prepare("SELECT count(*) n FROM media_chunks WHERE media_id IN(SELECT id FROM media WHERE order_id='orderA')").get().n,0);assert.equal(sql.prepare("SELECT count(*) n FROM media_chunks WHERE media_id IN(SELECT id FROM media WHERE order_id='orderB')").get().n,otherBefore);const hist=(await(await request(central)).json()).files;assert.ok(hist.every(f=>f.deleted_at));assert.ok(hist.some(f=>f.deleted_by==='Entrega: Central test'));assert.equal((await request(central,path+'?action=archive','POST',payload)).status,200)});

test('R03: verificación real construye solo GET limitado al proyecto y campos autorizados',async()=>{
 const expected='projects/compras-mantenimiento-app/databases/(default)/documents/pedidos/orderA';
 let calls=0;
 const verifier=makeOrderVerifier(async (url,options)=>{
  calls++;const u=new URL(url);
  assert.equal(u.origin,'https://firestore.googleapis.com');
  assert.equal(u.pathname,'/v1/'+expected);
  assert.deepEqual(u.searchParams.getAll('mask.fieldPaths'),['sector','estado','mediaArchiveDecision','mediaArchiveOperation']);
  assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
  assert.equal(options.headers.Authorization,undefined);assert.equal(options.body,undefined);
  return Response.json({name:expected,fields:{sector:{stringValue:'a'},estado:{stringValue:'pendiente'}}});
 });
 assert.deepEqual(await verifier({FIRESTORE_READ_MODE:'existing-client-rules'},'a','orderA'),{state:'pendiente',decision:'',operation:''});
 await assert.rejects(verifier({},'a','orderA'),/no habilitada/);
 await assert.rejects(verifier({FIRESTORE_READ_MODE:'existing-client-rules'},'a','../otro'),/no válido/);
 assert.equal(calls,1);
});
test('R03: 401/403/429/500 y pedido inexistente cierran el acceso sin fallback',async()=>{
 for(const status of [401,403,429,500,404]){
  let count=0; const verifier=makeOrderVerifier(async()=>{count++;return new Response('',{status})});
  await assert.rejects(verifier({FIRESTORE_READ_MODE:'existing-client-rules'},'a','orderA'),e=>e.status===(status===404?404:503));
  assert.equal(count,1);
 }
});
test('R03: respuesta ajena o estado inválido nunca autoriza la vinculación',async()=>{
 const name='projects/compras-mantenimiento-app/databases/(default)/documents/pedidos/orderA';
 for(const [doc,code] of [
  [{name:name+'B',fields:{sector:{stringValue:'a'},estado:{stringValue:'pendiente'}}},403],
  [{name,fields:{sector:{stringValue:'b'},estado:{stringValue:'pendiente'}}},403],
  [{name,fields:{sector:{stringValue:'a'}}},409]
 ]){
  const verify=makeOrderVerifier(async()=>Response.json(doc));
  await assert.rejects(verify({FIRESTORE_READ_MODE:'existing-client-rules'},'a','orderA'),e=>e.status===code);
 }
});
test('R03: el vínculo histórico no puede reasignarse a otro sector ni tras eliminar',async()=>{
 const isolated=makeHandler({verify:async()=>({state:'pendiente'})});
 const res=await isolated(new Request(origin+'/api/orders/b/orderA/'+crypto.randomUUID(),{method:'POST',headers:{Authorization:'Bearer '+b},body:JSON.stringify({name:'intento.jpg',mime:'image/jpeg',bytes:6})}),env);
 assert.equal(res.status,409);
 assert.match((await res.json()).error,/otro sector/);
});
test('R03: una entrega durante una carga impide publicarla al finalizar',async()=>{
 const route='/api/orders/b/orderB/'+crypto.randomUUID();
 state.orderB={state:'pendiente'};
 assert.equal((await request(b,route,'POST',JSON.stringify({name:'tarde.jpg',mime:'image/jpeg',bytes:6}))).status,201);
 assert.equal((await request(b,route+'/0','PUT',new Uint8Array([255,216,255,1,2,3]))).status,200);
 state.orderB={state:'entregado'};
 assert.equal((await request(b,route,'PATCH')).status,409);
 assert.equal((await request(central,route+'/0')).status,404);
 assert.equal((await request(central,route,'DELETE')).status,200);
});

test('R03.1 alta de un solo uso, rol/sector correctos, secreto no almacenado en claro',async()=>{
 const code='rk-enroll-'+ 'a'.repeat(64),digest=await sha(code);
 sql.prepare('INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,?,?,?,?)').run(digest,'terminal','a','Dispositivo piloto terminal',new Date(Date.now()+3600000).toISOString());
 const body=(mode,sector)=>JSON.stringify({code,mode,sector});
 assert.equal((await request(null,'/api/enroll','POST',body('terminal','b'))).status,401);
 assert.equal((await request(null,'/api/enroll','POST',body('central','a'))).status,401);
 const issued=await request(null,'/api/enroll','POST',body('terminal','a'));
 assert.equal(issued.status,200);const {token}=await issued.json();assert.match(token,/^rk-device-[a-f0-9]{64}$/);
 assert.equal((await request(null,'/api/enroll','POST',body('terminal','a'))).status,401);
 const device=sql.prepare('SELECT * FROM media_devices WHERE token_hash=?').get(await sha(token));assert.ok(device);assert.equal(device.actor,'Dispositivo piloto terminal');assert.notEqual(device.token_hash,token);
 assert.equal((await request(token,'/api/session')).status,200);
 assert.equal((await request(token,path)).status,403);
 assert.equal((await request(token,'/api/metadata-session','POST')).status,403);
 sql.prepare('UPDATE media_devices SET revoked_at=? WHERE id=?').run(new Date().toISOString(),device.id);
 assert.equal((await request(token,'/api/session')).status,401);
});
test('R03.1 códigos caducados y orígenes ajenos no activan dispositivo',async()=>{
 const code='rk-enroll-'+ 'b'.repeat(64);
 sql.prepare('INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,?,?,?,?)').run(await sha(code),'central',null,'Central caducada',new Date(Date.now()-1000).toISOString());
 assert.equal((await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'central'}))).status,401);
 assert.equal((await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'central'}),{Origin:'https://otro.example'})).status,403);
});
test('R03.1 recuento privado por lotes: solo Central, sin contenido ni autorización de descarga',async()=>{
 const code='rk-enroll-'+ 'c'.repeat(64);
 sql.prepare('INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,?,?,?,?)').run(await sha(code),'central',null,'Central piloto','2099-01-01T00:00:00.000Z');
 const issued=await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'central'}));assert.equal(issued.status,200);
 const {token}=await issued.json(),owner=await sha(token);
 env.CENTRAL_ORIGIN='https://central.example';
 const route='/api/metadata',body=JSON.stringify({orders:[{sector:'a',id:'orderA'},{sector:'b',id:'orderB'},{sector:'a',id:'noexiste'}]});
 assert.equal((await request(a,'/api/metadata-session','POST')).status,403);
 const grant=await request(token,'/api/metadata-session','POST');assert.equal(grant.status,200);const g=await grant.json();assert.match(g.token,/^rk-count-[a-f0-9]{64}$/);
 assert.equal((await request(g.token,'/api/session')).status,401);
 assert.equal((await request(g.token,path)).status,401);
 assert.equal((await request(g.token,path+'/'+id2+'/0')).status,401);
 assert.equal((await request(g.token,path+'/'+id2,'DELETE')).status,401);
 assert.equal((await request(token,route,'POST',body,{Origin:env.CENTRAL_ORIGIN})).status,401);
 assert.equal((await request(g.token,route,'POST',body,{Origin:'https://otro.example'})).status,403);
 const preflight=await request(null,route,'OPTIONS',null,{Origin:env.CENTRAL_ORIGIN});assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),env.CENTRAL_ORIGIN);
 const r=await request(g.token,route,'POST',body,{Origin:env.CENTRAL_ORIGIN});assert.equal(r.status,200);assert.equal(r.headers.get('access-control-allow-origin'),env.CENTRAL_ORIGIN);
 const rows=(await r.json()).orders;assert.equal(rows.length,2);
 for(const row of rows){assert.deepEqual(Object.keys(row).sort(),['count','history','id','reserved','sector']);assert.equal(row.count,sql.prepare('SELECT count(*) n FROM media WHERE sector=? AND order_id=? AND ready=1 AND deleted_at IS NULL').get(row.sector,row.id).n)}
 sql.prepare('UPDATE media_devices SET revoked_at=? WHERE token_hash=?').run(new Date().toISOString(),owner);
 assert.equal((await request(g.token,route,'POST',body,{Origin:env.CENTRAL_ORIGIN})).status,401);
});
test('R03.1 recuento de sesión caducado o sin origen autorizado no expone metadatos',async()=>{
 env.CENTRAL_ORIGIN='https://central.example';
 const g=await(await request(central,'/api/metadata-session','POST')).json();
 sql.prepare('UPDATE media_metadata_sessions SET expires_at=? WHERE token_hash=?').run(new Date(Date.now()-10000).toISOString(),await sha(g.token));
 const body=JSON.stringify({orders:[{sector:'a',id:'orderA'}]});
 assert.equal((await request(g.token,'/api/metadata','POST',body,{Origin:env.CENTRAL_ORIGIN})).status,401);
 assert.equal((await request(g.token,'/api/metadata','POST',body)).status,403);
});

test('R04 sector con espacios: autorización exacta, URL codificada y aislamiento',async()=>{
 const sector='los del hierros',code='rk-enroll-'+'9'.repeat(64),actor='Terminal hierros';
 sql.prepare('INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,?,?,?,?)').run(await sha(code),'terminal',sector,actor,'2099-01-01T00:00:00Z');
 const enrollment=await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'terminal',sector}));
 assert.equal(enrollment.status,200);const {token}=await enrollment.json();
 assert.equal((await request(token,'/api/session')).status,200);
 const isolated=makeHandler({verify:async(_e,s,id)=>{assert.equal(s,sector);assert.equal(id,'orderSpecial');return {state:'pendiente'}}});
 const id=crypto.randomUUID(),route='/api/orders/'+encodeURIComponent(sector)+'/orderSpecial/'+id;
 const upload=(path)=>isolated(new Request(origin+path,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({name:'foto.jpg',mime:'image/jpeg',bytes:6})}),env);
 const res=await upload(route);
 // El límite global de pruebas anteriores puede estar lleno; no debe rechazar el sector.
 assert.ok(res.status===201||res.status===409);assert.doesNotMatch((await res.json()).error||'',/sector|Ruta/);
 assert.equal((await upload('/api/orders/LOS%20DEL%20HIERROS/orderSpecial/'+id)).status,403);
 assert.equal((await upload('/api/orders/los%2Fdel%2Fhierros/orderSpecial/'+id)).status,404);
});

test('R06: alta Central temporal, independiente, de un solo uso, revocación y aislamiento',async()=>{
 const route='/api/central-devices',headers={Origin:origin,'Content-Type':'application/json'},body=JSON.stringify({name:'PC pruebas'});
 assert.equal((await request(null,route,'GET')).status,401);
 assert.equal((await request(a,route,'GET')).status,403);
 assert.equal((await request(a,route,'POST',body,headers)).status,403);
 assert.equal((await request(central,route,'POST',body,{Origin:'https://otro.example'})).status,403);
 assert.equal((await request(central,route,'POST',body)).status,403);
 const r=await request(central,route,'POST',body,headers);assert.equal(r.status,200);
 const {code,expiresAt}=await r.json();assert.match(code,/^rk-enroll-[a-f0-9]{64}$/);assert.ok(Date.parse(expiresAt)>Date.now()&&Date.parse(expiresAt)<=Date.now()+600000);
 assert.ok(sql.prepare('SELECT code_hash FROM media_enrollments WHERE code_hash=?').get(await sha(code)));assert.equal(sql.prepare('SELECT code_hash FROM media_enrollments WHERE code_hash=?').get(code),undefined);
 assert.equal((await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'terminal',sector:'a'}))).status,401);
 const issued=await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'central'}));assert.equal(issued.status,200);
 const {token}=await issued.json();assert.equal((await request(null,'/api/enroll','POST',JSON.stringify({code,mode:'central'}))).status,401);
 const list=(await(await request(token,route)).json()).devices;const d=list.find(x=>x.current);assert.equal(d.actor,'PC pruebas');assert.ok(!('token_hash' in d));assert.equal(list.filter(x=>x.current).length,1);
 assert.equal((await request(token,route+'/'+d.id,'DELETE',null,headers)).status,409);
 const grant=(await(await request(token,'/api/metadata-session','POST')).json()).token;
 assert.equal((await request(a,route+'/'+d.id,'DELETE',null,headers)).status,403);
 assert.equal((await request(central,route+'/'+d.id,'DELETE',null,headers)).status,200);
 assert.equal((await request(token,'/api/session')).status,401);
 assert.equal((await request(grant,'/api/metadata','POST',JSON.stringify({orders:[]}),{Origin:env.CENTRAL_ORIGIN})).status,401);
 assert.equal(sql.prepare('SELECT id FROM media_devices WHERE id=?').get(d.id),undefined);
 assert.equal((await request(central,'/api/session')).status,200);
});
