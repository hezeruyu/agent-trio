// Windows installer, run with Node.js 24. Sync holds all three installation locks.
// Old installations are renamed outside skills/, never recursively deleted.
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const hosts = {
  codex: ['.codex'],
  zcode: ['.zcode'],
  gemini: ['.gemini', 'config'],
};
const source = resolve(import.meta.dirname, '..');
const marker = '.agent-trio-install.json';
const files = ['SKILL.md', 'scripts/trio.mjs', 'scripts/monitor.mjs', 'scripts/profile.mjs', 'scripts/metrics.mjs',
  'scripts/backends.mjs', 'scripts/run-zcode.mjs'];
const stat = name => lstatSync(name, {throwIfNoEntry:false});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isVersion = value => /^\d{13}-[0-9a-f-]{36}$/.test(value);
const encode = obj => JSON.stringify(obj, null, 2) + '\n';

function folder(path) {
  const info = stat(path);
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('需要普通目录，检测到链接或文件 ' + path);
  return true;
}

function regular(path) {
  const info = stat(path);
  if (!info) return false;
  if (!info.isFile() || info.isSymbolicLink()) throw Error('无法安全读取文件 ' + path);
  return true;
}

function fingerprint(path, strict=false) {
  if (!folder(path)) return null;
  const hashes = {};
  const scripts = folder(join(path,'scripts'));
  for (const name of files) {
    const file = join(path,name);
    if ((name === 'SKILL.md' || scripts) && regular(file)) hashes[name] = digest(readFileSync(file));
    else if (strict) throw Error('安装包缺少文件 ' + name);
  }
  return digest(JSON.stringify(hashes));
}

function inspect(target) {
  const version = fingerprint(target);
  if (!version) return {state:'missing',version:null};
  const definition = join(target,'SKILL.md');
  const recognized = regular(definition) && /^name:\s*agent-trio\s*$/m.test(readFileSync(definition,'utf8'));
  if (!recognized) return {state:'unknown',version};
  let metadata;
  if (regular(join(target,marker))) {
    try { metadata = JSON.parse(readFileSync(join(target,marker),'utf8')); } catch {}
  }
  const extras = readdirSync(target).filter(n=>!['SKILL.md','scripts',marker].includes(n));
  if (folder(join(target,'scripts'))) {
    extras.push(...readdirSync(join(target,'scripts')).filter(n=>!files.includes('scripts/'+n)));
  }
  const state = !metadata ? 'manual' : (metadata.version !== version || extras.length) ? 'modified' : 'installed';
  return {state,version,extraCount:extras.length};
}

// A PID check can only prove absence. Access denied and recycled PIDs
// conservatively keep the operation locked.
function ownerGone(pid) {
  try { process.kill(pid,0); }
  catch(e) { return e.code==='ESRCH'; }
  return false;
}
function readRecord(path) {
  if (!regular(path)) return null;
  try { return JSON.parse(readFileSync(path,'utf8')); } catch { return null; }
}
const writeRecord=(path,value)=>writeFileSync(path,encode(value),{flag:'wx',flush:true});
function abandoned(lock,host) {
  if (!folder(lock)) return null;
  const owner=readRecord(join(lock,'owner.json'));
  if (!owner || owner.host!==host || !Number.isInteger(owner.pid) || owner.pid<=0 || owner.pid>2147483647 ||
      !isVersion(owner.token) || !ownerGone(owner.pid)) return null;
  return owner;
}

export function createInstaller({home=homedir(), bundle=source, move=renameSync}={}) {
  const bundleVersion = () => fingerprint(bundle, true);
  function locations(host) {
    if (!Object.hasOwn(hosts,host)) throw Error('未知宿主');
    let base = resolve(home);
    for (const part of hosts[host]) {
      base = join(base,part);
      folder(base);
    }
    const root = join(base,'skills');
    const archive = join(base,'agent-trio-versions');
    folder(root);
    folder(archive);
    return {root, archive, target:join(root,'agent-trio'), lock:join(archive,'operation.lock')};
  }
  function status(host) {
    const paths = locations(host);
    const backups = folder(paths.archive) ? readdirSync(paths.archive).filter(id => {
      if (!isVersion(id)) return false;
      const path = join(paths.archive,id);
      return folder(path) && folder(join(path,'previous'));
    }).sort().reverse() : [];
    const busy=Boolean(stat(paths.lock));
    return {host,...paths,...inspect(paths.target),backups,busy,recoverable:busy && Boolean(abandoned(paths.lock,host))};
  }
  function verifiedPrevious(host,archive,id) {
    const transaction=join(archive,id);
    if (!folder(transaction)) throw Error('找不到备份目录');
    const record=readRecord(join(transaction,'action.json'));
    const previous=join(transaction,'previous');
    const old=inspect(previous);
    if (!record || record.id!==id || record.host!==host || record.old!==true ||
        !old.version || old.version!==record.previousVersion || old.state==='unknown') {
      throw Error('旧版文件不完整或有变化，已保留备份');
    }
    return previous;
  }
  function recover(host) {
    const {archive,lock,target,root}=locations(host);
    if (!folder(lock)) return {state:'unchanged'};
    const owner=abandoned(lock,host);
    if (!owner) throw Error('安装器可能仍在运行或锁信息不完整，已保留原状');
    // Claim recovery under the existing lock. Never remove a live owner's files.
    const claim=join(lock,'recovering');
    try { mkdirSync(claim); } catch { throw Error('已有恢复操作，请先检查操作锁'); }
    let retired=false;
    try {
      if(abandoned(lock,host)?.token!==owner.token) throw Error('操作锁已改变，请重新检查');
      const transfer=join(lock,'transfer.json');
      let restored=false;
      if (regular(transfer)) {
        const record=readRecord(transfer);
        if (!record || record.host!==host || !isVersion(record.id) || record.token!==owner.token) {
          throw Error('恢复信息不完整，请保留备份并手动检查');
        }
        const transaction=join(archive,record.id);
        if(!folder(transaction)) throw Error('找不到本次操作的备份目录');
        const saved=readRecord(join(transaction,'action.json'));
        if(JSON.stringify(saved)!==JSON.stringify(record)) throw Error('备份与恢复信息不一致');
        if (record.old && !folder(target)) {
          const previous=verifiedPrevious(host,archive,record.id);
          mkdirSync(root,{recursive:true});
          move(previous,target);
          restored=true;
        }
      }
      // If the new directory is already in place, leave it alone, including
      // any edits made after the interruption. Preserve the incident record.
      const log=join(archive,'recovered-'+owner.token);
      renameSync(lock,log);
      retired=true;
      return {state:restored?'recovered':'unlocked',target,log};
    } finally {
      if (!retired) rmdirSync(claim);
    }
  }

  function change(host, action, {archiveLocal=false, backup, expected}={}) {
    if (action==='recover') return recover(host);
    if (!['install','uninstall','restore'].includes(action)) throw Error('未知操作');
    return locked(host, lease => apply(lease,action,{archiveLocal,backup,expected}));
  }

  function locked(host, run) {
    const paths = locations(host);
    const {archive,lock} = paths;
    mkdirSync(archive,{recursive:true});
    try { mkdirSync(lock); } catch { throw Error('操作已锁定，请先检查是否有未完成安装 ' + lock); }
    const token=Date.now()+'-'+randomUUID();
    const owner=join(lock,'owner.json');
    const transfer=join(lock,'transfer.json');
    const lease={host,paths,token,transfer};
    try {
      writeRecord(owner,{host,token,pid:process.pid});
      return run(lease);
    } finally {
      if (!lease.keepForRecovery) {
        for(const path of [transfer,owner]) if(regular(path)) unlinkSync(path);
        rmdirSync(lock);
      }
    }
  }

  function apply(lease,action,{archiveLocal=false,backup,expected}={}) {
      const {host,paths:{target,archive,root},token,transfer}=lease;
      const info = status(host);
      if (expected && (expected.state!==info.state || expected.version!==info.version)) {
        throw Error('目标已改变，请重新检查后再操作');
      }
      if (info.state === 'unknown') throw Error('目标不是可识别的 Agent Trio，已保留原目录');
      if (info.state === 'missing' && action === 'uninstall') return {state:'unchanged'};
      if (action === 'install' && matches(info, bundleVersion())) {
        return {state:'unchanged'};
      }
      if (['modified','manual'].includes(info.state) && !archiveLocal) {
        throw Error('现有安装含本地文件或由手动安装。确认归档后可使用 --archive-local');
      }
      let candidate, restoreId;
      if (action==='restore') {
        restoreId=backup ?? info.backups[0];
        if (!info.backups.includes(restoreId)) throw Error('没有可用的备份');
        candidate=verifiedPrevious(host,archive,restoreId);
      }
      // Keep the newest backup unambiguous even when the system clock moves back.
      const last=Number(info.backups[0]?.slice(0,13) || 0);
      const id=Math.max(Date.now(),last+1)+'-'+randomUUID();
      const transaction=join(archive,id);
      const previous=join(transaction,'previous');
      mkdirSync(root,{recursive:true});
      mkdirSync(transaction);
      if (action==='install') {
        const version=bundleVersion();
        candidate=join(transaction,'stage');
        mkdirSync(join(candidate,'scripts'),{recursive:true});
        for (const name of files) {
          writeFileSync(join(candidate,name),readFileSync(join(bundle,name)),{flag:'wx'});
        }
        if (fingerprint(candidate,true)!==version) throw Error('复制后校验失败，现有安装未变更');
        writeFileSync(join(candidate,marker), encode({version}),{flag:'wx'});
        if(inspect(candidate).state!=='installed') throw Error('安装包中没有有效的 Agent Trio 技能定义');
      }
      const old = info.state!=='missing';
      const record={action,host,id,token,restoreId,old,previousVersion:info.version};
      writeRecord(join(transaction,'action.json'),record);
      writeRecord(transfer,record);
      if (old) move(target,previous);
      try {
        if (candidate) move(candidate,target);
      } catch (error) {
        if (old) {
          try { move(previous,target); }
          catch {
            // Both moves failed. Retain the transaction so the next launch
            // can run the same verified recovery as after a process crash.
            lease.keepForRecovery=true;
            throw Error('安装和自动回退均未完成。旧版仍在 '+previous+'。请关闭占用它的程序并重新打开安装器恢复。');
          }
        }
        throw error;
      }
      return {state:action==='uninstall'?'archived':action==='restore'?'restored':'installed',
        target,backup:old?id:null,previous:old?previous:null};
  }

  function matches(info,version) {
    return info.state==='installed' && info.version===version &&
      readFileSync(join(info.target,marker),'utf8')===encode({version});
  }
  function verify() {
    const version=bundleVersion();
    const results=Object.keys(hosts).map(host=>{
      const info=status(host);
      return {host,state:info.state,version:info.version,match:matches(info,version),busy:info.busy};
    });
    return {version,ok:results.every(r=>r.match),results};
  }
  function sync({archiveLocal=false,expected}={}) {
    const keys=Object.keys(hosts);
    const leases=[];
    function acquire(index){
      if (index<keys.length) return locked(keys[index],lease=>{
        leases.push(lease);
        return acquire(index+1);
      });
      const version=bundleVersion();
      const before=keys.map(status);
      for(const [i,info] of before.entries()){
        if(expected && (info.version!==expected[i].version || info.state!==expected[i].state))
          throw Error(info.host+' 目标已改变');
        if(info.state==='unknown') throw Error(info.host+' 无法识别，已停止同步');
        if(!archiveLocal && ['manual','modified'].includes(info.state))
          throw Error(info.host+' 含本地改动，请先确认 --archive-local');
      }
      const changes=[];
      try {
        for(const [i,lease] of leases.entries()){
          if(bundleVersion()!==version) throw Error('安装包已变化');
          const result=apply(lease,'install',{expected:before[i],archiveLocal});
          if(result.state!=='unchanged') changes.push({lease,result});
        }
        const check=verify();
        if(check.version!==version || !check.ok)
          throw Error('同步后校验失败');
        return {version,ok:true,changed:changes.map(({lease,result})=>({host:lease.host,backup:result.backup}))};
      } catch(error) {
        const failures=[];
        for(const {lease,result} of changes.reverse()){
          try {
            const info=status(lease.host);
            if(!matches(info,version)) throw Error('安装内容已改变，保留现场');
            // The forward transfer has finished. Recovery now tracks the reverse transfer.
            unlinkSync(lease.transfer);
            apply(lease,result.backup?'restore':'uninstall',{backup:result.backup,expected:info});
          } catch(e) { failures.push(lease.host+' '+e.message); }
        }
        if(failures.length) throw Error(error.message+'。部分回退未完成 '+failures.join(', '));
        throw error;
      }
    }
    return acquire(0);
  }
  return {status,change,bundleVersion,sync,verify};
}

const guidance = {
  codex: {
    ready:'已找到 CLI，登录检查通过',
    missing:'未找到 codex.exe。请先启动 Codex 并登录，或设置 AGENT_TRIO_CODEX_EXE',
    'check-login':'请打开 Codex 完成登录，再检查 codex login status',
  },
  zcode: {
    ready:'找到已启用的本机模型',
    missing:'请先打开 ZCode 并配置模型。非默认安装目录可设置 ZCODE_INSTALL_DIR',
    'check-catalog':'请在 ZCode 启用模型并核对本机 zcode-routing.json',
  },
  gemini: {
    'cli-ready':'已找到支持无界面调用的 agy。首次使用前请运行 agy 完成登录',
    'agy-missing':'还需要官方 agy CLI。请在 https://antigravity.google/docs/getting-started/ 选择 Antigravity CLI 和 Windows',
    'check-cli-version':'请更新官方 agy CLI 并检查 AGENT_TRIO_AGY_EXE',
  },
};
const names={codex:'Codex',zcode:'ZCode',gemini:'Antigravity'};

// Never relay arbitrary CLI output, local paths or provider details to the setup screen.
export function clientSummary(backends) {
  return Object.keys(hosts).map(host=>{
    const code=backends?.[host]?.status;
    const known=typeof code==='string' && Object.hasOwn(guidance[host],code);
    const ready=known && code===(host==='gemini'?'cli-ready':'ready');
    const message=known?guidance[host][code]:'检测未完成，请重试 node tools/setup.mjs check';
    return {host,ready,line:(ready?'[通过] ':'[检查] ')+names[host]+'  '+message};
  });
}

function checkClients() {
  console.log('检查本机客户端，不调用模型，也不验证余额或网络。');
  const probe=spawnSync(process.execPath,[join(source,'scripts','trio.mjs'),'doctor','--json'],
    {encoding:'utf8',windowsHide:true,timeout:20000,maxBuffer:128*1024});
  let result;
  if (probe.status===0 || probe.status===3) {
    try { result=JSON.parse(probe.stdout).backends; } catch {}
  }
  const summary=clientSummary(result);
  for (const row of summary) console.log(row.line);
  return summary.every(row=>row.ready);
}

function quickSetup(installer,options={}) {
  const result=installer.sync(options);
  const verified=installer.verify();
  if (!verified.ok || verified.version!==result.version || verified.results.some(row=>row.busy))
    throw Error('三端校验未通过，请执行 node tools/setup.mjs verify 检查。');
  console.log('三端 Skill 已一致，本次更新 '+result.changed.length+' 处。SHA-256 '+verified.version);
  for (const row of result.changed) if (row.backup) console.log(names[row.host]+' 备份编号 '+row.backup);
  if (result.changed.length) console.log('请重启已打开的宿主，并在新会话中使用 agent-trio。');
  if (!checkClients()) console.log('Skill 已安装。标记为「检查」的客户端仍需配置，其他客户端可独立使用。');
}

const labels={missing:'未安装',installed:'由安装器管理',modified:'检测到本地改动',manual:'旧版或手动安装',unknown:'无法识别，保留原状'};
async function menu(installer) {
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try {
    const items=Object.keys(hosts);
    console.log('Agent Trio  ·  当前用户安装管理\n');
    for(const [index,key] of items.entries()){
      try {
        const info=installer.status(key);
        console.log(index+1,key==='gemini'?'Antigravity':key,labels[info.state], '可恢复备份',info.backups.length);
      } catch(e){console.log(index+1,key,e.message);}
    }
    const choice=Number(await rl.question('\n选择宿主 1 / 2 / 3，4 同步三端并检测（新电脑推荐），5 校验三端，6 只检测客户端，回车退出  '));
    if(choice===6) return checkClients();
    if(choice===5) return console.log(encode(installer.verify()));
    if(choice===4) {
      const expected=items.map(installer.status);
      console.log('将安装或更新全部三个宿主，现有本地改动会归档。');
      if((await rl.question('输入 YES 同步，其他输入退出  ')).trim()!=='YES') return;
      return quickSetup(installer,{archiveLocal:true,expected});
    }
    const host=items[choice-1];
    if (!host) return;
    const info=installer.status(host);
    console.log('安装位置',info.target,'\n备份位置',info.archive);
    if(info.busy) {
      if(!info.recoverable) throw Error('安装器可能仍在运行或锁信息不完整，请稍后检查。');
      console.log('上次操作中断。若当前目录缺失，恢复已校验的旧版。已存在的目录将保持不变。');
      if((await rl.question('输入 YES 恢复，其他输入退出  ')).trim()!=='YES') return;
      const result=installer.change(host,'recover');
      console.log(result.state==='recovered'?'已恢复旧版。':'已保留当前安装。','请重新打开安装器检查状态。');
      return;
    }
    if (info.backups.length) console.log('最近备份',info.backups[0]);
    const names=['安装或升级','归档卸载','恢复最近备份'];
    const index=Number(await rl.question('1 安装或升级    2 归档卸载    3 恢复最近备份    回车退出  '))-1;
    const action=['install','uninstall','restore'][index];
    if (!action) return;
    if(info.state!=='missing') console.log('现有目录会完整归档。新版本不会自动合并本地改动。');
    if((await rl.question('确认'+names[index]+'？输入 YES 继续  ')).trim()!=='YES') return;
    const result=installer.change(host,action,{archiveLocal:true,expected:info,backup:info.backups[0]});
    console.log(result.state==='unchanged'?'当前状态无需改动':'已完成。请重启对应宿主。');
    if(result.previous) console.log('旧版保存在',result.previous);
  } finally { rl.close(); }
}

async function main(){
  if (Number(process.versions.node.split('.')[0])<24) throw Error('需要 Node.js 24 或更高版本');
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    host:{type:'string'},'archive-local':{type:'boolean'},backup:{type:'string'},help:{type:'boolean'},
  }});
  if(values.help) return console.log('node tools/setup.mjs [quick|check|status|install|uninstall|restore|recover|sync|verify] [--host codex|gemini|zcode] [--archive-local] [--backup ID]');
  const installer=createInstaller();
  if (!positionals.length) return menu(installer);
  const [action]=positionals;
  if (positionals.length!==1) throw Error('请指定一项操作');
  if(action==='quick' || action==='check'){
    if(Object.keys(values).length) throw Error('quick 和 check 不接受额外参数');
    if(action==='quick') return quickSetup(installer);
    if(!checkClients()) process.exitCode=3;
    return;
  }
  if(action==='sync' || action==='verify'){
    if(values.host || values.backup) throw Error('三端操作不接受 --host 或 --backup');
    const result=action==='sync'?installer.sync({archiveLocal:values['archive-local']}):installer.verify();
    console.log(encode(result));
    if(!result.ok || result.results?.some(row=>row.busy)) process.exitCode=1;
    return;
  }
  const result=action==='status' ? (values.host ? installer.status(values.host) : Object.keys(hosts).map(installer.status))
    : installer.change(values.host,action,{archiveLocal:values['archive-local'],backup:values.backup});
  console.log(encode(result));
}
if(import.meta.main ?? (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))){
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
}
