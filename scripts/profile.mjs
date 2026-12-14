// Keep identical copies in the separately distributable Skill and Dashboard.
// The opt-in marker contains no path, identity, credentials or model data.
import { lstatSync,readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join,resolve } from 'node:path';

export const markerText='Agent Trio desktop monitor v1\n';
export function desktopProfile(home=homedir()) {
  const base=resolve(home,'.agent-trio');
  const marker=join(base,'desktop-monitor.v1');
  const history=join(base,'history');
  const state={base,marker,history,enabled:false,invalid:false};
  const stat=name=>lstatSync(name,{throwIfNoEntry:false});
  try {
    for(const path of [base,history]){
      const item=stat(path);
      if(item && (!item.isDirectory() || item.isSymbolicLink())) return {...state,invalid:true};
    }
    const file=stat(marker);
    if (!file) return state;
    if (!file.isFile() || file.isSymbolicLink() || file.size!==Buffer.byteLength(markerText) ||
        readFileSync(marker,'utf8')!==markerText) return {...state,invalid:true};
    return {...state,enabled:true};
  } catch {return {...state,invalid:true};}
}

export function observerDirectory(env=process.env,home=homedir()) {
  const explicit=env.AGENT_TRIO_DASHBOARD_DIR?.trim();
  const monitor=env.AGENT_TRIO_MONITOR;
  if (monitor!==undefined && monitor!=='1') return null;
  if (explicit && monitor==='1') return resolve(explicit);
  const profile=desktopProfile(home);
  if (!profile.enabled) return null;
  // Never route desktop data into a directory supplied without explicit opt-in.
  if (explicit && resolve(explicit)!==profile.history) return null;
  return profile.history;
}

export function dashboardDirectory(fallback,env=process.env,home=homedir()) {
  const explicit=env.AGENT_TRIO_DASHBOARD_DIR?.trim();
  if (explicit) return resolve(explicit);
  const profile=desktopProfile(home);
  return profile.enabled ? profile.history : resolve(fallback);
}
