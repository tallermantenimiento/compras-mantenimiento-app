import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {stagePins,loginPin,pinIdentity,changePin,makeMarkerVerifier,recoverPins} from './pin-auth.mjs';
function setup(){
 const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('./pin-schema.sql',import.meta.url),'utf8'));
 class Statement{constructor(q,args=[]){this.q=q;this.args=args}bind(...args){return new Statement(this.q,args)}async first(){return db.prepare(this.q).get(...this.args)||null}run(){return db.prepare(this.q).run(...this.args)}}
 const MEDIA={prepare:q=>new Statement(q),async batch(stmts){db.exec('BEGIN');try{let rs=stmts.map(s=>s.run());db.exec('COMMIT');return rs}catch(e){db.exec('ROLLBACK');throw e}}};
 const env={MEDIA,REKIRA_PIN_AUTH_ENABLED:'true',REKIRA_PIN_SECRET:'a'.repeat(64),FIRESTORE_READ_MODE:'existing-client-rules'};
 return {env,db};
}
const central={role:'central'},terminal={role:'terminal'},yes=async()=>true,no=async()=>false,sha=async x=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(x))).toString('hex');
const sectors=['fontaneria','construccion','electricidad','electro-mecanico','gastos-comunes','los-del-hierros','palets','pintura','pladur','toni'];
test('Todos los sectores: alta privada del PIN existente, identidad limitada al sector y revocación',async()=>{
 const {env,db}=setup(),all=sectors.map((sector,i)=>({sector,pin:'prueba'+i}));
 const staged=await stagePins(env,central,all);
 assert.equal(staged.sectors.length,10);
 for(const [i,{sector,pin}] of all.entries()){
  const row=db.prepare('SELECT * FROM media_sector_pins WHERE sector=?').get(sector);
  assert.notEqual(row.digest,pin);assert.ok(!row.rollback_cipher.includes(pin));assert.ok(!JSON.stringify(staged).includes(pin));
  const result=await loginPin(env,{sector,pin},'ip-test',yes);assert.equal(result.role,'terminal');assert.equal(result.sector,sector);
  const identity=await pinIdentity(env,await sha(result.token));assert.equal(identity.sector,sector);assert.equal(identity.role,'terminal');
  await changePin(env,central,{sector,pin:'nuevo'+i,enabled:true},yes);
  await assert.rejects(pinIdentity(env,await sha(result.token)),e=>e.status===401);
  await assert.rejects(loginPin(env,{sector,pin},'ip-test',yes),e=>e.status===401);
  const fresh=await loginPin(env,{sector,pin:'nuevo'+i},'ip-test',yes);
  await changePin(env,central,{sector,enabled:false},yes);
  await assert.rejects(pinIdentity(env,await sha(fresh.token)),e=>e.status===401);
  await assert.rejects(loginPin(env,{sector,pin:'nuevo'+i},'ip-test',yes),e=>e.status===401);
 }
});
test('No se activa con código público, migración ausente ni sin secreto privado',async()=>{
 const {env}=setup();await stagePins(env,central,[{sector:'a',pin:'1234'}]);
 await assert.rejects(loginPin(env,{sector:'a',pin:'1234'},'ip',no),e=>e.status===409);
 await assert.rejects(loginPin({...env,REKIRA_PIN_AUTH_ENABLED:'false'},{sector:'a',pin:'1234'},'ip',yes),e=>e.status===503);
 await assert.rejects(loginPin({...env,REKIRA_PIN_SECRET:''},{sector:'a',pin:'1234'},'ip',yes),e=>e.status===503);
});
test('Solo Central gestiona los códigos, sin sectores vacíos o duplicados',async()=>{
 const {env}=setup();
 await assert.rejects(stagePins(env,terminal,[{sector:'a',pin:'1234'}]),e=>e.status===403);
 await assert.rejects(stagePins(env,central,[{sector:'a',pin:''}]),e=>e.status===400);
 await assert.rejects(stagePins(env,central,[{sector:'a',pin:'1'},{sector:'a',pin:'2'}]),e=>e.status===400);
 await stagePins(env,central,[{sector:'a',pin:'1234'}]);
 await assert.rejects(stagePins(env,central,[{sector:'a',pin:'9999'}]),e=>e.status===409);
 await assert.rejects(changePin(env,terminal,{sector:'a',pin:'2222',enabled:true},yes),e=>e.status===403);
});
test('Limitación de intentos y rechazo de código de otro sector',async()=>{
 const {env}=setup();await stagePins(env,central,[{sector:'a',pin:'1234'},{sector:'b',pin:'2345'}]);
 for(let i=0;i<8;i++)await assert.rejects(loginPin(env,{sector:'b',pin:'1234'},'ip-test',yes),e=>e.status===401);
 await assert.rejects(loginPin(env,{sector:'b',pin:'2345'},'ip-test',yes),e=>e.status===429);
 const valid=await loginPin(env,{sector:'b',pin:'2345'},'otro-ip',yes);assert.equal(valid.sector,'b');
});
test('Verifica marcador exacto, no acepta datos viejos ni denegaciones Firebase',async()=>{
 const {env}=setup(),marker='rk-migrated-'+'b'.repeat(64),name='projects/compras-mantenimiento-app/databases/(default)/documents/sectores/a';
 for(const [pw,other,ok] of [['1234',marker,false],[marker,'x',false],[marker,marker,true]]){
  const check=makeMarkerVerifier(async(url,opt)=>{assert.equal(opt.method,'GET');assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,undefined);return Response.json({name,fields:{password:{stringValue:pw},rekiraPinMarker:{stringValue:other}}})});
  assert.equal(await check(env,'a',marker),ok);
 }
 const denied=makeMarkerVerifier(async()=>new Response('',{status:403}));assert.equal(await denied(env,'a',marker),false);
});

test('Respaldo cifrado recuperable solo por Central y con recuperación expresamente habilitada',async()=>{
 const {env}=setup();await stagePins(env,central,[{sector:'a',pin:'old-code'}]);
 await assert.rejects(recoverPins(env,central,['a']),e=>e.status===403);
 const recovery={...env,REKIRA_PIN_RECOVERY_ENABLED:'true'};
 await assert.rejects(recoverPins(recovery,terminal,['a']),e=>e.status===403);
 assert.equal((await recoverPins(recovery,central,['a'])).sectors[0].pin,'old-code');
 await changePin(env,central,{sector:'a',pin:'replacement',enabled:true},yes);
 assert.equal((await recoverPins(recovery,central,['a'])).sectors[0].pin,'replacement');
 await changePin(env,central,{sector:'a',enabled:false},yes);
 const disabled=(await recoverPins(recovery,central,['a'])).sectors[0];assert.equal(disabled.enabled,false);assert.notEqual(disabled.pin,'replacement');
});
