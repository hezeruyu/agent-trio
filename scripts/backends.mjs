import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const home = os.homedir();
const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
const roamingAppData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
const codexHome = path.resolve(process.env.CODEX_HOME || path.join(home, ".codex"));
const zcodeSkill = fileURLToPath(new URL("./run-zcode.mjs", import.meta.url));
const codexReference = path.join(home, ".gemini", "config", "skills", "invoke-codex", "scripts", "run-codex.ps1");
const zcodeInstall = process.env.ZCODE_INSTALL_DIR?.trim() || path.join(localAppData, "Programs", "ZCode");
const zcodeEntry = path.join(zcodeInstall, "resources", "glm", "zcode.cjs");
const zcodeBuiltinConfig = path.join(zcodeInstall, "resources", "config", "provider", "zcode-builtin.json");
const zcodePersonalConfig = path.join(home, ".zcode", "v2", "provider_config.json");
// User-specific defaults live outside the managed Skill directories.
export function zcodeRoute(command, options, base = home, override = process.env.AGENT_TRIO_ZCODE_PROVIDER) {
  const model = options.model;
  if (model?.includes("/") || (command === "resume" && !model)) return {provider: options.provider, model};
  if (override?.trim()) return {provider: options.provider ?? override.trim(), model};
  const dir = path.join(base, ".agent-trio");
  const file = path.join(dir, "zcode-routing.json");
  const fallback = {provider: options.provider, model};
  if (!existsSync(dir)) return fallback;
  if (lstatSync(dir).isSymbolicLink()) invalid("Unsafe Agent Trio profile directory.");
  const info = lstatSync(file, {throwIfNoEntry: false});
  if (!info) return fallback;
  const bad = () => invalid("Invalid .agent-trio/zcode-routing.json. Check provider and model.");
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) bad();
  let config;
  try { config = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch { bad(); }
  const token = value => typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,159}$/u.test(value);
  if (!token(config?.provider) || !token(config?.model) ||
      (config.alias !== undefined && !token(config.alias)) ||
      Object.keys(config).some(k => !["provider","model","alias"].includes(k))) bad();
  const provider = options.provider ?? config.provider;
  const same = [config.provider,config.alias].some(x => x?.toLowerCase() === provider.toLowerCase());
  return {provider,model: model ?? (same && command === "exec" ? config.model : undefined)};
}
const codexModel = "gpt-6.3-astra";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const agyDocs = "https://antigravity.google/docs/cli/headless/";
const missingAgy = "Official agy CLI unavailable. Check AGENT_TRIO_AGY_EXE or install it via Google's Getting Started guide and sign in once; then run doctor. "
  + "Desktop agy-node.cmd is a Node launcher. ConversationService exposes creation and run state, with no documented final-response retrieval. "
  + `Headless CLI: ${agyDocs}`;

function isFile(file) {
  try { return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false; }
  catch { return false; }
}

function directories(root) {
  try { return readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()); }
  catch { return []; }
}

function searchDirectories() {
  // Never interpret a relative PATH entry as a trusted client in the project.
  return [...new Set((process.env.PATH ?? "").split(path.delimiter)
    .map(value => value.trim().replace(/^"|"$/g, ""))
    .filter(value => path.isAbsolute(value)))];
}

function findOnPath(name, suffixes = windows ? [".exe"] : [""]) {
  for (const directory of searchDirectories()) {
    for (const suffix of suffixes) {
      const candidate = path.join(directory, name + suffix);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

// Recognize the native binary shipped with the official npm package. Do not
// execute .cmd or .ps1 files or pass task arguments through the command shell.
export function findWindowsNpmCodex(roots, arch=process.arch) {
  const platform = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
  if (!platform) return null;
  const triple = platform + "-pc-windows-msvc";
  const suffix = path.join("vendor", triple, "codex", "codex.exe");
  for (const root of roots) {
    if (!path.isAbsolute(root) || !isFile(path.join(root, "codex.cmd"))) continue;
    const scope = path.join(root, "node_modules", "@openai");
    const cli = path.join(scope, "codex");
    const optional = "codex-win32-" + arch;
    for (const pkg of [path.join(cli, "node_modules", "@openai", optional), path.join(scope, optional), cli]) {
      const file = path.join(pkg, suffix);
      if (isFile(file)) return file;
    }
  }
  return null;
}

// If an operator pins a client, a bad path must not silently switch clients.
function pinned(name) {
  const file = process.env[name]?.trim();
  if (!file) return undefined;
  return path.isAbsolute(file) && (!windows || /\.exe$/i.test(file)) && isFile(file) ? file : null;
}

function codexBinary() {
  const selected = pinned("AGENT_TRIO_CODEX_EXE");
  if (selected !== undefined) return selected;
  const root = path.join(localAppData, "OpenAI", "Codex", "bin");
  const candidates = [path.join(root, "codex.exe"),
    ...directories(root).map((directory) => path.join(root, directory.name, "codex.exe"))];
  return candidates.filter(isFile).sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0]
    ?? findOnPath("codex")
    ?? (windows ? findWindowsNpmCodex(searchDirectories()) : null);
}

function agyBinary() {
  const selected = pinned("AGENT_TRIO_AGY_EXE");
  if (selected !== undefined) return selected;
  const candidates = windows ? [
    path.join(localAppData, "agy", "bin", "agy.exe"),
    path.join(localAppData, "Programs", "antigravity", "agy.exe"),
    path.join(localAppData, "Programs", "antigravity", "resources", "bin", "agy.exe"),
    path.join(roamingAppData, "Antigravity", "bin", "agy.exe"),
  ] : [path.join(home, ".local", "bin", "agy")];
  return findOnPath("agy") ?? candidates.find(isFile) ?? null;
}

function failure(error, exitCode = 1, details = {}) {
  return { ...details, ok: false, exitCode, error };
}

function success(details) {
  return { ...details, ok: true, exitCode: 0 };
}

function invalid(message) {
  throw Object.assign(new Error(message), { exitCode: 5 });
}

function choose(value, choices, option) {
  if (value !== undefined && !choices.includes(value)) {
    invalid(`--${option} accepts ${choices.join(", ")} for this backend.`);
  }
  return value;
}

function rejectOptions(options, names, target) {
  for (const name of names) {
    if (options[name] !== undefined) invalid(`--${name} is unavailable for ${target}.`);
  }
}

function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    // Only the root created by this invocation is eligible for tree cleanup.
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const stopped = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true, timeout: 5000,
    });
    if (stopped.status === 0) return;
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {}
  }
  child.kill("SIGKILL");
}

// Coarse public event types only. Never forward message contents to observers.
function activityOf(event, target) {
  if (target === "codex") {
    if (event.type === "thread.started") return "session";
    if (event.type === "turn.started") return "processing";
    if (!["item.started","item.completed"].includes(event.type)) return;
    switch (event.item?.type) {
      case "agent_message": return "reply";
      case "command_execution": return "command";
      case "file_change": return "files";
      case "web_search": return "search";
      case "mcp_tool_call":
      case "tool": return "tool";
    }
  } else {
    switch (event.event) {
      case "init": return "session";
      case "tool_call":
      case "tool_result": return "tool";
      case "message": return "processing";
      case "result": return event.result?.status === "SUCCESS" ? "reply" : undefined;
    }
  }
}

function runProcess(binary, args, { cwd, env, input, onLine, onEvent, timeout = 15, idleTimeout = 0, onPhase, watch } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stopReason = null;
    let spawnError = null;
    const child = spawn(binary, args, {
      cwd, env, stdio: onPhase ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"], windowsHide: true, detached: !windows,
    });
    const cancel = (reason) => {
      if (stopReason) return;
      stopReason = reason;
      stopChild(child);
    };
    let unwatch = child.pid && watch?.(() => {
      if (child.exitCode === null && child.signalCode === null) cancel("cancelled");
    });
    const interrupt = () => cancel("interrupted");
    const timer = timeout ? setTimeout(() => cancel("timed out"), timeout * 1000) : null;
    // A quiet backend is not necessarily stuck. Only enforce silence when explicitly requested.
    const idle = idleTimeout ? setTimeout(() => cancel("idle timeout"), idleTimeout * 1000) : null;
    const pulse = () => {
      if (!stopReason && child.exitCode === null && child.signalCode === null) idle?.refresh();
    };
    if (onPhase) child.on("message", phase => {
      if (phase === "heartbeat") { pulse(); return onPhase(phase); }
      if (phase !== "session" && phase !== "processing" && phase !== "reply") return;
      pulse();
      onPhase(phase);
    });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    child.on("error", (error) => { spawnError = error.code ?? "spawn failed"; });
    child.stdin.on("error", () => {}); // The backend can exit before consuming stdin.
    // Agent streams can contain every tool result and incremental token. Keep
    // only the few final events we need. Never retain the full NDJSON transcript.
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-65536);
    });
    child.stdout.on("error", () => cancel("output unavailable"));
    child.stderr.on("error", () => {});
    if (onLine || onEvent) {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("error", () => cancel("output unavailable"));
      lines.on("line", line => {
        if (onLine) onLine(line, child.stdin);
        if (onEvent) {
          const event = parseJson(line);
          if (event && typeof event === "object") {
            if (typeof event.type === "string" || typeof event.event === "string") pulse();
            onEvent(event);
          }
        }
      });
    } else {
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    }
    // A client may start a worker that inherits one of its output handles.
    // The actual process can exit well before Node emits "close". Stop the
    // turn deadline at exit, then allow buffered output to drain for a short,
    // bounded interval. Never act on the exited process's PID again.
    let releasePipes;
    child.once("exit", () => {
      clearTimeout(timer);
      clearTimeout(idle);
      unwatch?.();
      unwatch = null;
      releasePipes = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1000);
      releasePipes.unref();
    });
    child.once("close", (code) => {
      unwatch?.();
      clearTimeout(timer);
      clearTimeout(idle);
      clearTimeout(releasePipes);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      // A normal exit that beat the stop request still owns the result.
      if (code === 0 && stopReason === "cancelled") stopReason = null;
      resolve({ code, stdout, stderr, stopReason, spawnError });
    });
    if (onLine) child.stdin.write(input, "utf8");
    else child.stdin.end(input, "utf8");
  });
}

function backendFailure(name, run, extra = {}) {
  const { code, stopReason, spawnError, stderr } = run;
  const { diagnostic: backendMessage, ...metadata } = extra;
  const details = { ...metadata, backendExitCode: code ?? null };
  if (stopReason === "cancelled" && code !== 0) {
    return failure("Local dispatch cancelled.", 6, { ...details, cancelled: true });
  }
  if (stopReason) return failure(`${name} ${stopReason}.`, 1,
    { ...details, failureKind: stopReason === "idle timeout" ? "idle-timeout" : stopReason === "timed out" ? "timeout" : "interrupted" });
  if (spawnError) return failure(`${name} could not start (${spawnError}).`, 1, { ...details, failureKind: "launch" });
  const diagnostic = `${stderr}\n${backendMessage ?? ""}`;
  if ((code === 2 && /lock|active|in use/i.test(diagnostic))
      || /(?:session|conversation|thread).{0,140}(?:currently locked|already active|already open|locked by|writer lock)/i.test(diagnostic)) {
    return failure(`${name} session is active or locked. Retry after its owner closes it.`, 2, details);
  }
  const reasons = [
    [/\b429\b|rate.limit|usage.limit|quota.exceeded/i, "rate limit or quota reached", "limit"],
    [/\b401\b|\b403\b|not logged in|authentication required|unauthorized|invalid api key/i, "authentication or access required", "auth"],
    [/\b1113\b|insufficient (?:balance|credits)/i, "provider balance is insufficient", "balance"],
    [/turn timed out|deadline exceeded/i, "turn timed out", "timeout"],
    [/failed to refresh|failed to connect|timed out|timeout|network error|transport error|reconnecting/i, "network or transport failure", "network"],
    [/unknown (?:provider|model)|invalid model selection|model .+ not found/i, "provider or model unavailable; check list-models", "model"],
    [/error loading config|invalid (?:type|value).*config|failed to parse config/i, "invalid backend configuration", "config"],
  ];
  const [,reason,failureKind] = reasons.find(([pattern]) => pattern.test(diagnostic)) ?? [];
  return failure(`${name} failed${code === null ? "" : ` (backend exit ${code})`}${reason ? `: ${reason}` : ""}.`, 1, { ...details, failureKind });
}

function parseJson(text) {
  try { return JSON.parse(text.trim()); } catch { return null; }
}

async function codexQuery(method, params, cwd) {
  const binary = codexBinary();
  const initialize = { id: 1, method: "initialize", params: {
    clientInfo: { name: "agent-trio", title: "Agent Trio", version: "1.0.0" }, capabilities: null,
  } };
  const message = (body) => JSON.stringify(body) + "\n";
  let reply;
  const run = await runProcess(binary, ["app-server", "--listen", "stdio://"], {
    cwd, input: message(initialize),
    onLine(line, input) {
      const event = parseJson(line);
      if (event?.id === 1 && event.result) {
        input.write(message({ method: "initialized" }) + message({ id: 2, method, params }));
      } else if (event?.id === 2 || (event?.id === 1 && event.error)) {
        reply = event;
        input.end();
      }
    },
  });
  return { run, reply };
}

function matchingRollout(id) {
  if (!uuid.test(id)) return null;
  const walk = (root) => {
    if (!existsSync(root)) return null;
    const entries = readdirSync(root, { withFileTypes: true });
    const file = entries.find((item) => item.isFile() && item.name.toLowerCase().endsWith(`-${id.toLowerCase()}.jsonl`));
    if (file) return path.join(root, file.name);
    for (const item of entries.filter((entry) => entry.isDirectory()).reverse()) {
      const match = walk(path.join(root, item.name));
      if (match) return match;
    }
    return null;
  };
  return walk(path.join(codexHome, "sessions")) ?? walk(path.join(codexHome, "archived_sessions"));
}

async function codexTurnMetadata(id, started) {
  const file = id && matchingRollout(id);
  if (!file) return {};
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const metadata = {};
  try {
    for await (const line of lines) {
      if (/"type"\s*:\s*"session_meta"/.test(line)) {
        const event = parseJson(line);
        if (event?.type === "session_meta") metadata.cwd = event.payload?.cwd;
        if (!started) break;
      }
      if (started && /"type"\s*:\s*"turn_context"/.test(line)) {
        const event = parseJson(line);
        if (event?.type === "turn_context" && Date.parse(event.timestamp) >= started - 1000) {
          metadata.modelId = event.payload?.model;
          metadata.reasoningLevel = event.payload?.effort;
        }
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return metadata;
}

async function codexLocks(ids) {
  const lockPaths = ids.map((id) => path.join(codexHome, "thread-writer-locks", `${id}.lock`));
  if (!windows || !lockPaths.some(existsSync)) return new Set();
  // Same exclusive-open check as invoke-codex. Pass paths as data, never as shell code.
  const script = `
    $ProgressPreference = 'SilentlyContinue'
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    $paths = @(ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd()))
    for ($i = 0; $i -lt $paths.Count; $i++) {
      if (-not (Test-Path -LiteralPath $paths[$i])) { continue }
      try {
        $file = [System.IO.File]::Open($paths[$i], 'Open', 'ReadWrite', 'None')
        $file.Dispose()
      } catch { [Console]::WriteLine($i) }
    }
  `;
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = await runProcess(shell, [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { input: JSON.stringify(lockPaths) });
  if (run.code !== 0 || run.stopReason || run.stderr.trim()) {
    throw new Error("Could not check Codex writer locks.");
  }
  return new Set(run.stdout.trim().split(/\r?\n/)
    .filter((line) => /^\d+$/.test(line)).map((line) => ids[Number(line)]));
}

const httpsProvider = [
  "model_provider=openai-https",
  "model_providers.openai-https.name=OpenAI-HTTPS",
  "model_providers.openai-https.base_url=https://chatgpt.com/backend-api/codex",
  "model_providers.openai-https.wire_api=responses",
  "model_providers.openai-https.requires_openai_auth=true",
  "model_providers.openai-https.supports_websockets=false",
];

async function runCodex(context) {
  const { command, options, timeout, limit, env, started } = context;
  const binary = codexBinary();
  if (!binary) return failure("Codex CLI not found. Check AGENT_TRIO_CODEX_EXE, the desktop installation or PATH.", 3);
  if (command === "list-models") {
    const provider = choose(options.provider, ["openai-https", "openai"], "provider") ?? "openai-https";
    const run = await runProcess(binary, ["debug", "models", "--bundled"]);
    const models = parseJson(run.stdout)?.models;
    if (run.code !== 0 || !Array.isArray(models)) return backendFailure("Codex model catalog", run);
    return success({ source: "bundled-catalog", models: models.map((model) => ({
      providerId: provider, modelId: model.slug, name: model.display_name,
      recommended: model.slug === codexModel,
      defaultReasoning: model.slug === codexModel ? "high" : model.default_reasoning_level,
      reasoningLevels: model.supported_reasoning_levels?.map((level) => level.effort),
    })) });
  }
  if (command === "list-sessions") {
    const search = options.search;
    const { run, reply } = await codexQuery("thread/list", {
      limit, ...(options.cwd ? { cwd: context.cwd } : {}),
      ...(search && (uuid.test(search) ? { includedThreadIds: [search] } : { searchTerm: search })),
      modelProviders: [], sortKey: "updated_at",
      sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
    }, context.cwd);
    if (run.code !== 0 || run.stopReason || !Array.isArray(reply?.result?.data)) {
      return backendFailure("Codex session list", run, { diagnostic: reply?.error?.message });
    }
    const rows = reply.result.data.filter((row) => uuid.test(row.id));
    const locked = await codexLocks(rows.map((row) => row.id));
    return success({ sessions: rows.map((row) => ({
      sessionId: row.id, title: row.name, cwd: row.cwd,
      updatedAt: new Date(row.updatedAt * 1000).toISOString(),
      providerId: row.modelProvider, modelId: row.model,
      aliveLock: locked.has(row.id) || row.status?.type === "active",
    })) });
  }

  rejectOptions(options, ["disallowed-tools"], "codex");
  const providerId = options.provider ?? "openai-https";
  const model = options.model ?? codexModel;
  const reasoning = choose(options.reasoning?.toLowerCase(),
    ["low", "medium", "high", "xhigh", "ultra", "persistent", "max"], "reasoning") ?? "high";
  const serviceTier = choose(options["service-tier"], ["default", "fast"], "service-tier");
  // Preserve the original CLI contract when the caller omits the mode.
  // The dashboard always specifies a mode and defaults to read-only.
  const permissionMode = choose(options["permission-mode"],
    command === "resume" ? ["full-access"] : ["read-only", "workspace-write", "full-access"],
    "permission-mode") ?? "full-access";
  const sessionId = options["session-id"];
  let cwd = context.cwd;
  if (command === "resume") {
    if (!uuid.test(sessionId)) invalid("Codex resume requires a session UUID.");
    if ((await codexLocks([sessionId])).has(sessionId)) {
      return failure("Codex session currently has a writer lock.", 2, { sessionId });
    }
    if (!options.cwd) {
      cwd = (await codexTurnMetadata(sessionId)).cwd;
      if (!cwd) invalid("Original Codex workspace is unavailable from session metadata. Supply --cwd.");
    }
  }
  const prompt = await context.readPrompt();
  const args = ["exec"];
  if (sessionId) args.push("resume", "--all");
  args.push("--json", "--skip-git-repo-check");
  if (permissionMode === "full-access") args.push("--dangerously-bypass-approvals-and-sandbox");
  else args.push("--sandbox", permissionMode);
  args.push("-m", model);
  const configs = [
    `model_reasoning_effort=${reasoning}`,
    ...(providerId === "openai-https" ? httpsProvider : [`model_provider=${JSON.stringify(providerId)}`]),
    ...Object.entries(context.hopEnv).map(([key, value]) =>
      `shell_environment_policy.set.${key}=${JSON.stringify(value)}`),
  ];
  if (serviceTier) configs.push(`service_tier=${serviceTier}`);
  for (const config of configs) args.push("-c", config);
  if (options["no-system-proxy-fallback"]) args.push("--disable", "system_proxy_fallback");
  if (sessionId) args.push(sessionId);
  args.push("-");
  let threadId, response, completed, diagnostic;
  const run = await runProcess(binary, args, {
    cwd, env, timeout, input: prompt, idleTimeout: context.idleTimeout, watch: context.watch,
    onEvent(event) {
      context.activity?.(activityOf(event, "codex") ?? (typeof event.type === "string" ? "heartbeat" : undefined));
      if (event.type === "thread.started") threadId ??= event.thread_id;
      if (event.type === "item.completed" && event.item?.type === "agent_message") response = event.item.text;
      if (event.type === "turn.completed") completed = event;
      if (event.type === "error" || event.type === "turn.failed") diagnostic = event.message ?? event.error?.message;
    },
  });
  const id = threadId ?? sessionId;
  const details = { sessionId: id, cwd, providerId, requestedModel: model,
    requestedReasoning: reasoning, serviceTier: serviceTier ?? null, permissionMode };
  if (run.code !== 0 || run.stopReason || !completed || typeof response !== "string" || !response.trim()) {
    return backendFailure("Codex", run, { ...details, diagnostic });
  }
  let metadata = {};
  try { metadata = await codexTurnMetadata(id, started); } catch {}
  return success({ ...details, modelId: metadata.modelId ?? null, modelSource: metadata.modelId ? "reported" : null, reasoningLevel: metadata.reasoningLevel ?? null,
    backendExitCode: run.code, response, usage: completed.usage });
}

function zcodeDependencies() {
  if (Number(process.versions.node.split(".")[0]) < 24) return "ZCode requires Node.js 24+.";
  if (![zcodeSkill, zcodeEntry, zcodeBuiltinConfig, zcodePersonalConfig].every(isFile)) {
    return "ZCode CLI, configured provider store or the bundled ZCode adapter is missing.";
  }
  return null;
}

function zcodeCommand(args, settings) {
  return runProcess(process.execPath, [zcodeSkill, ...args, "--json"], settings);
}

async function runZCode(context) {
  const { command, options, env, limit, timeout } = context;
  const unavailable = zcodeDependencies();
  if (unavailable) return failure(unavailable, 3);
  const args = [command];
  if (command === "list-sessions") {
    args.push("--limit", String(limit));
    if (options.cwd) args.push("--cwd", context.cwd);
    if (options.search) args.push("--search", options.search);
  }
  if (!context.isTurn) {
    const run = await zcodeCommand(args);
    const rows = parseJson(run.stdout);
    if (run.code !== 0 || !Array.isArray(rows)) return backendFailure("ZCode", run);
    if (command === "list-sessions") return success({ sessions: rows });
    const provider = options.provider?.toLowerCase();
    const models = provider ? rows.filter((row) =>
      [row.providerId, row.providerName, row.templateId].some((value) => value?.toLowerCase() === provider)) : rows;
    return success({ models });
  }
  rejectOptions(options, ["service-tier", "no-system-proxy-fallback"], "zcode");
  choose(options["permission-mode"], ["yolo", "build", "edit", "plan", "guarded"], "permission-mode");
  const sessionId = options["session-id"];
  if (sessionId && !sessionId.startsWith("sess_")) invalid("ZCode resume requires a sess_ session ID.");
  if (sessionId) args.push("--session-id", sessionId);
  if (options.cwd || command === "exec") args.push("--cwd", context.cwd);
  const qualifiedModel = options.model?.includes("/");
  if (options.provider && qualifiedModel) invalid("Use --provider or provider/model syntax for ZCode.");
  const {provider, model} = zcodeRoute(command, options);
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  for (const key of ["reasoning", "permission-mode", "disallowed-tools"]) {
    if (options[key] !== undefined) args.push(`--${key}`, options[key]);
  }
  const prompt = await context.readPrompt();
  args.push("--prompt-stdin", "--timeout", String(timeout));
  // A session can keep using tools without streaming state.updated.
  if (context.idleTimeout) args.push("--activity-poll-ms", String(Math.min(5000, context.idleTimeout * 200)));
  const run = await zcodeCommand(args, { env, input: prompt, timeout: timeout ? timeout + 10 : 0,
    idleTimeout: context.idleTimeout, watch: context.watch,
    onPhase: context.activity ?? (context.idleTimeout ? () => {} : undefined),
  });
  const reply = parseJson(run.stdout);
  const usage = reply?.usage;
  const details = {
    sessionId: reply?.sessionId ?? sessionId, cwd: reply?.cwd,
    providerId: reply?.providerId ?? null, modelId: usage?.modelId ?? reply?.modelId ?? null,
    modelSource: usage?.modelId ? "reported" : reply?.modelId ? "requested" : null,
    requestedModel: model ?? null,
    reasoningLevel: reply?.reasoningLevel ?? null, permissionMode: reply?.permissionMode ?? null,
    usage: usage ? {
      status: usage.status, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens, cacheReadTokens: usage.cacheReadTokens,
    } : null,
  };
  if (run.code !== 0 || run.stopReason || !reply?.ok || typeof reply.response !== "string" || !reply.response.trim()) {
    return backendFailure("ZCode", run, { ...details, diagnostic: reply?.error });
  }
  return success({ ...details, backendExitCode: run.code, response: reply.response });
}

// Resolve before journaling so the dashboard also sees the requested model.
// Resuming without an explicit model must preserve the existing session.
export function agyModel(command, options) {
  const neon = "gemini-pro-orchestrator-neon";
  const model = options.model ?? (command === "exec" ? neon : undefined);
  if (model === "orchestrator-neon-high" || model === neon + "-high") {
    invalid("Use --model " + neon + " without --reasoning. gemini-4-neon-high is a different model.");
  }
  if (model === neon && options.reasoning !== undefined) {
    invalid(neon + " does not support --reasoning. Omit it or explicitly select a compatible --model.");
  }
  return model;
}

async function runGemini(context) {
  const { command, options, cwd, env, limit, timeout } = context;
  const binary = agyBinary();
  if (!binary) return failure(missingAgy, 3);
  if (!context.isTurn) {
    if (command === "list-models") rejectOptions(options, ["provider"], "gemini");
    else rejectOptions(options, ["search", "cwd"], "gemini");
    const args = command === "list-models" ? ["models"] : ["conversations", "list", "--limit", String(limit)];
    const run = await runProcess(binary, args);
    if (run.code !== 0 || run.stopReason) return backendFailure("Antigravity CLI", run);
    return success({ backend: "agy", nativeText: run.stdout.trim() });
  }
  rejectOptions(options, ["provider", "service-tier", "disallowed-tools", "no-system-proxy-fallback"], "gemini");
  const mode = choose(options["permission-mode"], ["plan", "auto", "accept-edits"], "permission-mode");
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--print-timeout", `${timeout}s`];
  if (mode) args.push("--mode", mode);
  if (options.model) args.push("--model", options.model);
  if (options.reasoning) args.push("--effort", options.reasoning);
  if (options["session-id"]) {
    if (!uuid.test(options["session-id"])) invalid("Antigravity resume requires a conversation UUID.");
    args.push("--conversation", options["session-id"]);
  }
  const prompt = await context.readPrompt();
  const input = JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
  let init, reply;
  const run = await runProcess(binary, args, {
    cwd, env, input, timeout: timeout ? timeout + 10 : 0, idleTimeout: context.idleTimeout, watch: context.watch,
    onEvent(event) {
      context.activity?.(activityOf(event, "gemini") ?? (typeof event.event === "string" ? "heartbeat" : undefined));
      if (event.event === "init") init ??= event.init;
      if (event.event === "result") reply = event.result;
    },
  });
  const details = {
    backend: "agy", cwd, sessionId: reply?.conversation_id ?? options["session-id"],
    requestedModel: options.model ?? null, modelId: init?.model ?? null, modelSource: init?.model ? "reported" : null,
    permissionMode: init?.permission_mode ?? mode ?? null, usage: reply?.usage ?? null,
  };
  if (run.code !== 0 || run.stopReason || reply?.status !== "SUCCESS" || typeof reply.response !== "string" || !reply.response.trim()) {
    return backendFailure("Antigravity CLI", run, { ...details, diagnostic: reply?.error });
  }
  return success({ ...details, backendExitCode: run.code, response: reply.response });
}

async function doctorCodex() {
  const binary = codexBinary();
  if (!binary) return { ready: false, status: "missing", detail: "No Codex executable found. Check AGENT_TRIO_CODEX_EXE or PATH." };
  const [version, login] = await Promise.all([
    runProcess(binary, ["--version"]), runProcess(binary, ["login", "status"]),
  ]);
  const release = version.stdout.match(/codex-cli [\w.-]+/)?.[0] ?? "Codex CLI";
  const ready = version.code === 0 && login.code === 0;
  return { ready, status: ready ? "ready" : "check-login", binary,
    referencePresent: isFile(codexReference),
    detail: `${release}; ${ready ? "native login status OK" : "check native CLI and login"}; default ${codexModel}/high via HTTPS.` };
}

async function doctorZCode() {
  const unavailable = zcodeDependencies();
  if (unavailable) return { ready: false, status: "missing", detail: unavailable };
  const run = await zcodeCommand(["list-models"]);
  const rows = parseJson(run.stdout);
  const {provider:zcodeProvider,model:defaultModel} = zcodeRoute("exec", {});
  const match = Array.isArray(rows) && rows.find((model) =>
    model.enabled && (!defaultModel || model.modelId.toLowerCase()===defaultModel.toLowerCase()) && (!zcodeProvider || [model.providerId, model.providerName, model.templateId].some(
      (value) => value?.toLowerCase() === zcodeProvider.toLowerCase())));
  return { ready: Boolean(match && run.code === 0), status: match && run.code === 0 ? "ready" : "check-catalog",
    detail: match && run.code === 0 ? `Node ${process.version}; enabled ZCode model ${match.modelId}.`
      : "The ZCode adapter did not report an enabled model for the configured provider. Check list-models.",
    entrypoint: zcodeEntry, helper: zcodeSkill };
}

async function doctorGemini() {
  const binary = agyBinary();
  const geminiCli = findOnPath("gemini", windows ? [".exe", ".cmd", ".ps1"] : [""])
    ?? (isFile(path.join(roamingAppData, "npm", "gemini.cmd")) ? path.join(roamingAppData, "npm", "gemini.cmd") : null);
  const desktop = isFile(path.join(localAppData, "Programs", "antigravity", "Antigravity.exe"));
  const desktopNodeLauncher = isFile(path.join(roamingAppData, "Antigravity", "bin", "agy-node.cmd"));
  const facts = { binary, geminiCli, desktop, desktopNodeLauncher };
  if (!binary) return { ...facts, ready: false, status: "agy-missing", detail: missingAgy };
  const run = await runProcess(binary, ["--help"]);
  const help = `${run.stdout}\n${run.stderr}`;
  const ready = run.code === 0 && help.includes("--input-format") && help.includes("--output-format");
  return { ...facts, ready, status: ready ? "cli-ready" : "check-cli-version",
    detail: ready ? "Official agy CLI advertises headless I/O. Cached sign-in is checked by the first model turn."
      : "Upgrade the official agy CLI to a release with the documented headless stream JSON flags." };
}

export const backends = {
  codex: { run: runCodex, doctor: doctorCodex },
  zcode: { run: runZCode, doctor: doctorZCode },
  gemini: { run: runGemini, doctor: doctorGemini },
};

export async function doctor() {
  const checks = await Promise.allSettled(Object.values(backends).map((backend) => backend.doctor()));
  return Object.fromEntries(Object.keys(backends).map((target, index) => [
    target, checks[index].status === "fulfilled" ? checks[index].value
      : { ready: false, status: "probe-failed", detail: "The local runtime probe failed." },
  ]));
}
