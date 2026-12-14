#!/usr/bin/env node
/**
 * Invoke local ZCode via its built-in `app-server --stdio` NDJSON RPC protocol.
 * Supports: list-models, list-sessions, exec, resume.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const VALID_MODES = new Set(["yolo", "build", "edit", "plan", "guarded"]);
const VALID_SURFACES = new Set(["terminal", "desktop"]);
const VALID_RUNTIMES = new Set(["node", "electron"]);
const MAX_REASONING_MODELS = new Set(["minimax-m4", "kimi-k3.1-pro"]);

function getPaths() {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const installRoot =
    process.env.ZCODE_INSTALL_DIR?.trim() ||
    path.join(localAppData, "Programs", "ZCode");
  return {
    installRoot,
    zcodeExe: path.join(installRoot, "ZCode.exe"),
    zcodeCjs: path.join(installRoot, "resources", "glm", "zcode.cjs"),
    builtinProviderCfg: path.join(
      installRoot,
      "resources",
      "config",
      "provider",
      "zcode-builtin.json"
    ),
    personalProviderCfg: path.join(
      os.homedir(),
      ".zcode",
      "v2",
      "provider_config.json"
    ),
    dbPath: path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite"),
  };
}

function assertFileExists(filePath, label, hint) {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `${label} not found at "${filePath}".${hint ? " " + hint : ""}`
    );
  }
}

function printHelp() {
  console.log(`Usage:
  node run-zcode.mjs <command> [options]

Commands:
  list-models       List configured providers, models, and reasoning levels (safe metadata only)
  list-sessions     List persisted ZCode sessions and live runtime locks
  exec              Run a new ZCode session non-interactively
  resume            Resume an existing ZCode session

Options (exec / resume):
  --cwd <dir>                   Working directory (exec default: cwd; resume default: session dir)
  --prompt <text>               Prompt text
  --prompt-file <path>          Read UTF-8 prompt text from file
  --prompt-stdin                Read UTF-8 prompt text from stdin
  --model <id|provider/id>      Model ID or providerId/modelId
  --provider <id|name>          Provider ID or display name
  --reasoning <level>           Reasoning level (e.g. Low, Medium, High, Xhigh, Max, disabled)
  --permission-mode <mode>      yolo | build | edit | plan | guarded (exec default: yolo)
  --disallowed-tools <list>     Comma or space separated tool names to deny
  --attach <path>               Attach a local file (repeatable)
  --surface <terminal|desktop>  Presentation surface (default: terminal)
  --runtime <node|electron>     Host runtime (default: node)
  --output-last-message <path>  Write final assistant reply UTF-8 to file
  --timeout <seconds>           Turn timeout in seconds (default: 0, no total limit)
  --json                        Emit machine-readable JSON output

Options (resume):
  --session-id <sess_...>       Target session ID (required)

Options (list-sessions):
  --limit <N>                   Max rows (default: 10)
  --search <text>               Filter by session ID, title, or directory
  --cwd <dir>                   Filter by exact directory
  --json                        Emit JSON`);
}

function loadSafeCatalog(personalProviderCfg) {
  assertFileExists(
    personalProviderCfg,
    "Personal provider config",
    "Launch ZCode Desktop at least once and configure a provider."
  );
  const parsed = JSON.parse(fs.readFileSync(personalProviderCfg, "utf8"));
  const cfg = parsed?.config || {};
  const providerOrder = Array.isArray(cfg.providerOrder) ? cfg.providerOrder : [];
  const providerRules = Array.isArray(cfg.providerConfigRules?.providerRules)
    ? cfg.providerConfigRules.providerRules
    : [];
  const modelRules = Array.isArray(cfg.modelConfigRules?.providerModelRules)
    ? cfg.modelConfigRules.providerModelRules
    : [];

  const ruleByProvider = new Map();
  for (const pr of providerRules) {
    if (pr?.providerId) ruleByProvider.set(pr.providerId, pr);
  }

  const orderedProviderIds = [
    ...providerOrder,
    ...providerRules
      .map((r) => r?.providerId)
      .filter((id) => id && !providerOrder.includes(id)),
  ];

  const entries = [];
  for (const pid of orderedProviderIds) {
    const pr = ruleByProvider.get(pid);
    if (!pr) continue;
    const pCfg = pr.config || {};
    const providerName = pr.providerName || pr.templateId || pid;
    const templateId = pr.templateId || null;
    const apiType = pCfg.api?.type || null;

    const pModelRules = modelRules.filter((m) => m?.providerId === pid);
    const modelOrder = Array.isArray(pCfg.modelOrder) ? pCfg.modelOrder : [];
    const personalIds = Array.isArray(pCfg.personalModelIds)
      ? pCfg.personalModelIds
      : [];
    const candidateIds = [
      ...new Set([
        ...modelOrder,
        ...personalIds,
        ...pModelRules.map((m) => m.modelId).filter(Boolean),
      ]),
    ];

    for (const mid of candidateIds) {
      const mr = pModelRules.find((m) => m.modelId === mid);
      const enabled = mr?.config?.enabled !== false;
      const reasoningLevels =
        mr?.config?.optionSpecs?.reasoningLevel?.values || [];
      entries.push({
        orderIndex: entries.length,
        providerId: pid,
        providerName,
        templateId,
        apiType,
        modelId: mid,
        enabled,
        reasoningLevels: [...reasoningLevels],
      });
    }
  }
  return entries;
}

function resolveModelSelection(
  catalog,
  { modelArg, providerArg, reasoningArg, applyDefaultReasoning = false }
) {
  let targetProvider = providerArg?.trim() || "";
  let targetModel = modelArg?.trim() || "";

  if (targetModel && targetModel.includes("/") && !targetProvider) {
    const slashIdx = targetModel.indexOf("/");
    targetProvider = targetModel.slice(0, slashIdx).trim();
    targetModel = targetModel.slice(slashIdx + 1).trim();
  }

  const matchesProvider = (entry, q) => {
    if (!q) return true;
    const ql = q.toLowerCase();
    return (
      entry.providerId.toLowerCase() === ql ||
      entry.providerName.toLowerCase() === ql ||
      (entry.templateId && entry.templateId.toLowerCase() === ql)
    );
  };

  let matched = null;
  if (!targetModel) {
    const pool = catalog.filter(
      (e) => e.enabled && matchesProvider(e, targetProvider)
    );
    if (pool.length === 0) {
      throw new Error(
        targetProvider
          ? `No enabled models found for provider "${targetProvider}". Run list-models to inspect available models.`
          : "No enabled models found in provider_config.json. Pass --model explicitly or enable a model in ZCode."
      );
    }
    matched = pool[0];
  } else {
    const exact = catalog.filter(
      (e) =>
        e.modelId.toLowerCase() === targetModel.toLowerCase() &&
        matchesProvider(e, targetProvider)
    );
    if (exact.length === 1) {
      matched = exact[0];
    } else if (exact.length > 1) {
      const enabledExact = exact.filter((e) => e.enabled);
      if (enabledExact.length === 1) {
        matched = enabledExact[0];
      } else if (enabledExact.length > 1) {
        matched = enabledExact[0];
      } else {
        throw new Error(
          `Model "${targetModel}" matches multiple disabled providers (${exact
            .map((e) => e.providerId)
            .join(", ")}). Pass --provider explicitly.`
        );
      }
    } else if (targetProvider) {
      // Allow explicit provider + custom modelId if provider exists in catalog
      const provEntry = catalog.find((e) => matchesProvider(e, targetProvider));
      if (!provEntry) {
        throw new Error(
          `Unknown provider "${targetProvider}". Run list-models to inspect configured providers.`
        );
      }
      matched = {
        providerId: provEntry.providerId,
        providerName: provEntry.providerName,
        modelId: targetModel,
        enabled: true,
        reasoningLevels: [],
      };
    } else {
      throw new Error(
        `Model "${targetModel}" not found in provider_config.json. Run list-models to inspect configured models.`
      );
    }
  }

  let normalizedReasoning = reasoningArg?.trim() || "";
  if (!normalizedReasoning && applyDefaultReasoning) {
    normalizedReasoning = MAX_REASONING_MODELS.has(
      matched.modelId.toLowerCase()
    )
      ? "max"
      : "high";
  }
  if (normalizedReasoning && matched.reasoningLevels.length > 0) {
    const found = matched.reasoningLevels.find(
      (v) => v.toLowerCase() === normalizedReasoning.toLowerCase()
    );
    if (found) {
      normalizedReasoning = found;
    }
  }

  return {
    providerId: matched.providerId,
    providerName: matched.providerName,
    modelId: matched.modelId,
    reasoningLevel: normalizedReasoning || undefined,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function openDbReadOnly(dbPath) {
  assertFileExists(
    dbPath,
    "ZCode session SQLite database",
    "Run ZCode at least once to initialize ~/.zcode/cli/db/db.sqlite."
  );
  return new DatabaseSync(dbPath, { readOnly: true });
}

function getSessionLockInfo(db, sessionId) {
  const rows = db
    .prepare(
      "SELECT session_id, owner_id, process_id FROM session_runtime_presence WHERE session_id = ?"
    )
    .all(sessionId);
  for (const r of rows) {
    if (isPidAlive(r.process_id)) {
      return { aliveLock: true, ownerPid: r.process_id, ownerId: r.owner_id };
    }
  }
  return {
    aliveLock: false,
    ownerPid: rows[0]?.process_id ?? null,
    ownerId: rows[0]?.owner_id ?? null,
  };
}

function cmdListModels(paths, args) {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false } },
    strict: true,
  });
  const catalog = loadSafeCatalog(paths.personalProviderCfg);
  if (values.json) {
    console.log(JSON.stringify(catalog, null, 2));
    return 0;
  }
  if (catalog.length === 0) {
    console.log("No models configured.");
    return 0;
  }
  for (const item of catalog) {
    const status = item.enabled ? "enabled" : "disabled";
    const levels = item.reasoningLevels.length
      ? item.reasoningLevels.join(",")
      : "-";
    console.log(
      `${item.modelId.padEnd(24)} | ${item.providerId.padEnd(36)} | ${item.providerName.padEnd(18)} | ${status.padEnd(8)} | reasoning=[${levels}]`
    );
  }
  return 0;
}

function cmdListSessions(paths, args) {
  const { values } = parseArgs({
    args,
    options: {
      limit: { type: "string", default: "10" },
      search: { type: "string" },
      cwd: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  const limit = Math.max(1, Number.parseInt(values.limit, 10) || 10);
  const db = openDbReadOnly(paths.dbPath);
  try {
    const where = [];
    const params = [];
    if (values.cwd) {
      where.push("directory = ?");
      params.push(path.resolve(values.cwd));
    }
    if (values.search) {
      where.push("(id LIKE ? OR title LIKE ? OR directory LIKE ?)");
      const pat = `%${values.search}%`;
      params.push(pat, pat, pat);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT id, directory, title, last_outcome, time_created, time_updated FROM session ${whereSql} ORDER BY time_updated DESC LIMIT ?`
      )
      .all(...params, limit);

    const presenceRows = db
      .prepare("SELECT session_id, owner_id, process_id FROM session_runtime_presence")
      .all();
    const presenceMap = new Map();
    for (const p of presenceRows) {
      if (!presenceMap.has(p.session_id)) presenceMap.set(p.session_id, []);
      presenceMap.get(p.session_id).push(p);
    }

    const usageStmt = db.prepare(
      "SELECT provider_id, model_id, variant, status FROM model_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 1"
    );

    const enriched = rows.map((r) => {
      const locks = presenceMap.get(r.id) || [];
      const live = locks.find((l) => isPidAlive(l.process_id));
      const usage = usageStmt.get(r.id) || null;
      return {
        sessionId: r.id,
        directory: r.directory,
        title: r.title,
        lastOutcome: r.last_outcome,
        updatedAt: new Date(r.time_updated).toISOString(),
        aliveLock: Boolean(live),
        ownerPid: live ? live.process_id : null,
        lastModel: usage
          ? {
              providerId: usage.provider_id,
              modelId: usage.model_id,
              variant: usage.variant,
              status: usage.status,
            }
          : null,
      };
    });

    if (values.json) {
      console.log(JSON.stringify(enriched, null, 2));
      return 0;
    }
    for (const s of enriched) {
      const lockTag = s.aliveLock ? `LOCKED(pid=${s.ownerPid})` : "unlocked";
      const modelTag = s.lastModel
        ? `${s.lastModel.modelId}@${s.lastModel.providerId}(${s.lastModel.variant || "-"})`
        : "-";
      const titleShort = (s.title || "").replace(/\s+/g, " ").slice(0, 60);
      console.log(
        `${s.sessionId} | ${s.updatedAt} | ${lockTag} | ${s.lastOutcome || "-"} | ${modelTag} | ${s.directory} | ${titleShort}`
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

async function readPrompt({ prompt, promptFile, promptStdin }) {
  const sources = [
    prompt !== undefined,
    promptFile !== undefined,
    Boolean(promptStdin),
  ].filter(Boolean).length;
  if (sources === 0) {
    throw new Error(
      "Missing prompt. Pass --prompt, --prompt-file, or --prompt-stdin."
    );
  }
  if (sources > 1) {
    throw new Error(
      "Specify only one of --prompt, --prompt-file, or --prompt-stdin."
    );
  }
  if (prompt !== undefined) return prompt;
  if (promptFile !== undefined) {
    return fs.readFileSync(path.resolve(promptFile), "utf8");
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function buildAttachments(attachPaths) {
  if (!attachPaths || attachPaths.length === 0) return undefined;
  return attachPaths.map((rawPath) => {
    const abs = path.resolve(rawPath);
    assertFileExists(abs, "Attachment file");
    const ext = path.extname(abs).toLowerCase();
    const stat = fs.statSync(abs);
    let kind = "file";
    let mimeType = "application/octet-stream";
    if (ext === ".pdf") {
      kind = "pdf";
      mimeType = "application/pdf";
    } else if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
      kind = "image";
      mimeType = ext === ".jpg" ? "image/jpeg" : `image/${ext.slice(1)}`;
    }
    return {
      kind,
      filename: path.basename(abs),
      localPath: abs,
      mimeType,
      sizeBytes: stat.size,
    };
  });
}

// Only a strictly newer timestamp for this turn is evidence of activity.
// Never count an open session, a running row, or unrelated database writes.
function watchTurnUsage(file, session, since, interval, notify) {
  if (!interval || !process.connected) return;
  let latest = since - 1;
  const timer = setInterval(() => {
    if (!process.connected || !fs.existsSync(file)) return;
    let db;
    try {
      db = openDbReadOnly(file);
      const now = Date.now();
      let seen = latest;
      for (const [table, first] of [["tool_usage","first_output_at"], ["model_usage","first_token_at"]]) {
        try {
          const hasFirst = db.prepare("PRAGMA table_info(" + table + ")").all().some(c => c.name === first);
          const fields = ["completed_at", ...(hasFirst ? [first] : [])].map(col =>
            "MAX(CASE WHEN " + col + " BETWEEN started_at AND $now THEN " + col + " END)");
          const row = db.prepare("SELECT MAX(started_at), " + fields.join(", ") +
            " FROM " + table + " WHERE session_id=$session AND started_at BETWEEN $since AND $now")
            .get({$session:session, $since:since, $now:now});
          for (const t of Object.values(row)) if (Number.isSafeInteger(t)) seen = Math.max(seen,t);
        } catch { /* Older databases may have only one usage table. */ }
      }
      if (seen > latest) {
        latest = seen;
        notify("heartbeat");
      }
    } catch { /* A busy or missing database never counts as progress. */ }
    finally { db?.close(); }
  }, interval);
  return timer.unref();
}

function currentUsage(file, sessionId, since) {
  if (!fs.existsSync(file)) return null;
  let db;
  try {
    db = openDbReadOnly(file);
    const row = db.prepare(`
      SELECT provider_id AS providerId, model_id AS modelId, variant AS reasoningLevel,
             mode, status, duration_ms AS durationMs, input_tokens AS inputTokens,
             output_tokens AS outputTokens, reasoning_tokens AS reasoningTokens,
             cache_read_input_tokens AS cacheReadTokens, error_message AS errorMessage
        FROM model_usage
       WHERE session_id = ? AND started_at >= ? AND started_at <= ?
       ORDER BY started_at DESC LIMIT 1
    `).get(sessionId, since, Date.now());
    return row ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function extractAssistantReply(messages, minIndex = 0) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { text: "", error: null };
  }
  const slice = messages.slice(Math.max(0, minIndex));
  const candidates = slice.filter((m) => m?.info?.role === "assistant");
  if (candidates.length === 0) return { text: "", error: null };

  const last = candidates[candidates.length - 1];
  const parts = Array.isArray(last.parts) ? last.parts : [];
  const textBlocks = [];
  for (const part of parts) {
    if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
      textBlocks.push(part.text);
    }
  }
  const errObj = last?.info?.error || null;
  const errMsg =
    errObj?.data?.message || errObj?.message || errObj?.name || null;
  return { text: textBlocks.join("\n").trim(), error: errMsg };
}

async function runProtocolSession(paths, mode, args) {
  const { values } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      "prompt-stdin": { type: "boolean", default: false },
      "session-id": { type: "string" },
      model: { type: "string" },
      provider: { type: "string" },
      reasoning: { type: "string" },
      "permission-mode": { type: "string" },
      "disallowed-tools": { type: "string" },
      attach: { type: "string", multiple: true },
      surface: { type: "string", default: "terminal" },
      "runtime": { type: "string", default: "node" },
      "output-last-message": { type: "string" },
      timeout: { type: "string", default: "0" },
      "activity-poll-ms": {type:"string", default:"0"},
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!VALID_SURFACES.has(values.surface)) {
    throw new Error(`--surface must be terminal or desktop.`);
  }
  if (!VALID_RUNTIMES.has(values.runtime)) {
    throw new Error(`--runtime must be node or electron.`);
  }

  const permissionMode =
    values["permission-mode"] || (mode === "exec" ? "yolo" : undefined);
  if (permissionMode && !VALID_MODES.has(permissionMode)) {
    throw new Error(
      `--permission-mode must be one of: ${[...VALID_MODES].join(", ")}`
    );
  }

  assertFileExists(
    paths.zcodeCjs,
    "ZCode CLI entrypoint (zcode.cjs)",
    "Check ZCODE_INSTALL_DIR or ZCode Desktop installation."
  );
  assertFileExists(
    paths.builtinProviderCfg,
    "ZCode built-in provider config (zcode-builtin.json)"
  );
  if (values.runtime === "electron") {
    assertFileExists(paths.zcodeExe, "ZCode.exe");
  }

  let sessionId = values["session-id"]?.trim() || "";
  let resolvedCwd = values.cwd ? path.resolve(values.cwd) : "";

  if (mode === "resume") {
    if (!sessionId) {
      throw new Error("--session-id is required for resume.");
    }
    if (fs.existsSync(paths.dbPath)) {
      const db = openDbReadOnly(paths.dbPath);
      try {
        const lock = getSessionLockInfo(db, sessionId);
        if (lock.aliveLock) {
          console.error(
            `Session ${sessionId} is currently locked by live process PID ${lock.ownerPid} (e.g. ZCode Desktop).`
          );
          return 2;
        }
        if (!resolvedCwd) {
          const row = db
            .prepare("SELECT directory FROM session WHERE id = ?")
            .get(sessionId);
          if (row?.directory) resolvedCwd = row.directory;
        }
      } finally {
        db.close();
      }
    }
  }

  if (!resolvedCwd) resolvedCwd = process.cwd();
  if (!fs.existsSync(resolvedCwd)) {
    throw new Error(`Working directory does not exist: ${resolvedCwd}`);
  }

  const promptText = await readPrompt({
    prompt: values.prompt,
    promptFile: values["prompt-file"],
    promptStdin: values["prompt-stdin"],
  });
  if (!promptText.trim()) {
    throw new Error("Prompt must not be empty.");
  }

  const attachments = buildAttachments(values.attach);
  const toolDenylist = values["disallowed-tools"]
    ? values["disallowed-tools"]
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const catalog = loadSafeCatalog(paths.personalProviderCfg);
  let resolvedModel = null;
  if (mode === "exec" || values.model || values.provider) {
    resolvedModel = resolveModelSelection(catalog, {
      modelArg: values.model,
      providerArg: values.provider,
      reasoningArg: values.reasoning,
      applyDefaultReasoning: mode === "exec",
    });
  }

  let reasoningLevel =
    resolvedModel?.reasoningLevel || values.reasoning?.trim() || undefined;
  if (!/^\d+$/.test(values.timeout) || Number(values.timeout) > 86400) {
    throw new Error("--timeout must be an integer from 0 to 86400.");
  }
  const timeoutMs = Number(values.timeout) * 1000;
  const pollMs = Number(values["activity-poll-ms"]);
  if (!Number.isInteger(pollMs) || (pollMs !== 0 && (pollMs < 200 || pollMs > 5000))) {
    throw new Error("Invalid activity polling interval.");
  }

  const spawnExe =
    values.runtime === "electron" ? paths.zcodeExe : process.execPath;
  const spawnEnv = {
    ...process.env,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: paths.builtinProviderCfg,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: paths.personalProviderCfg,
  };
  if (values.runtime === "electron") {
    spawnEnv.ELECTRON_RUN_AS_NODE = "1";
  }

  const startedAt = Date.now();
  const child = spawn(
    spawnExe,
    [paths.zcodeCjs, "app-server", "--stdio", "--surface", values.surface],
    {
      cwd: resolvedCwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  let nextId = 1;
  const pending = new Map();
  let activeSessionId = null;
  let turnWaiter = null;

  // Only fixed phase names cross the optional IPC channel. Never forward RPC bodies.
  let lastProgress = -Infinity;
  function report(phase) {
    if (!process.connected || !process.send) return;
    const now = performance.now();
    if (phase === "processing" && now - lastProgress < 200) return;
    if (phase === "processing") lastProgress = now;
    try { process.send(phase, () => {}); } catch { /* observer unavailable */ }
  }
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (!msg.error && !failure) {
          if (!activeSessionId) report("session");
          else if (turnWaiter) report("processing");
        }
        if (msg.error) {
          const err = new Error(
            msg.error.message || `RPC error ${msg.error.code}`
          );
          err.rpcCode = msg.error.code;
          err.rpcData = msg.error.data;
          p.reject(err);
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }
    if ("id" in msg && "method" in msg) {
      let reply;
      if (msg.method === "session/requestRuntimePreferences") {
        reply = {
          id: msg.id,
          result: {
            nativeSearchEnhancementsEnabled: true,
            toolSearchMode: "off",
            totalTokensReminderEnabled: false,
            agentAlwaysBackgroundEnabled: true,
            memoryEnabled: false,
            askUserQuestionAutoResolutionEnabled: true,
          },
        };
      } else if (msg.method === "session/readReplyLanguage") {
        reply = { id: msg.id, result: { language: null } };
      } else {
        // Other server-to-client interactive requests: reject cleanly so server never hangs.
        reply = {
          id: msg.id,
          error: {
            code: -32000,
            message: `Non-interactive run-zcode client cannot answer server request: ${msg.method}`,
          },
        };
      }
      try {
        child.stdin.write(JSON.stringify(reply) + "\n");
      } catch {}
      return;
    }
    if (msg.method === "state.updated" && activeSessionId && msg.params?.sessionId === activeSessionId && turnWaiter) {
      if (msg.params.reason !== "prompt_completed" && msg.params.reason !== "prompt_failed") {
        report("processing");
        return;
      }
      if (msg.params.reason === "prompt_completed") report("reply");
      const w = turnWaiter;
      turnWaiter = null;
      w.resolve(msg.params);
    }
  });

  child.stderr.resume();

  // One deadline covers opening or resuming the session, configuration, send
  // and final read. An error before the first RPC must settle every waiter too.
  let failure = null;
  let sent = false;
  function failPending(error) {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
    turnWaiter?.reject(failure);
    turnWaiter = null;
  }
  // Descendants may inherit stderr even after the app-server has exited.
  // Drain buffered RPC output briefly, then release our side of both handles.
  const releasePipes = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const childExitPromise = new Promise((resolve) => {
    let drain;
    child.once("exit", () => { drain = setTimeout(releasePipes, 1000).unref(); });
    child.once("close", (code, signal) => {
      clearTimeout(drain);
      failPending(new Error(`app-server exited prematurely (code=${code}, signal=${signal})`));
      resolve();
    });
  });
  child.once("error", (err) => failPending(new Error(`app-server failed to start (${err.code ?? "error"})`)));
  child.stdin.on("error", () => failPending(new Error("app-server exited or stopped accepting input.")));
  child.stdout.on("error", () => failPending(new Error("app-server output unavailable.")));
  rl.on("error", () => failPending(new Error("app-server stream closed.")));
  const deadline = timeoutMs === 0 ? null : setTimeout(() => {
    if (sent && activeSessionId && child.stdin.writable) {
      // Best effort only. Never await a stop response from a stalled backend.
      try {
        child.stdin.write(JSON.stringify({ id: nextId++, method: "session/stop",
          params: { sessionId: activeSessionId } }) + "\n");
      } catch {}
    }
    failPending(new Error(`Turn timed out after ${timeoutMs / 1000}s.`));
  }, timeoutMs);
  function after(ms, value) {
    return new Promise(resolve => { setTimeout(resolve, ms, value).unref(); });
  }

  function rpc(method, params) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const payload = JSON.stringify({ id, method, params });
      pending.set(id, { resolve, reject });
      try {
        child.stdin.write(payload + "\n");
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  let finalOk = false;
  let responseText = "";
  let errorText = null;
  let usageInfo = null;

  try {
    let initialMessageCount = 0;
    const modelObj = resolvedModel
      ? {
          providerId: resolvedModel.providerId,
          modelId: resolvedModel.modelId,
          ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
        }
      : undefined;

    const syncThoughtLevel = async (snap) => {
      if (!reasoningLevel) return;
      const supported = Array.isArray(snap?.settings?.thoughtLevels)
        ? snap.settings.thoughtLevels
        : Array.isArray(snap?.settings?.supportedThoughtLevels)
          ? snap.settings.supportedThoughtLevels
          : [];
      let effectiveReasoning = reasoningLevel;
      if (supported.length > 0) {
        const hit = supported.find(
          (v) =>
            typeof v === "string" &&
            v.toLowerCase() === reasoningLevel.toLowerCase()
        );
        if (!hit) return;
        effectiveReasoning = hit;
      }
      if (
        snap?.settings?.thoughtLevel !== effectiveReasoning ||
        mode === "resume"
      ) {
        await rpc("session/setThoughtLevel", {
          sessionId,
          thoughtLevel: effectiveReasoning,
        });
      }
      reasoningLevel = effectiveReasoning;
      if (modelObj) {
        modelObj.options = { ...(modelObj.options || {}), reasoningLevel: effectiveReasoning };
      }
    };

    if (mode === "exec") {
      const createParams = {
        workspace: { workspacePath: resolvedCwd, workspaceKey: resolvedCwd },
        mode: permissionMode,
        model: modelObj,
        ...(reasoningLevel ? { thoughtLevel: reasoningLevel } : {}),
        ...(toolDenylist.length ? { toolDenylist } : {}),
      };
      const createRes = await rpc("session/create", createParams);
      const snap = createRes?.value || createRes;
      sessionId = snap?.session?.id || snap?.session?.sessionId || "";
      if (!sessionId) {
        throw new Error("session/create did not return a session ID.");
      }
      activeSessionId = sessionId;
      initialMessageCount = Array.isArray(snap?.messages)
        ? snap.messages.length
        : 0;
      await syncThoughtLevel(snap);
    } else {
      const resumeParams = {
        sessionId,
        workspace: { workspacePath: resolvedCwd, workspaceKey: resolvedCwd },
        ...(reasoningLevel ? { thoughtLevel: reasoningLevel } : {}),
        ...(toolDenylist.length ? { toolDenylist } : {}),
      };
      const resumed = await rpc("session/resume", resumeParams);
      const snap = resumed?.value ?? resumed;
      activeSessionId = sessionId;
      // Establish the history boundary before dispatch, even on a minimal resume reply.
      const before = Array.isArray(snap?.messages) ? snap : await rpc("session/read", { sessionId });
      const history = (before?.value ?? before)?.messages;
      if (!Array.isArray(history)) throw new Error("Cannot establish ZCode message history.");
      initialMessageCount = history.length;

      if (modelObj) {
        await rpc("session/setModel", { sessionId, model: modelObj });
      }
      if (permissionMode) {
        await rpc("session/setMode", { sessionId, mode: permissionMode });
      }
      await syncThoughtLevel(snap);
    }

    // A notification can arrive before the send acknowledgement.
    const turnPromise = new Promise((resolve, reject) => {
      turnWaiter = { resolve, reject };
    });

    const sendParams = {
      sessionId,
      content: promptText,
      ...(modelObj ? { modelSelection: modelObj } : {}),
      ...(attachments ? { attachments } : {}),
      ...(toolDenylist.length ? { toolDenylist } : {}),
    };
    const sentAt = Date.now();
    sent = true;
    report("processing");
    const usageWatch = watchTurnUsage(paths.dbPath, sessionId, sentAt, pollMs, report);
    let turnOutcome;
    try {
      [turnOutcome] = await Promise.all([turnPromise, rpc("session/send", sendParams)]);
    } finally {
      clearInterval(usageWatch);
    }
    sent = false;
    const read = await rpc("session/read", { sessionId });
    const snapAfter = read?.value ?? read;
    const extracted = extractAssistantReply(
      snapAfter?.messages,
      initialMessageCount
    );
    responseText = extracted.text;
    errorText = extracted.error;

    // The client can finish before it commits metrics. A stale error from a
    // previous turn or a schema change must not turn this reply into a failure.
    usageInfo = currentUsage(paths.dbPath, sessionId, sentAt);
    if (!errorText && turnOutcome?.reason === "prompt_failed") errorText = usageInfo?.errorMessage ?? null;

    if (turnOutcome?.reason === "prompt_completed" && !responseText && !errorText) {
      errorText = "No new assistant text for this turn.";
    }
    finalOk = turnOutcome?.reason === "prompt_completed" && !errorText;
    if (!finalOk && !errorText) {
      errorText = `Turn ended with reason: ${turnOutcome?.reason || "unknown"}`;
    }
  } finally {
    clearTimeout(deadline);
    turnWaiter = null;
    if (!failure && activeSessionId && child.exitCode === null && child.signalCode === null) {
      try {
        await Promise.race([
          rpc("session/close", { sessionId: activeSessionId }),
          after(2000),
        ]);
      } catch {}
    }
    try {
      child.stdin.end();
    } catch {}
    rl.close();
    const exited = await Promise.race([
      childExitPromise.then(() => true),
      after(failure ? 1000 : 3000, false),
    ]);
    if (!exited) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
      releasePipes();
    }
  }

  if (values["output-last-message"] && responseText) {
    const outPath = path.resolve(values["output-last-message"]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, responseText, "utf8");
  }

  const totalDurationMs = Date.now() - startedAt;
  const summary = {
    ok: finalOk,
    mode,
    sessionId,
    providerId: usageInfo?.providerId || resolvedModel?.providerId || null,
    modelId: usageInfo?.modelId || resolvedModel?.modelId || null,
    reasoningLevel: usageInfo?.reasoningLevel || reasoningLevel || null,
    permissionMode: permissionMode || null,
    cwd: resolvedCwd,
    durationMs: totalDurationMs,
    response: responseText,
    usage: usageInfo,
    error: errorText,
  };

  if (values.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (finalOk) {
    console.log(responseText);
  } else {
    if (responseText) console.log(responseText);
    console.error(`Error: ${errorText}`);
  }

  return finalOk ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    printHelp();
    return;
  }
  const cmd = argv[0];
  const rest = argv.slice(1);
  const paths = getPaths();

  try {
    let code = 0;
    if (cmd === "list-models") {
      code = cmdListModels(paths, rest);
    } else if (cmd === "list-sessions") {
      code = cmdListSessions(paths, rest);
    } else if (cmd === "exec" || cmd === "resume") {
      code = await runProtocolSession(paths, cmd, rest);
    } else {
      console.error(`Unknown command: ${cmd}\n`);
      printHelp();
      code = 1;
    }
    process.exitCode = code;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

await main();
