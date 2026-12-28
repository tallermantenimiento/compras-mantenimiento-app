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
const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
class Statement{constructor(q,args=[]){this.q=q;this.args=args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v)}bind(...args){return new Statement(this.q,args)}async first(){return db.prepare(this.q).get(...this.args)||null}async all(){return {results:db.prepare(this.q).all(...this.args)}}run(){return db.prepare(this.q).run(...this.args)}}
const media={prepare:q=>new Statement(q),async batch(statements){db.exec('BEGIN');try{const results=statements.map(x=>x.run());db.exec('COMMIT');return results}catch(e){db.exec('ROLLBACK');throw e}}};
const terminal='test-operator-0000000000000000000000',central='test-central-00000000000000000000000';
const hash=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
const env={MEDIA:media,MEDIA_KEYS_JSON:JSON.stringify({[await hash(terminal)]:{role:'terminal',sector:'taller',actor:'Operario prueba'},[await hash(central)]:{role:'central',actor:'Central prueba'}})};
const handle=makeHandler({verify:async(_e,sector,id)=>{assert.equal(sector,'taller');assert.equal(id,'order123')}});
const server=createServer(async(req,res)=>{try{
 const chunks=[];for await(const x of req)chunks.push(x);
 const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(','):v);
 const r=await handle(new Request('http://'+req.headers.host+req.url,{method:req.method,headers,...(chunks.length?{body:Buffer.concat(chunks)}:{})}),env);
 res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));
}catch(e){res.writeHead(500);res.end(String(e))}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const temp=mkdtempSync(join(tmpdir(),'rekira-browser-'));
const jpg=join(temp,'foto.jpg'),vid=join(temp,'video.mp4');
let browser;
try{
 execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=teal:s=320x240','-frames:v','1','-threads','1',jpg]);
 execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=320x240:r=24','-t','1','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',vid]);
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
 const context=await browser.newContext({acceptDownloads:true});
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const url=mode=>base+'/#sector=taller&pedido=order123&mode='+mode;
 await page.goto(url('terminal'));await page.locator('#key').fill(terminal);await page.locator('#enter').click();
 await page.locator('#upload').waitFor({state:'visible'});assert.equal(await page.locator('#central').isVisible(),false);
 await page.locator('#gallery').setInputFiles([jpg,vid]);await page.locator('#send').click();
 await page.waitForFunction(()=>document.getElementById('status').textContent.includes('enviados correctamente'));
 assert.equal(await page.locator('#central').isVisible(),false);assert.equal(await page.locator('#queue li').count(),0);
 await page.goto(url('central'));await page.reload();await page.locator('#key').fill(central);await page.locator('#enter').click();
 await page.locator('article').first().waitFor();assert.equal(await page.locator('article').count(),2);
 const photo=page.locator('article').filter({hasText:'foto.jpg'});await photo.getByRole('button',{name:'Ver / reproducir'}).click();await page.waitForFunction(()=>{const img=document.querySelector('article img');return img?.complete&&img.naturalWidth===320});
 const video=page.locator('article').filter({hasText:'video.mp4'});await video.getByRole('button',{name:'Ver / reproducir'}).click();await page.waitForFunction(()=>{const v=document.querySelector('article video');return v?.readyState>=2&&v.videoWidth===320});
 await video.locator('video').evaluate(v=>v.play());await page.waitForFunction(()=>document.querySelector('video')?.currentTime>0);
 const download=page.waitForEvent('download');await photo.getByRole('button',{name:'Descargar'}).click();const file=await download;assert.equal(file.suggestedFilename(),'foto.jpg');assert.deepEqual(readFileSync(await file.path()),readFileSync(jpg));
 await page.locator('#gallery').setInputFiles(jpg);await page.locator('#send').click();await page.waitForFunction(()=>document.querySelectorAll('article').length===3);
 page.on('dialog',d=>d.accept());await video.getByRole('button',{name:'Eliminar'}).click();await page.waitForFunction(()=>document.body.textContent.includes('Eliminado por Central prueba'));
 assert.equal(await page.locator('article').filter({hasText:'video.mp4'}).getByRole('button',{name:'Descargar'}).count(),0);
 assert.equal(errors.length,0,errors.join('; '));
 console.log('PASS navegador Chromium: terminal sube foto y vídeo; Central consulta, reproduce vídeo real, descarga idéntica, adjunta y elimina conservando historial.');
}finally{await browser?.close();await new Promise(r=>server.close(r));rmSync(temp,{recursive:true,force:true})}
