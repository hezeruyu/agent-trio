// Node 24. Copy tests/ next to scripts/ or set TRIO_ROOT to the project directory.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const root = resolve(process.env.TRIO_ROOT || join(import.meta.dirname, ".."));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "Trio 测试 "));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  for (const dir of [".zcode/v2", ".zcode/cli/db", "resources/glm", "resources/config/provider"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, ".zcode/v2/provider_config.json"), "{}");
  writeFileSync(join(home, "resources/config/provider/zcode-builtin.json"), "{}");
  copyFileSync(join(import.meta.dirname, "zcode-fixture.cjs"), join(home, "resources/glm/zcode.cjs"));
  function run(scenario, args = [], extra = {}, direct = false, useDefaults = false) {
    const env = {
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
      ZCODE_INSTALL_DIR: home, TRIO_FIXTURE: scenario, TEMP: home, TMP: home,
      ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }), ...extra,
    };
    const script = join(root, "scripts", direct ? "run-zcode.mjs" : "trio.mjs");
    const result = spawnSync(process.execPath, [script, "resume",
      ...(direct ? [] : ["--target", "zcode", "--from", "codex"]),
      "--session-id", "sess_offline", "--cwd", home, "--prompt", "PRIVATE-PROMPT",
      ...(useDefaults || args.includes("--timeout") ? [] : ["--timeout", "5"]), "--json", ...args],
      { cwd: home, env, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    return { code: result.status, out: result.stdout, err: result.stderr };
  }
  return { home, run };
}

test("a resumed ZCode turn defaults to no total or idle deadline", t => {
  const {home,run} = fixture(t);
  const dir = join(home,"logs");
  const r = run("ok", [], {AGENT_TRIO_MONITOR:"1", AGENT_TRIO_DASHBOARD_DIR:dir}, false, true);
  assert.equal(r.code, 0);
  const path = join(dir, JSON.parse(r.out).dispatchId + ".jsonl");
  const record = JSON.parse(readFileSync(path,"utf8").split("\n")[0]);
  assert.equal(record.timeoutSeconds, 0);
  assert.equal(record.idleTimeoutSeconds, 0);
});

test("new reply, even if notification arrives before send acknowledgement", t => {
  const r = fixture(t).run("ok");
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(JSON.parse(r.out).response, "NEW-ANSWER");
});
test("resume without new text never reports old answer", t => {
  const r = fixture(t).run("stale");
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /OLD-ANSWER/);
});
test("ordinary RPC rejection preserves error classification", t => {
  const r = fixture(t).run("rejected");
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.out).error, /authentication/);
});
test("server disconnect during send does not produce unhandled rejection", t => {
  const r = fixture(t).run("disconnect", [], {}, true);
  assert.equal(r.code, 1);
  assert.match(r.err, /app-server exited/);
  assert.doesNotMatch(r.err, /triggerUncaughtException|\n\s+at |Node\.js v/);
});
test("ignore a stray JSON null line", t => {
  const r = fixture(t).run("noise");
  assert.equal(r.code, 0, r.out);
});
test("unresponsive send and stop respect the adapter deadline", {timeout: 12000}, t => {
  const r = fixture(t).run("hang", [], {}, true);
  assert.equal(r.code, 1);
  assert.match(r.err, /timed out/);
});
test("same session and chain get distinct paired IDs, log stays metadata only", t => {
  const { home, run } = fixture(t);
  const path = join(home, "log.jsonl");
  for (let i = 0; i < 2; i++) assert.equal(run("ok", ["--log-file", path]).code, 0);
  const raw = readFileSync(path, "utf8");
  assert.doesNotMatch(raw, /PRIVATE-PROMPT|NEW-ANSWER|OLD-ANSWER/);
  const rows = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(rows.map(x => x.event), ["dispatch", "complete", "dispatch", "complete"]);
  assert.ok(rows[0].dispatchId);
  assert.equal(rows[0].dispatchId, rows[1].dispatchId);
  assert.equal(rows[2].dispatchId, rows[3].dispatchId);
  assert.notEqual(rows[0].dispatchId, rows[2].dispatchId);
});
test("live SQLite lock returns exit 2", t => {
  const { home, run } = fixture(t);
  const db = new DatabaseSync(join(home, ".zcode/cli/db/db.sqlite"));
  db.exec("CREATE TABLE session_runtime_presence(session_id TEXT, owner_id TEXT, process_id INTEGER)");
  db.prepare("INSERT INTO session_runtime_presence VALUES(?,?,?)").run("sess_offline", "test", process.pid);
  db.close();
  assert.equal(run("ok").code, 2);
});
test("reject inherited loop", t => {
  assert.equal(fixture(t).run("ok", [], { AGENT_TRIO_CHAIN: "zcode->codex", AGENT_TRIO_DEPTH: "1" }).code, 4);
});
test("reject conflicting input sources", t => {
  assert.equal(fixture(t).run("ok", ["--prompt-stdin"]).code, 5);
});
for (const scenario of ["wrapped", "minimal"]) {
  test("avoid stale history on " + scenario + " resume reply", t => {
    const r = fixture(t).run(scenario);
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, /OLD-ANSWER/);
  });
}

function usageFixture(t,withUsageTable=true) {
  const result=fixture(t);
  const db=new DatabaseSync(join(result.home,'.zcode/cli/db/db.sqlite'));
  db.exec("CREATE TABLE session_runtime_presence(session_id TEXT, owner_id TEXT, process_id INTEGER)");
  if(withUsageTable){
    db.exec(`CREATE TABLE model_usage(session_id TEXT,started_at INTEGER,provider_id TEXT,model_id TEXT,
      variant TEXT,mode TEXT,status TEXT,duration_ms INTEGER,input_tokens INTEGER,output_tokens INTEGER,
      reasoning_tokens INTEGER,cache_read_input_tokens INTEGER,error_message TEXT)`);
    db.prepare("INSERT INTO model_usage(session_id,started_at,status,model_id,input_tokens,error_message) VALUES(?,?,?,?,?,?)")
      .run("sess_offline",Date.now()-60000,"failed","old-model",123456,"authentication required");
  }
  db.close();
  return result;
}
test("old usage rows and errors cannot invalidate the current turn",t=>{
  const r=usageFixture(t).run("ok");
  assert.equal(r.code,0,r.out.slice(0,200));
  assert.equal(JSON.parse(r.out).usage,null);
  assert.doesNotMatch(r.out,/old-model|123456|authentication required/);
});
test("a missing optional usage table cannot lose a completed reply",t=>{
  const r=usageFixture(t,false).run("ok");
  assert.equal(r.code,0,r.out.slice(0,200));
  assert.equal(JSON.parse(r.out).response,"NEW-ANSWER");
});
test("count only this turn's fresh usage",t=>{
  const r=usageFixture(t).run("current-usage");
  assert.equal(r.code,0,r.out.slice(0,200));
  const reply=JSON.parse(r.out);
  assert.equal(reply.modelId,"actual-model");
  assert.equal(reply.usage.inputTokens,127);
  assert.equal(reply.usage.outputTokens,25);
});
test("large UTF-8 replies drain before the adapter exits",t=>{
  const r=fixture(t).run("long");
  assert.equal(r.code,0,r.out.slice(0,200));
  assert.equal(JSON.parse(r.out).response,"输出".repeat(65000)+"END");
});
test("a stalled resume handshake respects the original timeout", {timeout:13000},t=>{
  const r=fixture(t).run("hang-resume",[],{},true);
  assert.equal(r.code,1);
  assert.match(r.err,/timed out/);
});
test("an early host exit does not surface a stream error stack",t=>{
  const r=fixture(t).run("early-exit",[],{},true);
  assert.equal(r.code,1);
  assert.doesNotMatch(r.err,/triggerUncaughtException|node:events|Node\.js v/);
});

import { existsSync,linkSync } from 'node:fs';

test('a hard-linked log cannot append to the prompt before reading it',t=>{
  const {home}=fixture(t);
  const prompt=join(home,'目标.txt'),log=join(home,'log.jsonl');
  writeFileSync(prompt,'TASK-UNCHANGED');
  linkSync(prompt,log);
  const reply=spawnSync(process.execPath,[join(root,'scripts','trio.mjs'),'exec','--target','zcode',
    '--from','codex','--prompt-file',prompt,'--log-file',log,'--json'],{
      encoding:'utf8',cwd:home,timeout:5000,
      env:{HOME:home,USERPROFILE:home,LOCALAPPDATA:home,ZCODE_INSTALL_DIR:home,
        ...(process.env.SystemRoot && {SystemRoot:process.env.SystemRoot})},
    });
  assert.ifError(reply.error);
  assert.equal(readFileSync(prompt,'utf8'),'TASK-UNCHANGED');
  assert.equal(reply.status,5,reply.stdout);
  assert.match(JSON.parse(reply.stdout).error,/distinct/);
});

test('invalid destinations and multiple prompt sources fail before creating logs',t=>{
  const {home,run}=fixture(t);
  const log=join(home,'new.jsonl');
  const result=run('ok',['--prompt-stdin','--log-file',log]);
  assert.equal(result.code,5);
  assert.equal(existsSync(log),false);
  writeFileSync(log,'KEEP');
  for (const options of [['--output-last-message',log],['--log-file',home],
    ['--output-last-message',join(log,'child.txt')]]) {
    assert.equal(run('ok',options).code,5);
  }
  assert.equal(readFileSync(log,'utf8'),'KEEP');
});

test('new log and reply files in a missing nested directory remain independent',t=>{
  const {home,run}=fixture(t);
  const log=join(home,'结果','日志.jsonl');
  const output=join(home,'结果','回答.txt');
  const result=run('ok',['--output-last-message',output,'--log-file',log]);
  assert.equal(result.code,0,result.out);
  assert.equal(readFileSync(output,'utf8'),'NEW-ANSWER');
  assert.doesNotMatch(readFileSync(log,'utf8'),/PRIVATE-PROMPT|NEW-ANSWER/);
});

test('adapter releases an inherited background pipe after the app-server exits',t=>{
  const r=fixture(t).run('inherited-pipe',[],{},true);
  assert.equal(r.code,0,r.err);
  const result=JSON.parse(r.out);
  assert.equal(result.response,'NEW-ANSWER');
  assert.ok(result.durationMs<5500,'app-server handle stayed open for '+result.durationMs+'ms');
});

test("no total deadline: current-session activity extends the idle deadline", t => {
  const {run} = fixture(t);
  const ok = run("pulses", ["--timeout", "0", "--idle-timeout", "1"]);
  assert.equal(ok.code, 0, ok.err + ok.out);
  assert.equal(JSON.parse(ok.out).response, "NEW-ANSWER");
  assert.doesNotMatch(ok.out + ok.err, /PRIVATE-EVENT/);
  const quiet = run("unrelated", ["--timeout", "0", "--idle-timeout", "1"]);
  assert.equal(quiet.code, 1);
  assert.equal(JSON.parse(quiet.out).failureKind, "idle-timeout");
});

function activityFixture(t) {
  const result = usageFixture(t, false);
  const db = new DatabaseSync(join(result.home, ".zcode/cli/db/db.sqlite"));
  db.exec("CREATE TABLE tool_usage(session_id TEXT, started_at INTEGER, completed_at INTEGER)");
  db.exec("CREATE TABLE model_usage(session_id TEXT, started_at INTEGER, first_token_at INTEGER, completed_at INTEGER)");
  db.close();
  return result;
}

test("this session's tool_usage rows keep a quiet turn alive past the idle timeout", t => {
  const r = activityFixture(t).run("usage-activity", ["--timeout", "0", "--idle-timeout", "2"]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(JSON.parse(r.out).response, "NEW-ANSWER");
});

test("first token and completion on a single model row count as separate activity", t => {
  const r = activityFixture(t).run("usage-model", ["--timeout", "0", "--idle-timeout", "2"]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(JSON.parse(r.out).response, "NEW-ANSWER");
});

test("tool_usage rows for another session or an old record never extend the idle deadline", t => {
  for (const scenario of ["usage-other", "usage-stale"]) {
    const r = activityFixture(t).run(scenario, ["--timeout", "0", "--idle-timeout", "2"]);
    assert.equal(r.code, 1, scenario + ": " + r.out);
    assert.equal(JSON.parse(r.out).failureKind, "idle-timeout");
  }
});

test("an unchanged in-progress tool row does not postpone the idle deadline", t => {
  const r = activityFixture(t).run("usage-static", ["--timeout", "0", "--idle-timeout", "2"]);
  assert.equal(r.code, 1, r.out);
  assert.equal(JSON.parse(r.out).failureKind, "idle-timeout");
});

test("activity never extends a fixed ZCode deadline", t => {
  const r = fixture(t).run("pulses", ["--timeout", "1", "--idle-timeout", "2"]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.out).failureKind, "timeout");
});

test("reject invalid timeouts without starting a turn", t => {
  const {run} = fixture(t);
  for (const option of ["--timeout", "--idle-timeout"]) {
    for (const value of ["-1", "0.1", "86401"]) {
      assert.equal(run("noise", [option, value]).code, 5);
    }
  }
});
