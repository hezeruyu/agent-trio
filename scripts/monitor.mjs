// Optional local observer. A failed journal must never change the model result.
import { appendFileSync, mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { spawn } from "node:child_process";
import { desktopWindow, observerDirectory } from "./profile.mjs";
import { redact, resultMetrics } from "./metrics.mjs";

const ids = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const phases = new Set(["session","processing","command","files","search","tool","reply"]);
const names = { codex: "Codex", zcode: "ZCode", gemini: "Antigravity" };
const errors = ["", "执行失败或未收到回复", "会话被占用", "后端不可用", "调用链受限", "参数错误"];
const warn = () => console.error("Agent Trio: dashboard journal unavailable; continuing without tracking.");
const safe = value => typeof value === "string" ? redact(value).slice(0, 200) : null;

// The opt-in desktop app is an observer. Only the dispatch UUID crosses this
// boundary, never argv, the prompt, the caller's cwd or provider variables.
function wake(id, directory) {
  if (process.platform !== "win32" || process.env.AGENT_TRIO_WINDOW === "0") return;
  try {
    const app = desktopWindow();
    if (!app.enabled || !app.entry || app.history !== directory) return;
    const env = {};
    for (const name of ["SystemRoot","WINDIR","USERPROFILE","LOCALAPPDATA","APPDATA","TEMP","TMP",
      "ProgramFiles","ProgramFiles(x86)","ProgramW6432","HOMEDRIVE","HOMEPATH","COMSPEC","PATHEXT"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
    env.PATH = [path.join(env.SystemRoot,"System32"),path.join(env.SystemRoot,"System32","WindowsPowerShell","v1.0")].join(";");
    const worker = spawn(process.execPath, [app.entry,id], {
      cwd: app.base, env, stdio:"ignore", detached:true, windowsHide:true,
    });
    worker.on("error", () => {}).unref();
  } catch { /* The app is optional and cannot block or reject a turn. */ }
}

export function observeTurn(options, result, hop, started) {
  const dir = observerDirectory();
  if (!dir) return;
  const from = hop.chain.split("->").at(-2);
  if (!from) return; // No explicit or inherited sender. Do not invent a route.
  // Only the immediate child of dispatch.mjs can claim its externally owned journal.
  const [pid, owned] = (process.env.AGENT_TRIO_JOURNAL_OWNER ?? "").split(":");
  const wrapped = pid === String(process.ppid) && ids.test(owned);
  const id = wrapped ? owned : randomUUID();
  const parent = process.env.AGENT_TRIO_PARENT_ID;
  const directory = path.resolve(dir);
  const file = path.join(directory, id + ".jsonl");
  const line = (kind, fields) => JSON.stringify({
    version: 1, id, at: new Date().toISOString(), kind, ...fields,
  }) + "\n";
  if (!wrapped) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const title = options.title ? redact(options.title.trim()).slice(0, 120)
        : [names[from], "→", names[result.target], result.command === "resume" ? "续接" : "派单", id.slice(0, 6)].join(" ");
      writeFileSync(file, line("dispatch", {
        from, to: result.target, title, command: result.command,
        parentId: ids.test(parent) ? parent : null,
        requestedModel: safe(options.model), metadataOnly: true, timeoutSeconds: Number(options.timeout ?? 0),
        idleTimeoutSeconds: Number(options["idle-timeout"] ?? 0),
        launcherPid: process.pid, launcherStartedAt: new Date(started - process.uptime() * 1000).toISOString(),
      }) + line("process", { pid: process.pid }), { flag: "wx", mode: 0o600 });
    } catch { warn(); return; }
  }
  if (!wrapped && hop.depth === 1) wake(id, directory);
  result.dispatchId = id;
  Object.assign(hop.environment, {
    AGENT_TRIO_MONITOR: "1", AGENT_TRIO_DASHBOARD_DIR: directory, AGENT_TRIO_PARENT_ID: id,
  });
  // Record only allowlisted transitions, never raw events or client arguments.
  let previous, lastAt = 0, written = 0, disabled = false;
  function activity(phase) {
    if (disabled || (phase !== "heartbeat" && !phases.has(phase))) return;
    const now = Date.now();
    try {
      // Preserve liveness during long streams without replaying an identical
      // stage, recording content, or manufacturing activity from a timer.
      if (phase === "heartbeat" || phase === previous || written >= 96) {
        if (now - (lastAt || started) >= 30000) {
          appendFileSync(file, line("heartbeat", {}));
          lastAt = now;
        }
        return;
      }
      if (written >= 6 && now-lastAt < 750 && phase !== "reply") return;
      appendFileSync(file, line("activity", {phase}));
      written++;
      previous = phase;
      lastAt = now;
    } catch { disabled = true; warn(); }
  }
  return { activity, watch: cancel => watchCancellation(file, cancel), finish: () => {
    if (wrapped) return;
    try {
      appendFileSync(file, line("result", {
        ok: result.ok, exitCode: result.exitCode, ...resultMetrics(result),
        cancelled: result.cancelled === true,
        error: result.cancelled ? "已取消本地派单" : result.ok ? "" : (errors[result.exitCode] || errors[1]),
        modelId: safe(result.modelId), sessionId: safe(result.sessionId),
      }));
    } catch { warn(); }
  } };
}

// A local request is addressed to a single invocation, never to a PID from disk.
// The owning process removes the marker before it publishes a final result.
function watchCancellation(file, cancel) {
  const ready = file + ".ready";
  const request = file + ".cancel";
  try { writeFileSync(ready, "", {flag:"wx", mode:0o600}); }
  catch { warn(); return; }
  const timer = setInterval(() => {
    if (existsSync(request)) {
      clearInterval(timer);
      cancel();
    }
  }, 200);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const name of [ready, request]) {
      try { unlinkSync(name); } catch (e) { if (e.code !== "ENOENT") warn(); }
    }
  };
}
