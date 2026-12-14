import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeTurn} from '../scripts/monitor.mjs';

test('activity is rate limited, carries no payload and never advances during silence', t => {
  const dir = mkdtempSync(join(tmpdir(),'trio-heartbeat-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  for (const [key,value] of Object.entries({AGENT_TRIO_MONITOR:'1',AGENT_TRIO_DASHBOARD_DIR:dir})) {
    const previous = process.env[key];
    t.after(() => { if(previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  const result = {target:'gemini',command:'exec'};
  const observer = observeTurn({},result,{chain:'codex->gemini',depth:1,environment:{}},Date.now());
  const read = () => readFileSync(join(dir,result.dispatchId+'.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  observer.activity('processing');
  t.mock.timers.tick(29999);
  observer.activity('processing');
  assert.equal(read().length,3);
  t.mock.timers.tick(1);
  observer.activity('processing');
  t.mock.timers.tick(600000);
  observer.activity('unknown payload');
  assert.equal(read().length,4);
  observer.activity('heartbeat');
  const beats = read().filter(e=>e.kind==='heartbeat');
  assert.equal(beats.length,2);
  assert.deepEqual(Object.keys(beats[0]).sort(),['at','id','kind','version']);
  observer.activity('reply');
  assert.equal(read().at(-1).phase,'reply');
});
