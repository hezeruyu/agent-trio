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
  --timeout <seconds>           Turn timeout in seconds (default: 600)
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

function extractAssistantReply(messages, minIndex = 0) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { text: "", error: null };
  }
  const slice = messages.slice(Math.max(0, minIndex));
  const assistants = slice.filter((m) => m?.info?.role === "assistant");
  const candidates = assistants.length > 0 ? assistants : messages.filter((m) => m?.info?.role === "assistant");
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
      timeout: { type: "string", default: "600" },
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
  const timeoutMs = Math.max(
    5000,
    (Number.parseInt(values.timeout, 10) || 600) * 1000
  );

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
  let activeSessionId = sessionId || null;
  let turnWaiter = null;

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
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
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
    if (
      msg.method === "state.updated" &&
      msg.params &&
      (!activeSessionId || msg.params.sessionId === activeSessionId) &&
      (msg.params.reason === "prompt_completed" ||
        msg.params.reason === "prompt_failed")
    ) {
      if (turnWaiter) {
        const w = turnWaiter;
        turnWaiter = null;
        w.resolve(msg.params);
      }
    }
  });

  child.stderr.resume();

  const childExitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  child.once("exit", (code, signal) => {
    for (const [, p] of pending) {
      p.reject(
        new Error(
          `app-server exited prematurely (code=${code}, signal=${signal})`
        )
      );
    }
    pending.clear();
    if (turnWaiter) {
      const w = turnWaiter;
      turnWaiter = null;
      w.reject(
        new Error(
          `app-server exited while waiting for turn completion (code=${code})`
        )
      );
    }
  });

  function rpc(method, params) {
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
      const snap = await rpc("session/resume", resumeParams);
      activeSessionId = sessionId;
      initialMessageCount = Array.isArray(snap?.messages)
        ? snap.messages.length
        : 0;

      if (modelObj) {
        await rpc("session/setModel", { sessionId, model: modelObj });
      }
      if (permissionMode) {
        await rpc("session/setMode", { sessionId, mode: permissionMode });
      }
      await syncThoughtLevel(snap);
    }

    // Arm turn-completion waiter BEFORE calling session/send to prevent race conditions.
    const turnPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        if (turnWaiter) {
          turnWaiter = null;
          try {
            await rpc("session/stop", { sessionId });
          } catch {}
          reject(new Error(`Turn timed out after ${timeoutMs / 1000}s.`));
        }
      }, timeoutMs);
      turnWaiter = {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });

    const sendParams = {
      sessionId,
      content: promptText,
      ...(modelObj ? { modelSelection: modelObj } : {}),
      ...(attachments ? { attachments } : {}),
      ...(toolDenylist.length ? { toolDenylist } : {}),
    };
    await rpc("session/send", sendParams);

    const turnOutcome = await turnPromise;
    const snapAfter = await rpc("session/read", { sessionId });
    const extracted = extractAssistantReply(
      snapAfter?.messages,
      initialMessageCount
    );
    responseText = extracted.text;
    errorText = extracted.error;

    if (fs.existsSync(paths.dbPath)) {
      const db = openDbReadOnly(paths.dbPath);
      try {
        const u = db
          .prepare(
            "SELECT provider_id, model_id, variant, mode, status, duration_ms, input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, error_message FROM model_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 1"
          )
          .get(sessionId);
        if (u) {
          usageInfo = {
            providerId: u.provider_id,
            modelId: u.model_id,
            reasoningLevel: u.variant,
            mode: u.mode,
            status: u.status,
            durationMs: u.duration_ms,
            inputTokens: u.input_tokens,
            outputTokens: u.output_tokens,
            reasoningTokens: u.reasoning_tokens,
            cacheReadTokens: u.cache_read_input_tokens,
            errorMessage: u.error_message,
          };
          if (!errorText && u.error_message) errorText = u.error_message;
        }
      } finally {
        db.close();
      }
    }

    finalOk = turnOutcome?.reason === "prompt_completed" && !errorText;
    if (!finalOk && !errorText) {
      errorText = `Turn ended with reason: ${turnOutcome?.reason || "unknown"}`;
    }
  } finally {
    if (activeSessionId) {
      try {
        await Promise.race([
          rpc("session/close", { sessionId: activeSessionId }),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      } catch {}
    }
    try {
      child.stdin.end();
    } catch {}
    rl.close();
    const exited = await Promise.race([
      childExitPromise.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 3000)),
    ]);
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {}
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
    process.exit(0);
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
    process.exit(code);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

await main();
