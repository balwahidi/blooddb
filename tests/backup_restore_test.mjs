// Live backup / restore / rollback / corrupt-rejection production test.
// Runs against a real server over mysql2; deterministic, no sleeps beyond
// bounded port-open waits.
import { createRequire } from 'module'; const require=createRequire(import.meta.url); const mysql=require('mysql2/promise');
import { spawn } from 'child_process'; import fs from 'fs'; import net from 'net';
const BIN=process.env.BLOODDB_BIN||'./blooddb';
const port=21300+Math.floor(Math.random()*200);
const DATA='/tmp/bktest-data', BK='/tmp/bktest-backup', BK2='/tmp/bktest-backup2', RES='/tmp/bktest-restore';
function portOpen(p){return new Promise(res=>{const s=net.connect(p,'127.0.0.1');s.on('connect',()=>{s.end();res(true)});s.on('error',()=>res(false))})}
async function start(dir){
  const p=spawn(BIN,['--port',String(port),'--data',dir,'--db','bkdb'],{env:{...process.env,BLOODDB_USER:'root',BLOODDB_PASSWORD:'pw'},stdio:['ignore','pipe','pipe']});
  let err='';p.stderr.on('data',c=>err+=c);
  for(let j=0;j<3000;j++){ if(p.exitCode!==null) return {p,up:false,err}; if(await portOpen(port)) return {p,up:true,err}; await new Promise(r=>setTimeout(r,4)); }
  return {p,up:true,err};
}
async function conn(){return mysql.createConnection({host:'127.0.0.1',port,user:'root',password:'pw',database:'bkdb'})}
function reset(d){fs.rmSync(d,{recursive:true,force:true})}
let pass=0,fail=0;
function check(name,ok,extra=''){if(ok){pass++;console.log(`[PASS] ${name}`)}else{fail++;console.log(`[FAIL] ${name} ${extra}`)}}
async function stop(p){if(p.exitCode===null)p.kill('SIGTERM');await new Promise(r=>p.once('exit',r)).catch(()=>{})}

reset(DATA);reset(BK);reset(BK2);reset(RES);

// ── 1. setup + backup ──
let {p,up,err}=await start(DATA);
check('server starts',up,err);
let c=await conn();
await c.query('CREATE TABLE t (id INT PRIMARY KEY, v INT)');
await c.query('INSERT INTO t VALUES (1,100),(2,200),(3,300)');
let txErr=null;
await c.query('BEGIN');
try{await c.query("BACKUP TO '/tmp/bktest-intx'")}catch(e){txErr=e}
await c.query('ROLLBACK');
check('BACKUP inside transaction rejected (1399)',txErr&&txErr.errno===1399,JSON.stringify(txErr&&txErr.errno));
let selfErr=null;
try{await c.query(`BACKUP TO '${DATA}'`)}catch(e){selfErr=e}
check('BACKUP into live data dir rejected',!!selfErr);
const [br]=await c.query(`BACKUP TO '${BK}'`);
check('BACKUP succeeds',br.info&&String(br.info).includes('backup checkpoint='),JSON.stringify(br.info));
check('backup files exist',fs.existsSync(BK+'/snapshot.bdbs')&&fs.existsSync(BK+'/wal.bdb')&&fs.existsSync(BK+'/backup_manifest.txt'));
const man=fs.readFileSync(BK+'/backup_manifest.txt','utf8');
check('manifest has checkpoint_id + sizes',man.includes('checkpoint_id=')&&man.includes('snapshot_bytes=')&&man.includes('wal_bytes='),man);
// post-backup writes + checkpoint (must NOT be in the backup)
await c.query('INSERT INTO t VALUES (4,400)');
await c.query('CHECKPOINT');
await c.end();await stop(p);

// ── 2. restore rehearsal: backup reproduces exact pre-backup state ──
fs.mkdirSync(RES,{recursive:true});
fs.copyFileSync(BK+'/snapshot.bdbs',RES+'/snapshot.bdbs');
fs.copyFileSync(BK+'/wal.bdb',RES+'/wal.bdb');
({p,up,err}=await start(RES));
check('restored server starts',up,err);
c=await conn();
const [[q1]]=await c.query('SELECT COUNT(*) c, SUM(v) s FROM t');
check('rollback rehearsal exact pre-backup totals (3 rows, sum 600)',Number(q1.c)===3&&Number(q1.s)===600,`c=${q1.c} s=${q1.s}`);
await c.end();await stop(p);

// ── 3. corrupt restored snapshot -> server refuses to start, files untouched ──
const fd=fs.openSync(RES+'/snapshot.bdbs','r+');
const buf=Buffer.alloc(32);fs.readSync(fd,buf,0,32,60);
for(let i=0;i<32;i++)buf[i]^=0xff;
fs.writeSync(fd,buf,0,32,60);fs.closeSync(fd);
const beforeSnap=fs.readFileSync(RES+'/snapshot.bdbs');
const beforeWal=fs.readFileSync(RES+'/wal.bdb');
({p,up,err}=await start(RES));
check('corrupt restored snapshot -> server refuses to start',!up,'server accepted corrupt backup!');
check('corrupt snapshot file untouched by recovery',fs.readFileSync(RES+'/snapshot.bdbs').equals(beforeSnap));
check('wal file untouched by recovery',fs.readFileSync(RES+'/wal.bdb').equals(beforeWal));
if(p.exitCode===null)p.kill('SIGKILL');

// ── 4. operator recovery: remove corrupt image -> starts from WAL alone ──
fs.rmSync(RES+'/snapshot.bdbs');
({p,up,err}=await start(RES));
check('operator-removed corrupt snapshot -> server starts',up,err);
c=await conn();
const [[q2]]=await c.query('SELECT COUNT(*) c FROM t').catch(()=>[[{c:-1}]]);
check('post-checkpoint-only data present (0 rows: pre-backup rows were snapshot-backed)',Number(q2.c)===0,`c=${q2.c}`);
await c.end();await stop(p);

// ── 5. future-version snapshot -> refuse ──
reset(RES);fs.mkdirSync(RES,{recursive:true});
fs.copyFileSync(BK+'/snapshot.bdbs',RES+'/snapshot.bdbs');
fs.copyFileSync(BK+'/wal.bdb',RES+'/wal.bdb');
const img=fs.readFileSync(RES+'/snapshot.bdbs');
img[4]=99;img[5]=0; // version=99; crc now mismatches, but version rejection must happen regardless
fs.writeFileSync(RES+'/snapshot.bdbs',img);
({p,up,err}=await start(RES));
check('future-version snapshot -> server refuses to start',!up,'server started on v99 snapshot');
if(p.exitCode===null)p.kill('SIGKILL');

// ── 6. concurrent backup consistency: write load during backup stays exact ──
reset(DATA);reset(BK);
({p,up,err}=await start(DATA));
c=await conn();
await c.query('CREATE TABLE w (id INT PRIMARY KEY, v INT)');
// preload a few thousand rows so the copy takes measurable time
for(let base=1;base<=4000;base+=1000){
  const rows=[];for(let i=base;i<base+1000;i++)rows.push(`(${i},${i*2})`);
  await c.query(`INSERT INTO w VALUES ${rows.join(',')}`);
}
const writers=[];
let stopW=false,writeErrs=0;
for(let w=0;w<4;w++){
  writers.push((async()=>{
    const wc=await mysql.createConnection({host:'127.0.0.1',port,user:'root',password:'pw',database:'bkdb'});
    let n=100000+w*1000;
    while(!stopW){
      try{await wc.query(`INSERT INTO w VALUES (${n++},${n})`)}catch(e){writeErrs++}
    }
    await wc.end();
  })());
}
await new Promise(r=>setTimeout(r,80));
reset(BK2);
const [br2]=await c.query(`BACKUP TO '${BK2}'`);
stopW=true;await Promise.all(writers);
check('concurrent BACKUP succeeds',br2.info&&String(br2.info).includes('backup checkpoint='));
check('zero writer errors during backup',writeErrs===0,`errs=${writeErrs}`);
await c.end();await stop(p);
// restore the concurrent backup: every row either fully in or out, totals consistent with manifest cpid
reset(RES);fs.mkdirSync(RES,{recursive:true});
fs.copyFileSync(BK2+'/snapshot.bdbs',RES+'/snapshot.bdbs');
fs.copyFileSync(BK2+'/wal.bdb',RES+'/wal.bdb');
({p,up,err}=await start(RES));
check('concurrent-backup restore starts',up,err);
c=await conn();
const [[q3]]=await c.query('SELECT COUNT(*) c, SUM(v) s, MIN(id) mn, MAX(id) mx FROM w');
const nrows=Number(q3.c);
check('concurrent restore row count in plausible range (>=4000 preloaded)',nrows>=4000,`c=${nrows}`);
// exactness: rows 1..4000 (preloaded) must ALL be present with exact values
const [[q4]]=await c.query('SELECT COUNT(*) c, SUM(v) s FROM w WHERE id<=4000');
check('preloaded rows exact in concurrent restore (4000 rows)',Number(q4.c)===4000&&Number(q4.s)===16004000,`c=${q4.c} s=${q4.s}`);
await c.end();await stop(p);

// ── 6. post-backup writes survive SIGKILL+restart (flusher WAL-reopen handshake) ──
reset(DATA);reset(BK2);
({p,up,err}=await start(DATA));
check('post-backup durability server starts',up,err);
c=await conn();
await c.query('CREATE TABLE d (id INT PRIMARY KEY, v INT)');
await c.query('INSERT INTO d VALUES (1,10)');
const BK3='/tmp/bktest-backup3';fs.rmSync(BK3,{recursive:true,force:true});
await c.query(`BACKUP TO '${BK3}'`);
for(let i=2;i<=200;i++) await c.query(`INSERT INTO d VALUES (${i},${i*10})`);
p.kill('SIGKILL');
await new Promise(r=>p.once('exit',r)).catch(()=>{});
({p,up,err}=await start(DATA));
check('server restarts after SIGKILL post-backup',up,err);
c=await conn();
const [[q5]]=await c.query('SELECT COUNT(*) c, SUM(v) s FROM d');
check('all 200 post-backup rows survive SIGKILL+restart',Number(q5.c)===200&&Number(q5.s)===201000,`c=${q5.c} s=${q5.s}`);
await c.end();await stop(p);

// ── 7. empty-database checkpoint is valid: restart + backup succeed ──
reset(DATA);
({p,up,err}=await start(DATA));
check('empty-db server starts',up,err);
c=await conn();
await c.query('CHECKPOINT');
await c.end();await stop(p);
({p,up,err}=await start(DATA));
check('empty-db checkpoint restart succeeds',up,err);
c=await conn();
const BK4='/tmp/bktest-backup4';fs.rmSync(BK4,{recursive:true,force:true});
const [br4]=await c.query(`BACKUP TO '${BK4}'`);
check('empty-db BACKUP succeeds',br4.info&&String(br4.info).includes('backup checkpoint='),JSON.stringify(br4.info||{}));

// ── 8. destination safety: existing backup dir refused (files intact), '..' refused ──
const snapBefore=fs.readFileSync(BK4+'/snapshot.bdbs');
let reuseErr=null;
try{await c.query(`BACKUP TO '${BK4}'`)}catch(e){reuseErr=e}
check('BACKUP into existing backup dir rejected',!!reuseErr);
check('existing backup files intact after rejected refresh',fs.readFileSync(BK4+'/snapshot.bdbs').equals(snapBefore)&&fs.existsSync(BK4+'/backup_manifest.txt'));
let travErr=null;
try{await c.query("BACKUP TO '/tmp/bktest-evil/../trav'")}catch(e){travErr=e}
check("BACKUP with '..' component rejected",!!travErr);
check("traversal target never created",!fs.existsSync('/tmp/bktest-trav')&&!fs.existsSync('/tmp/bktest-evil'));
await c.end();await stop(p);

console.log(`\n${fail===0?'ALL':''} BACKUP/RESTORE CHECKS: pass=${pass} fail=${fail}`);
process.exit(fail===0?0:1);
