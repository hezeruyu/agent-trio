import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstaller, hosts, clientSummary } from '../tools/setup.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

test('setup reports only expected client statuses, including desktop without agy',()=>{
  const rows=clientSummary({codex:{status:'ready',detail:'opaque detail'},zcode:{status:'check-catalog'},
    gemini:{desktop:true,status:'agy-missing',binary:'private path'}});
  assert.deepEqual(rows.map(row=>row.ready),[true,false,false]);
  assert.match(rows[1].line,/启用模型/);
  assert.match(rows[2].line,/官方 agy CLI/);
  assert.doesNotMatch(JSON.stringify(rows),/opaque|private path/);
  assert.ok(clientSummary({codex:{status:'__proto__'},zcode:{status:'cli-ready'}}).every(row=>!row.ready));
});

test('quick setup verifies a new home and leaves manual edits alone on repeat',t=>{
  const {home,status}=fixture(t);
  const run=(...args)=>spawnSync(process.execPath,[resolve(import.meta.dirname,'../tools/setup.mjs'),'quick',...args],
    {encoding:'utf8',windowsHide:true,env:{...process.env,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,
      APPDATA:home,AGENT_TRIO_CODEX_EXE:'missing',AGENT_TRIO_AGY_EXE:'missing',ZCODE_INSTALL_DIR:home}});
  const first=run();
  assert.equal(first.status,0,first.stderr);
  assert.match(first.stdout,/更新 3 处/);
  assert.match(first.stdout,/官方 agy CLI/);
  assert.equal(new Set(Object.keys(hosts).map(key=>status(key).version)).size,1);
  assert.match(run().stdout,/更新 0 处/);
  const edited=join(status('codex').target,'scripts','metrics.mjs');
  writeFileSync(edited,'// local change');
  assert.equal(run().status,1);
  assert.equal(run('--archive-local').status,1);
  assert.equal(readFileSync(edited,'utf8'),'// local change');
});

function copyBundle(from,to) {
  mkdirSync(join(to,'scripts'),{recursive:true});
  for (const name of ['SKILL.md',...readdirSync(join(from,'scripts')).map(n=>join('scripts',n))]) {
    writeFileSync(join(to,name),readFileSync(join(from,name)),{flag:'wx'});
  }
}
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'Trio 安装 测试 '));
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:4}));
  const bundle=join(home,'release');
  copyBundle(resolve(import.meta.dirname,'..'),bundle);
  return {home,bundle,...createInstaller({home,bundle})};
}
for (const key of Object.keys(hosts)) {
  test(key+' install once, upgrade, restore, uninstall and undo', t=>{
    const x=fixture(t);
    const clean=x.status(key);
    assert.equal(clean.state,'missing');
    assert.ok(!existsSync(clean.archive));
    const first=x.change(key,'install');
    assert.equal(first.state,'installed');
    assert.equal(first.backup,null);
    const old=x.status(key);
    assert.equal(old.version,x.bundleVersion());
    assert.equal(old.state,'installed');
    assert.deepEqual(readdirSync(old.root),['agent-trio']);
    assert.deepEqual(readdirSync(join(old.target,'scripts')).sort(),readdirSync(join(x.bundle,'scripts')).sort());
    assert.equal(x.change(key,'install').state,'unchanged');
    writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// next revision');
    const next=x.change(key,'install');
    assert.notEqual(old.version,x.status(key).version);
    assert.equal(x.status(key).backups[0],next.backup);
    assert.ok(existsSync(join(next.previous,'SKILL.md')));
    x.change(key,'restore',{backup:next.backup});
    assert.equal(x.status(key).version,old.version);
    const removed=x.change(key,'uninstall');
    assert.equal(x.status(key).state,'missing');
    assert.ok(existsSync(removed.previous));
    assert.equal(x.change(key,'uninstall').state,'unchanged');
    x.change(key,'restore',{backup:removed.backup});
    assert.equal(x.status(key).version,old.version);
    for (const other of Object.keys(hosts).filter(k=>k!==key)) assert.equal(x.status(other).state,'missing');
  });
}
test('manual copies require an explicit archive and keep extra files', t=>{
  const x=fixture(t);
  const old=x.status('codex').target;
  copyBundle(x.bundle,old);
  writeFileSync(join(old,'notes.txt'),'工作记录');
  assert.equal(x.status('codex').state,'manual');
  assert.throws(()=>x.change('codex','install'),/archive-local/);
  const copy=x.change('codex','install',{archiveLocal:true});
  assert.equal(readFileSync(join(copy.previous,'notes.txt'),'utf8'),'工作记录');
  assert.ok(!existsSync(join(old,'notes.txt')));
  x.change('codex','restore',{backup:copy.backup});
  assert.equal(readFileSync(join(old,'notes.txt'),'utf8'),'工作记录');
});
test('modified installation requires consent and rejects a stale confirmation',t=>{
  const x=fixture(t);
  x.change('zcode','install');
  const original=x.status('zcode');
  writeFileSync(join(original.target,'scripts','trio.mjs'),'// changed by owner');
  assert.equal(x.status('zcode').state,'modified');
  assert.throws(()=>x.change('zcode','install',{expected:original,archiveLocal:true}),/目标已改变/);
  assert.throws(()=>x.change('zcode','uninstall'),/archive-local/);
  const result=x.change('zcode','uninstall',{archiveLocal:true});
  assert.equal(readFileSync(join(result.previous,'scripts','trio.mjs'),'utf8'),'// changed by owner');
});
test('a failed replacement rolls back the existing directory and unlocks',t=>{
  const x=fixture(t);
  x.change('codex','install');
  const info=x.status('codex');
  writeFileSync(join(x.bundle,'scripts','trio.mjs'),'// upgraded');
  const mock=createInstaller({home:x.home,bundle:x.bundle,move:(from,to)=>{
    if(from.endsWith('stage')) throw Object.assign(Error('locked'),{code:'EBUSY'});
    renameSync(from,to);
  }});
  assert.throws(()=>mock.change('codex','install'),/locked/);
  assert.equal(x.status('codex').version,info.version);
  assert.equal(x.status('codex').busy,false);
  assert.equal(x.status('codex').backups.length,0);
});
test('unknown skill names and invalid backups are never moved',t=>{
  const x=fixture(t);
  const old=x.status('codex').target;
  mkdirSync(old,{recursive:true});
  writeFileSync(join(old,'SKILL.md'),'name: another-project');
  assert.throws(()=>x.change('codex','install',{archiveLocal:true}),/无法识别|目标不是/);
  assert.equal(readFileSync(join(old,'SKILL.md'),'utf8'),'name: another-project');
  assert.throws(()=>x.change('gemini','restore',{backup:'../../elsewhere'}),/没有可用/);
  assert.throws(()=>x.status('__proto__'),/未知宿主/);
});
test('linked skills directory never redirects a replacement',t=>{
  const x=fixture(t);
  const dest=x.status('gemini');
  mkdirSync(join(x.home,'.gemini','config'),{recursive:true});
  try { symlinkSync(x.bundle,dest.root,process.platform==='win32'?'junction':'dir'); }
  catch (e) {
    if (e.code==='ENOTSUP') return t.skip('Filesystem does not implement junctions');
    throw e;
  }
  assert.throws(()=>x.change('gemini','install'),/链接/);
  assert.ok(!existsSync(join(x.bundle,'agent-trio')));
});
test('broken payload and live operation lock preserve the current version',t=>{
  const x=fixture(t);
  x.change('codex','install');
  const old=x.status('codex');
  renameSync(join(x.bundle,'scripts','trio.mjs'),join(x.home,'broken'));
  assert.throws(()=>x.change('codex','install'),/安装包缺少/);
  mkdirSync(old.lock);
  assert.throws(()=>x.change('codex','uninstall'),/锁定/);
  assert.equal(x.status('codex').version,old.version);
  assert.ok(existsSync(old.lock));
});

import { spawnSync } from 'node:child_process';
function crashUpgrade(x,afterMove) {
  const worker=`
    import {renameSync} from 'node:fs';
    import {createInstaller} from '${new URL('../tools/setup.mjs',import.meta.url).href}';
    const [home,bundle,stop]=process.argv.slice(1);
    let n=0;
    createInstaller({home,bundle,move(a,b){
      renameSync(a,b);
      if (++n===Number(stop)) process.exit(23);
    }}).change('codex','install');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',worker,x.home,x.bundle,String(afterMove)],
    {cwd:x.home,timeout:15000,windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,23,result.stderr);
}
test('中断发生在旧版归档后，恢复命令校验并放回原版本',t=>{
  const x=fixture(t);
  x.change('codex','install');
  const old=x.status('codex');
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// upgraded');
  crashUpgrade(x,1);
  const stopped=x.status('codex');
  assert.equal(stopped.state,'missing');
  assert.equal(stopped.recoverable,true);
  assert.equal(x.change('codex','recover').state,'recovered');
  assert.equal(x.status('codex').version,old.version);
  assert.equal(x.status('codex').busy,false);
  assert.equal(x.change('codex','recover').state,'unchanged');
});
test('中断发生在新版就位后，保留新版和随后的用户修改',t=>{
  const x=fixture(t);
  x.change('codex','install');
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// upgraded');
  crashUpgrade(x,2);
  const stopped=x.status('codex');
  const note=join(stopped.target,'私人说明.txt');
  writeFileSync(note,'keep this');
  assert.equal(x.change('codex','recover').state,'unlocked');
  assert.equal(x.status('codex').version,x.bundleVersion());
  assert.equal(readFileSync(note,'utf8'),'keep this');
  assert.equal(x.status('codex').backups.length,1);
});
test('恢复命令不解除活动锁或使用已损坏的备份',t=>{
  const x=fixture(t);
  const installer=createInstaller({...x,move(a,b){
    assert.throws(()=>x.change('codex','recover'),/可能仍在运行/);
    renameSync(a,b);
  }});
  installer.change('codex','install');
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// upgrade');
  crashUpgrade(x,1);
  const info=x.status('codex');
  const file=join(info.archive,info.backups[0],'previous','scripts','trio.mjs');
  writeFileSync(file,'changed');
  assert.throws(()=>x.change('codex','recover'),/旧版文件/);
  assert.equal(x.status('codex').busy,true);
  assert.equal(readFileSync(file,'utf8'),'changed');
});

test('普通回滚同样检查备份中的核心文件，无法确认时当前版本保持不变',t=>{
  const x=fixture(t);
  x.change('codex','install');
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// upgraded');
  const next=x.change('codex','install');
  const installed=x.status('codex');
  writeFileSync(join(next.previous,'scripts','trio.mjs'),'// changed after archival');
  assert.throws(()=>x.change('codex','restore'),/旧版文件/);
  assert.equal(x.status('codex').version,installed.version);
  assert.equal(x.status('codex').busy,false);
  assert.ok(existsSync(next.previous));
});
test('安装替换和自动回退同时被占用时，下次启动可验证并恢复',t=>{
  const x=fixture(t);
  x.change('codex','install');
  const installed=x.status('codex');
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// upgrade');
  const worker=`
    import {renameSync} from 'node:fs';
    import {createInstaller} from '${new URL('../tools/setup.mjs',import.meta.url).href}';
    const [home,bundle]=process.argv.slice(1);
    let n=0;
    const installer=createInstaller({home,bundle,move(a,b){
      if (n++) throw Object.assign(Error('busy'),{code:'EBUSY'});
      renameSync(a,b);
    }});
    try {installer.change('codex','install');}
    catch(e){if(e.message.includes('自动回退')) process.exit(33);throw e;}
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',worker,x.home,x.bundle],
    {cwd:x.home,timeout:15000,windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,33,result.stderr);
  const stopped=x.status('codex');
  assert.equal(stopped.state,'missing');
  assert.equal(stopped.recoverable,true);
  assert.throws(()=>x.change('codex','install'),/锁定/);
  assert.equal(x.change('codex','recover').state,'recovered');
  assert.equal(x.status('codex').version,installed.version);
  assert.equal(x.status('codex').busy,false);
});

test('sync installs identical bytes and upgrades only changed hosts',t=>{
  const x=fixture(t);
  assert.equal(x.verify().ok,false);
  assert.equal(x.sync().changed.length,3);
  assert.equal(x.verify().ok,true);
  const files=Object.keys(hosts).map(h=>readFileSync(join(x.status(h).target,'.agent-trio-install.json'),'utf8'));
  assert.equal(new Set(files).size,1);
  assert.deepEqual(x.sync().changed,[]);
  writeFileSync(join(x.status('gemini').target,'SKILL.md'),'---\nname: agent-trio\n---\ncustom');
  assert.throws(()=>x.sync(),/archive-local/);
  assert.deepEqual(x.sync({archiveLocal:true}).changed.map(c=>c.host),['gemini']);
  assert.ok(x.verify().ok);
});
test('sync preflights all hosts before switching any directory',t=>{
  const x=fixture(t);
  mkdirSync(x.status('gemini').lock,{recursive:true});
  assert.throws(()=>x.sync(),/锁定/);
  assert.equal(x.status('codex').state,'missing');
  assert.equal(x.status('zcode').busy,false);
});
test('failure on third host reverses an upgrade and a fresh install',t=>{
  const x=fixture(t);
  x.change('codex','install');
  const old=x.status('codex').version;
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// revision');
  const target=x.status('gemini').target;
  const broken=createInstaller({...x,move(from,to){
    if(to===target) throw Error('busy');
    renameSync(from,to);
  }});
  assert.throws(()=>broken.sync(),/busy/);
  assert.equal(x.status('codex').version,old);
  for(const h of ['zcode','gemini']) assert.equal(x.status(h).state,'missing');
  assert.ok(x.sync().ok);
});
test('sync preserves external routing, command overrides and original resume settings',async t=>{
  const {zcodeRoute}=await import('../scripts/backends.mjs');
  const x=fixture(t);
  const base=join(x.home,'.agent-trio');
  mkdirSync(base);
  const file=join(base,'zcode-routing.json');
  const data=JSON.stringify({provider:'mock-provider',alias:'本机',model:'daily'});
  writeFileSync(file,data);
  x.sync();
  writeFileSync(join(x.bundle,'scripts','metrics.mjs'),'// revision');
  x.sync();
  assert.equal(readFileSync(file,'utf8'),data);
  const route=(opts={},cmd='exec',env='')=>zcodeRoute(cmd,opts,x.home,env);
  assert.deepEqual(route(),{provider:'mock-provider',model:'daily'});
  assert.equal(route({provider:'本机'}).model,'daily');
  assert.equal(route({provider:'other'}).model,undefined);
  assert.equal(route({model:'design'}).provider,'mock-provider');
  assert.equal(route({model:'other/design'}).provider,undefined);
  assert.deepEqual(route({},'resume'),{provider:undefined,model:undefined});
  assert.deepEqual(route({},'exec','other'),{provider:'other',model:undefined});
  writeFileSync(file,'bad json');
  assert.throws(()=>route(),/Invalid/);
});
