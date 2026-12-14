#!/usr/bin/env node
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { observeTurn } from "./monitor.mjs";
import { agyModel, backends, doctor } from "./backends.mjs";

const targets = Object.keys(backends);
const commands = ["exec", "resume", "list-models", "list-sessions", "doctor"];
const turnOptions = [
  "title", "cwd", "from", "provider", "model", "reasoning", "service-tier", "permission-mode",
  "prompt", "prompt-file", "prompt-stdin", "output-last-message", "timeout", "idle-timeout",
  "disallowed-tools", "no-system-proxy-fallback",
];
const commandOptions = {
  exec: turnOptions,
  resume: [...turnOptions, "session-id"],
  "list-models": ["provider"],
  "list-sessions": ["cwd", "limit", "search"],
  doctor: [],
};
const booleans = ["prompt-stdin", "json", "help", "no-system-proxy-fallback"];
const optionNames = new Set([
  "target", "log-file", "json", "help", ...Object.values(commandOptions).flat(),
]);
const help = `Usage: node trio.mjs <command> [options]

  doctor [--json]                          Inspect all three backends without a model turn
  exec --target codex|zcode|gemini         Start a turn
  resume --target ... --session-id ID     Resume an idle session
  list-models --target ... [--provider ID]
  list-sessions --target ... [--limit N] [--search TEXT] [--cwd DIR]

Turn options:
  --title TEXT  Optional dashboard label (1-120 characters)
  --cwd DIR  --from codex|zcode|gemini  --provider ID  --model ID  --reasoning LEVEL
  Antigravity exec defaults to gemini-pro-orchestrator-neon without --reasoning.
  --service-tier default|fast (Codex)     --permission-mode MODE (see SKILL.md)
  --prompt TEXT | --prompt-file UTF8_FILE | --prompt-stdin
  --output-last-message FILE  --timeout SECONDS (default: 0, no total limit)
  --idle-timeout SECONDS      Stop after no protocol activity (default: 0, off)
  --disallowed-tools LIST (ZCode)         --no-system-proxy-fallback (Codex)

All commands: --json  --log-file FILE
Exit codes: 0 success, 1 backend/IO failure, 2 active session, 3 unavailable, 4 loop/depth, 5 usage, 6 locally cancelled.
`;

class CliError extends Error {
  constructor(message, exitCode = 5) {
    super(message);
    this.exitCode = exitCode;
  }
}

function integer(value, label, min) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new CliError(`${label} must be an integer >= ${min}.`);
  }
  return number;
}

function nextHop(target, source) {
  let depth, maxDepth;
  try {
    depth = integer(process.env.AGENT_TRIO_DEPTH ?? "0", "AGENT_TRIO_DEPTH", 0);
    maxDepth = integer(process.env.AGENT_TRIO_MAX_DEPTH ?? "2", "AGENT_TRIO_MAX_DEPTH", 0);
  } catch (error) {
    throw new CliError(error.message, 4);
  }
  const inherited = process.env.AGENT_TRIO_CHAIN;
  const chain = inherited ? inherited.split("->") : source ? [source] : [];
  const originMismatch = source && inherited && source !== chain.at(-1);
  const lengthMismatch = chain.length !== depth && chain.length !== depth + 1;
  if (depth >= maxDepth) {
    throw new CliError(`Delegation blocked: depth ${depth} >= max ${maxDepth}.`, 4);
  }
  if (lengthMismatch || originMismatch || chain.some((entry) => !targets.includes(entry))
      || new Set(chain).size !== chain.length) {
    throw new CliError("Invalid inherited AGENT_TRIO_CHAIN for the current depth or --from.", 4);
  }
  if (chain.includes(target)) {
    throw new CliError(`Delegation loop blocked: ${[...chain, target].join("->")}.`, 4);
  }
  const nextChain = [...chain, target].join("->");
  return {
    depth: depth + 1, maxDepth, chain: nextChain,
    environment: {
      AGENT_TRIO_DEPTH: String(depth + 1),
      AGENT_TRIO_MAX_DEPTH: String(maxDepth),
      AGENT_TRIO_CHAIN: nextChain,
    },
  };
}

function validatePromptSource(options) {
  const sources = [options.prompt !== undefined, options["prompt-file"] !== undefined,
    options["prompt-stdin"] === true];
  if (sources.filter(Boolean).length !== 1) {
    throw new CliError("Supply exactly one of --prompt, --prompt-file or --prompt-stdin.");
  }
}

async function readPrompt(options) {
  let prompt = options.prompt;
  if (options["prompt-file"] !== undefined) {
    prompt = readFileSync(path.resolve(options["prompt-file"]), "utf8");
  }
  if (options["prompt-stdin"]) {
    if (process.stdin.isTTY) throw new CliError("--prompt-stdin requires piped UTF-8 input.");
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    prompt = Buffer.concat(chunks).toString("utf8");
  }
  prompt = prompt.replace(/^\uFEFF/, "");
  if (!prompt.trim()) throw new CliError("The prompt is empty.");
  return prompt;
}

// Resolve existing parents too, even for a new output file. A Windows
// junction and its target may both point at the same destination.
function destinationKey(file) {
  let parent = file;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = path.dirname(parent);
    if (next === parent) throw new CliError("File path has no accessible parent directory.");
    parent = next;
  }
  const base = realpathSync.native(parent);
  if (parent !== file && !statSync(base).isDirectory()) {
    throw new CliError("A parent path is not a directory.");
  }
  const resolved = path.resolve(base, path.relative(parent, file));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validatePaths(options) {
  const paths = new Set();
  const identities = new Set();
  for (const name of ["prompt-file", "output-last-message", "log-file"]) {
    if (options[name] === undefined) continue;
    const file = path.resolve(options[name]);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (name === "output-last-message" && entry) {
      throw new CliError("--output-last-message must be a new file.");
    }
    const fileStat = statSync(file, { bigint: true, throwIfNoEntry: false });
    if ((entry || name === "prompt-file") && !fileStat?.isFile()) {
      throw new CliError("--" + name + " must refer to a regular file.");
    }
    const key = destinationKey(file);
    const identity = fileStat?.ino ? fileStat.dev + "/" + fileStat.ino : null;
    if (paths.has(key) || (identity && identities.has(identity))) {
      throw new CliError("Prompt, output and log paths must be distinct.");
    }
    paths.add(key);
    if (identity) identities.add(identity);
  }
  if (options.cwd && !statSync(path.resolve(options.cwd), { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliError("--cwd must be an existing directory.");
  }
}

function writeArtifact(file, body, append = false) {
  const destination = path.resolve(file);
  mkdirSync(path.dirname(destination), { recursive: true });
  if (append) appendFileSync(destination, body, { encoding: "utf8", mode: 0o600 });
  else writeFileSync(destination, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function printResult(result, json) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.backends) {
    for (const [target, backend] of Object.entries(result.backends)) {
      console.log(`${target} | ${backend.status} | ${backend.detail}`);
    }
  } else if (result.ok) {
    const value = result.response ?? result.models ?? result.sessions ?? result.nativeText;
    console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
  if (result.error) console.error(result.error);
}

const argv = process.argv.slice(2);
const started = Date.now();
const result = { ok: false, command: null, target: null, exitCode: 1 };
let options;
let logEnabled = false;
let observation;
try {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries([...optionNames].map((name) => [
      name, { type: booleans.includes(name) ? "boolean" : "string",
        ...(name === "help" ? { short: "h" } : {}) },
    ])),
  });
  options = parsed.values;
  const [command] = parsed.positionals;
  if (options.help || argv.length === 0) {
    console.log(help);
  } else {
    result.command = command ?? null;
    result.target = targets.includes(options.target) ? options.target : null;
    if (!commands.includes(command) || parsed.positionals.length !== 1) {
      throw new CliError("Expected one command. Run --help for usage.");
    }
    const allowed = [...commandOptions[command], "json", "log-file"];
    if (command !== "doctor") allowed.push("target");
    for (const [name, value] of Object.entries(options)) {
      if (!allowed.includes(name)) throw new CliError(`--${name} is unavailable for ${command}.`);
      if (typeof value === "string" && !value.trim()) {
        throw new CliError(`--${name} requires a non-empty value.`);
      }
    }
    if (command !== "doctor" && !result.target) {
      throw new CliError("Choose --target codex, zcode or gemini.");
    }
    const isTurn = command === "exec" || command === "resume";
    let hop;
    if (isTurn) {
      if (options.from && !targets.includes(options.from)) {
        throw new CliError("Choose --from codex, zcode or gemini.");
      }
      hop = nextHop(result.target, options.from);
      Object.assign(result, { depth: hop.depth, maxDepth: hop.maxDepth, chain: hop.chain });
      if (command === "resume" && !options["session-id"]) {
        throw new CliError("--session-id is required for resume.");
      }
    }
    if (isTurn) validatePromptSource(options);
    if (isTurn && result.target === "gemini") options.model = agyModel(command, options);
    try {
      validatePaths(options);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("Could not validate file paths (" + (error.code ?? "IO") + ").");
    }
    const timeout = integer(options.timeout ?? "0", "--timeout", 0);
    const idleTimeout = integer(options["idle-timeout"] ?? "0", "--idle-timeout", 0);
    if (idleTimeout > 86400) throw new CliError("--idle-timeout must be 86400 seconds or less.");
    if (timeout > 86400) throw new CliError("--timeout must be 86400 seconds or less.");
    const limit = integer(options.limit ?? "10", "--limit", 1);
    if (limit > 1000) throw new CliError("--limit must be 1000 or less.");
    if (options.title?.trim().length > 120) throw new CliError("--title must be at most 120 characters.");
    if (isTurn) observation = observeTurn(options, result, hop, started);
    if (options["log-file"]) {
      result.dispatchId ??= randomUUID();
      writeArtifact(options["log-file"], JSON.stringify({
        event: "dispatch", dispatchId: result.dispatchId, time: new Date(started).toISOString(), command, target: result.target,
        chain: result.chain,
      }) + "\n", true);
      logEnabled = true;
    }

    if (command === "doctor") {
      result.backends = await doctor();
      result.ok = Object.values(result.backends).every((entry) => entry.ready);
      result.exitCode = result.ok ? 0 : 3;
    } else {
      const backend = backends[result.target];
      const context = {
        options, command, isTurn, timeout, idleTimeout, limit, started,
        cwd: path.resolve(options.cwd ?? process.cwd()),
        env: { ...process.env, ...hop?.environment },
        hopEnv: hop?.environment,
        watch: observation?.watch,
        activity: observation?.activity,
        readPrompt: () => readPrompt(options),
      };
      delete context.env.AGENT_TRIO_JOURNAL_OWNER;
      Object.assign(result, await backend.run(context));
      if (result.ok && isTurn && options["output-last-message"]) {
        writeArtifact(options["output-last-message"], result.response);
      }
    }
  }
} catch (error) {
  result.ok = false;
  result.exitCode = error.exitCode ?? (error.code?.startsWith("ERR_PARSE_ARGS") ? 5 : 1);
  result.error = error.message;
}

if (!options?.help && argv.length > 0) {
  result.durationMs = Date.now() - started;
  if (logEnabled) {
    try {
      const { command, target, depth, chain, exitCode, durationMs, modelId, sessionId } = result;
      writeArtifact(options["log-file"], JSON.stringify({
        event: "complete", dispatchId: result.dispatchId, time: new Date().toISOString(), command, target, depth,
        chain, exitCode, durationMs, modelId, sessionId,
      }) + "\n", true);
    } catch (error) {
      result.ok = false;
      result.exitCode = 1;
      result.error = `Could not write the operational log (${error.code ?? "IO"}).`;
    }
  }
  observation?.finish();
  printResult(result, options?.json ?? argv.includes("--json"));
  process.exitCode = result.exitCode;
}
