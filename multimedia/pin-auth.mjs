// R05: credentials are never read from a public Firestore document to authorize media.
// This feature is deliberately disabled until a private credential migration is verified.
const enc=new TextEncoder(),hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,'0')).join('');
const random=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const decodeHex=s=>Uint8Array.from(s.match(/../g)||[],x=>parseInt(x,16));
const sectorOK=s=>typeof s==='string'&&s.length>0&&s.length<=120&&/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*$/.test(s);
const pinOK=s=>typeof s==='string'&&s.length>0&&s.length<=128&&s===s.trim();
export class PinError extends Error{constructor(status,message){super(message);this.status=status;}}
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
export function makeMarkerVerifier(fetcher=fetch){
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
export const verifyMarker=makeMarkerVerifier();
export async function stagePins(env,user,sectors){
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
export async function loginPin(env,input,ip,markerCheck=verifyMarker){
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
export async function pinIdentity(env,tokenHash){
 ready(env);
 const r=await env.MEDIA.prepare('SELECT s.sector FROM media_pin_sessions s JOIN media_sector_pins p ON p.sector=s.sector AND p.revision=s.revision AND p.enabled=1 WHERE s.token_hash=? AND s.expires_at>?').bind(tokenHash,new Date().toISOString()).first();
 requireThat(r,401,'Acceso del sector caducado o desactivado.');
 return {role:'terminal',sector:r.sector,actor:'Terminal '+r.sector,digest:tokenHash};
}
export async function changePin(env,user,{sector,pin,enabled},markerCheck=verifyMarker){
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

export async function legacyBlocked(env,sector,markerCheck=verifyMarker){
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
export async function recoverPins(env,user,sectors){
 requireThat(env.REKIRA_PIN_RECOVERY_ENABLED==='true'&&keyConfigured(env),403,'Recuperación privada deshabilitada.');
 requireThat(user?.role==='central',403,'Solo Central puede recuperar los códigos.');
 requireThat(Array.isArray(sectors)&&sectors.length>0&&sectors.length<=50&&sectors.every(sectorOK),400,'Sectores no válidos.');
 const material=await mac(env,['rollback-aes-v1']),key=await crypto.subtle.importKey('raw',decodeHex(material),'AES-GCM',false,['decrypt']),rows=[];
 for(const sector of sectors){const row=await env.MEDIA.prepare('SELECT rollback_cipher,marker,enabled FROM media_sector_pins WHERE sector=?').bind(sector).first();requireThat(row,404,'Sector no recuperable.');
 const [iv,cipher]=row.rollback_cipher.split('.');const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:decodeHex(iv),additionalData:enc.encode(sector)},key,decodeHex(cipher));
 rows.push({sector,marker:row.marker,pin:new TextDecoder().decode(bytes),enabled:!!row.enabled});}
 return {sectors:rows};
}
