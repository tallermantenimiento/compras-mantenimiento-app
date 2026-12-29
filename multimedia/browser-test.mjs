/* Local browser smoke test; no traffic to Firebase or Cloudflare. Requires Node 24, Chromium, Playwright, ffmpeg. */
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {makeHandler} from './worker.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));db.exec(readFileSync(new URL('./pin-schema.sql',import.meta.url),'utf8'));
class Statement{constructor(q,args=[]){this.q=q;this.args=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v)}bind(...args){return new Statement(this.q,args)}async first(){return db.prepare(this.q).get(...this.args)||null}async all(){return {results:db.prepare(this.q).all(...this.args)}}run(){return db.prepare(this.q).run(...this.args)}}
const media={prepare:q=>new Statement(q),async batch(statements){db.exec('BEGIN');try{const results=statements.map(x=>x.run());db.exec('COMMIT');return results}catch(e){db.exec('ROLLBACK');throw e}}};
const terminal='rk-enroll-'+ 'a'.repeat(64),central='rk-enroll-'+ 'b'.repeat(64);
const hash=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
const env={MEDIA:media,REKIRA_PIN_AUTH_ENABLED:'true',REKIRA_PIN_SECRET:'c'.repeat(64)};let markerActive=false;
for(const [code,role,sector,actor] of [[terminal,'terminal','taller','Operario prueba'],[central,'central',null,'Central prueba']]){
 db.prepare('INSERT INTO media_enrollments(code_hash,role,sector,actor,expires_at) VALUES(?,?,?,?,?)').run(await hash(code),role,sector,actor,'2099-01-01T00:00:00.000Z');
}
const handle=makeHandler({markerCheck:async()=>markerActive,verify:async(_e,sector,id)=>{assert.equal(sector,'taller');assert.equal(id,'order123')}});
const server=createServer(async(req,res)=>{try{
 const chunks=[];for await(const x of req)chunks.push(x);
 const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(','):v);
 const r=await handle(new Request('http://'+req.headers.host+req.url,{method:req.method,headers,...(chunks.length?{body:Buffer.concat(chunks)}:{})}),env);
 res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));
}catch(e){res.writeHead(500);res.end(String(e))}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const frontendCode=readFileSync(new URL('../rekira-media.js',import.meta.url),'utf8');
const frontend=createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><meta charset="utf-8"><div id="form"></div><button id="save">Guardar central</button><div id="terminalform"></div><button id="saveTerminal">Guardar terminal</button><button id="migrate">Migrar</button><button id="disable">Desactivar</button><div id="migration"></div><table><tr><td id="with">Pedido de prueba</td></tr><tr><td id="empty">Pedido sin adjuntos</td></tr></table><script>window.REKIRA_MEDIA_WORKER='+JSON.stringify(base)+';window.REKIRA_MEDIA_PILOT_SECTORS=["taller"];</script><script>'+frontendCode+'</script><script>const f=RekiraMedia.form(document.getElementById("form"),"taller","central"),t=RekiraMedia.form(document.getElementById("terminalform"),"taller","terminal");function save(form,mode){const files=form.files,w=RekiraMedia.prepare(form.checked,"taller");form.reset();RekiraMedia.open("taller","order123",mode,w,form.status,files)}document.getElementById("save").onclick=()=>save(f,"central");document.getElementById("saveTerminal").onclick=()=>save(t,"terminal");document.getElementById("migrate").onclick=()=>RekiraMedia.adminPin("stage",{sectors:[{sector:"taller",pin:"pin-prueba"}]},async result=>{document.getElementById("migration").textContent=result.sectors[0].marker}).catch(e=>{document.getElementById("migration").textContent=e.message});document.getElementById("disable").onclick=()=>RekiraMedia.adminPin("change",{sector:"taller",enabled:false}).then(()=>document.getElementById("migration").textContent="Disabled").catch(e=>document.getElementById("migration").textContent=e.message);RekiraMedia.addButton(document.getElementById("with"),"taller","order123");RekiraMedia.addButton(document.getElementById("empty"),"taller","empty");</script>')});
await new Promise(r=>frontend.listen(0,'127.0.0.1',r));env.CENTRAL_ORIGIN='http://127.0.0.1:'+frontend.address().port;
const temp=mkdtempSync(join(tmpdir(),'rekira-browser-'));
const jpg=join(temp,'foto.jpg'),vid=join(temp,'video.mp4');
let browser;
try{
 execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=teal:s=320x240','-frames:v','1','-threads','1',jpg]);
 execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=320x240:r=24','-t','1','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',vid]);
 browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
 const context=await browser.newContext({acceptDownloads:true});
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const url=mode=>base+'/#sector=taller&pedido=order123&mode='+mode;
 await page.goto(url('terminal'));await page.locator('#key').fill(terminal);await page.locator('#remember').check();await page.locator('#enter').click();
 await page.locator('#upload').waitFor({state:'visible'});assert.equal(await page.locator('#central').isVisible(),false);
 await page.locator('#gallery').setInputFiles([jpg,vid]);await page.locator('#send').click();
 await page.waitForFunction(()=>document.getElementById('status').textContent.includes('enviados correctamente'));
 assert.equal(await page.locator('#central').isVisible(),false);assert.equal(await page.locator('#queue li').count(),0);
 await page.goto(url('central'));await page.reload();await page.locator('#key').fill(central);await page.locator('#remember').check();await page.locator('#enter').click();
 await page.locator('article').first().waitFor();assert.equal(await page.locator('article').count(),2);
 const photo=page.locator('article').filter({hasText:'foto.jpg'});await photo.getByRole('button',{name:'Ver / reproducir'}).click();await page.waitForFunction(()=>{const img=document.querySelector('article img');return img?.complete&&img.naturalWidth===320});
 const video=page.locator('article').filter({hasText:'video.mp4'});await video.getByRole('button',{name:'Ver / reproducir'}).click();await page.waitForFunction(()=>{const v=document.querySelector('article video');return v?.readyState>=2&&v.videoWidth===320});
 await video.locator('video').evaluate(v=>v.play());await page.waitForFunction(()=>document.querySelector('video')?.currentTime>0);
 const download=page.waitForEvent('download');await photo.getByRole('button',{name:'Descargar'}).click();const file=await download;assert.equal(file.suggestedFilename(),'foto.jpg');assert.deepEqual(readFileSync(await file.path()),readFileSync(jpg));
 await page.locator('#gallery').setInputFiles(jpg);await page.locator('#send').click();await page.waitForFunction(()=>document.querySelectorAll('article').length===3);
 page.on('dialog',d=>d.accept());await video.getByRole('button',{name:'Eliminar'}).click();await page.waitForFunction(()=>document.body.textContent.includes('Eliminado por Central prueba'));
 assert.equal(await page.locator('article').filter({hasText:'video.mp4'}).getByRole('button',{name:'Descargar'}).count(),0);
 // Abrir el listado simulado desde un origen distinto, sin volver a introducir el código.
 const listing=await context.newPage();listing.on('pageerror',e=>errors.push(e.message));await listing.goto(env.CENTRAL_ORIGIN);
 assert.equal(await listing.locator('#with button').isVisible(),true);assert.equal(await listing.locator('#empty button').isVisible(),true);
 const popupPromise=listing.waitForEvent('popup');await listing.locator('#with button').click();const popup=await popupPromise;
 await listing.waitForFunction(()=>document.querySelector('#with button').textContent.includes('(2)'));assert.equal(await listing.locator('#with button').textContent(),'📎 Adjuntar foto o vídeo (2)');assert.equal(await listing.locator('#empty button').isVisible(),false);
 assert.equal(await listing.getByRole('button',{name:'Conectar multimedia'}).count(),0);await popup.close();
 await listing.reload();await listing.locator('#with button').waitFor({state:'visible'});assert.equal(await listing.locator('#empty button').isVisible(),false);
 assert.equal(db.prepare('SELECT count(*) n FROM media_devices').get().n,2);
 // Nuevo flujo: seleccionar archivos en el formulario original y guardar; envío automático tras validar dispositivo.
 assert.equal(await listing.locator('#terminalform input').getAttribute('capture'),'environment');
 assert.equal(await listing.locator('#form input').getAttribute('capture'),null);
 for(const [form,saveButton] of [['#terminalform','#saveTerminal'],['#form','#save']]){
   const before=db.prepare('SELECT count(*) n FROM media WHERE ready=1 AND deleted_at IS NULL').get().n;
   await listing.locator(form+' input').setInputFiles(jpg);
   const p=listing.waitForEvent('popup');await listing.locator(saveButton).click();const transfer=await p;
   transfer.on('pageerror',e=>errors.push(e.message));
   await listing.waitForFunction(sel=>document.querySelector(sel+' [role=status]').textContent==='Adjunto enviado.',form);
   assert.equal(db.prepare('SELECT count(*) n FROM media WHERE ready=1 AND deleted_at IS NULL').get().n,before+1);
 }
 // R05: Central prepara el código antiguo sin pedir otro al operario.
 const adminPromise=listing.waitForEvent('popup');await listing.locator('#migrate').click();const admin=await adminPromise;admin.on('pageerror',e=>errors.push(e.message));
 await listing.waitForFunction(()=>document.querySelector('#migration').textContent.startsWith('rk-migrated-'));
 // Antes de la sustitución del código público, debe denegarse la sesión privada.
 const beforeMigration=await listing.evaluate(async()=>{try{await RekiraMedia.loginTerminal('taller','pin-prueba');return true}catch{return false}});assert.equal(beforeMigration,false);
 markerActive=true;
 await listing.evaluate(async()=>{localStorage.setItem('pwd_taller','pin-prueba');await RekiraMedia.loginTerminal('taller','pin-prueba')});
 const before=db.prepare('SELECT count(*) n FROM media WHERE ready=1 AND deleted_at IS NULL').get().n;
 await listing.locator('#terminalform input').setInputFiles(jpg);
 const privatePopup=listing.waitForEvent('popup');await listing.locator('#saveTerminal').click();const privatePage=await privatePopup;privatePage.on('pageerror',e=>errors.push(e.message));
 await listing.waitForFunction(()=>document.querySelector('#terminalform [role=status]').textContent==='Adjunto enviado.');
 assert.equal(db.prepare('SELECT count(*) n FROM media WHERE ready=1 AND deleted_at IS NULL').get().n,before+1);
 const disablePromise=listing.waitForEvent('popup');await listing.locator('#disable').click();await disablePromise;
 await listing.waitForFunction(()=>document.querySelector('#migration').textContent==='Disabled');
 const denied=await listing.evaluate(async()=>{try{await RekiraMedia.loginTerminal('taller','pin-prueba');return false}catch{return true}});assert.equal(denied,true);
 assert.equal(errors.length,0,errors.join('; '));
 console.log('PASS navegador Chromium: terminal sube foto y vídeo; Central consulta, reproduce vídeo real, descarga idéntica, adjunta y elimina conservando historial.');
}finally{await browser?.close();await new Promise(r=>server.close(r));await new Promise(r=>frontend.close(r));rmSync(temp,{recursive:true,force:true})}
