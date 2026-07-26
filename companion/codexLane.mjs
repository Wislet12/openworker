/**
 * Codex OAuth → OpenAI-compatible chat completions.
 *
 * The standalone app has no JARVIS process to borrow a model lane from, so the
 * companion drives the user's own `codex` CLI in non-interactive mode. That CLI
 * already holds the ChatGPT-subscription OAuth session in `CODEX_HOME`, so no
 * OpenAI API key is ever involved and no token is read, copied, or stored here.
 *
 * Every run is sandboxed read-only and ephemeral: this lane answers questions,
 * it does not let a model touch the machine. OpenWorker's own tool and approval
 * machinery stays the only path to side effects.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const MAX_PROMPT_CHARS = 100_000;
const MAX_SYSTEM_CHARS = 16_384;
const MAX_TOOL_JSON_CHARS = 48_000;
const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * The tool-routing contract is shared with the JARVIS-embedded bridge so a
 * tool-using turn behaves identically in either runtime. It is vendored beside
 * this file when packaged and read from the checkout in development; if it is
 * missing the lane still answers, just without the tool contract — the companion
 * degrades per feature and never takes OpenWorker down with it.
 */
async function loadToolContract() {
  for (const candidate of ["./vendor/openWorkerToolContract.mjs", "../../../electron/openWorkerToolContract.mjs"]) {
    try { return await import(new URL(candidate, import.meta.url).href); }
    catch (error) { if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error; }
  }
  return null;
}

const toolContract = await loadToolContract();

export const toolContractAvailable = Boolean(toolContract);

function text(value, max = 600) {
  return String(value ?? "").trim().slice(0, max);
}

function isFile(candidate) {
  try { return fs.existsSync(candidate) && fs.statSync(candidate).isFile(); }
  catch { return false; }
}

/**
 * Resolve how to invoke `codex`, as `{ command, prefixArgs, source }`.
 *
 * The npm shim on Windows is a `.cmd` batch file, which `spawn` rejects with
 * EINVAL unless run through a shell — and a shell then mangles any argument
 * containing a space. The shim only ever runs `node .../bin/codex.js`, so
 * prefer that entry point directly and keep the argv array intact.
 */
export function resolveCodexCli({ env = process.env, platform = process.platform, execPath = process.execPath } = {}) {
  const override = text(env.OPENWORKER_CODEX_BIN, 1_000);
  if (override && isFile(override)) {
    return /\.js$/i.test(override)
      ? { command: execPath, prefixArgs: [override], source: override }
      : { command: override, prefixArgs: [], source: override };
  }
  const roots = [
    ...(env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
    ...(env.PATH || "").split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), ".local", "bin"),
    "/usr/local/bin",
  ];
  const shimNames = platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];
  let shim = "";
  for (const root of roots) {
    const entry = path.join(root, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (isFile(entry)) return { command: execPath, prefixArgs: [entry], source: entry };
    if (!shim) {
      for (const name of shimNames) {
        const candidate = path.join(root, name);
        if (isFile(candidate)) { shim = candidate; break; }
      }
    }
  }
  // A native binary is fine; a batch shim is the last resort and needs a shell.
  if (shim && !/\.(?:cmd|bat)$/i.test(shim)) return { command: shim, prefixArgs: [], source: shim };
  return shim ? { command: shim, prefixArgs: [], source: shim, needsShell: true } : null;
}

/** True when the CLI is present AND already signed in — a signed-out CLI would block on a prompt. */
export function probeCodexAuth(cli, { env = process.env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    if (!cli) { resolve({ ok: false, detail: "The codex CLI is not installed. Install it and run `codex login`." }); return; }
    const options = { windowsHide: true, timeout: timeoutMs, env, ...(cli.needsShell ? { shell: true } : {}) };
    execFile(cli.command, [...cli.prefixArgs, "login", "status"], options, (error, stdout, stderr) => {
      const output = `${stdout || ""}${stderr || ""}`;
      if (error && !output) {
        resolve({ ok: false, detail: text(error.message, 240) || "The codex CLI could not be queried." });
        return;
      }
      if (/not logged in|please (?:run )?`?codex login|no auth/i.test(output)) {
        resolve({ ok: false, detail: "The codex CLI is installed but signed out. Run `codex login` once, then restart OpenWorker." });
        return;
      }
      if (error) {
        resolve({ ok: false, detail: text(output, 240) || "The codex CLI reported an error." });
        return;
      }
      resolve({ ok: true, detail: text(output, 240) || "Codex OAuth session is active." });
    });
  });
}

/** Flatten an OpenAI chat request into one Codex turn, preserving OpenWorker's tool contract. */
export function promptFromChatRequest(body = {}) {
  if (toolContract) {
    return toolContract.promptFromOpenAiRequest(body, {
      maxSystemChars: MAX_SYSTEM_CHARS,
      maxPromptChars: MAX_PROMPT_CHARS,
    });
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = [];
  const turns = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = text(message.role, 32).toLowerCase() || "user";
    const content = Array.isArray(message.content)
      ? message.content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n")
      : message.content;
    const value = String(content ?? "").trim();
    if (!value) continue;
    if (role === "system" || role === "developer") system.push(value);
    else turns.push(`${role.toUpperCase()}:\n${value}`);
  }
  const tools = Array.isArray(body.tools) ? body.tools.slice(0, 48).map((tool) => tool?.function || tool).filter(Boolean) : [];
  if (tools.length) {
    // Same contract JARVIS uses for the embedded workspace, so a tool-using turn
    // behaves identically whether OpenWorker runs inside JARVIS or standalone.
    system.push(`You are operating inside OpenWorker. If a task needs one of the supplied tools, return only a supported OpenWorker tool call in this exact form: <tool_call>{"name":"tool_name","arguments":{...}}</tool_call>. Do not claim a tool ran until OpenWorker returns its result. Available tools: ${JSON.stringify(tools).slice(0, MAX_TOOL_JSON_CHARS)}`);
  }
  return {
    prompt: turns.join("\n\n").slice(0, MAX_PROMPT_CHARS),
    systemPrompt: system.join("\n\n").slice(0, MAX_SYSTEM_CHARS),
    toolNames: tools.map((tool) => tool?.name).filter(Boolean),
    droppedToolNames: [],
    composioOffered: false,
  };
}

/**
 * A Codex turn emits its tool call as text; OpenWorker's loop is built on real
 * OpenAI `tool_calls`. Recover them here so the standalone app routes tools the
 * same way the embedded workbench does.
 */
export function parseAssistantToolCalls(value) {
  if (toolContract) return toolContract.parseAssistantToolCalls(value);
  return { text: String(value || ""), toolCalls: [] };
}

export function chatCompletion(id, model, body, toolCalls = []) {
  if (toolContract) return toolContract.openAiCompletion(id, model, body, toolCalls);
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: body }, finish_reason: "stop" }],
  };
}

export function chatCompletionChunk(completion, body, toolCalls = []) {
  if (toolContract) return toolContract.openAiStreamChunk(completion, body, toolCalls);
  return {
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model: completion.model,
    choices: [{ index: 0, delta: { role: "assistant", content: body }, finish_reason: null }],
  };
}

/**
 * Run one Codex turn. Resolves `{ ok, text, model }` or `{ ok: false, detail }`.
 * Never throws for an ordinary CLI failure — the HTTP layer maps the result.
 */
export function runCodexTurn({
  cli,
  prompt,
  systemPrompt = "",
  model = "",
  workdir = os.tmpdir(),
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve) => {
    if (!cli) { resolve({ ok: false, detail: "The codex CLI is not installed." }); return; }
    const body = String(prompt ?? "").trim();
    if (!body) { resolve({ ok: false, detail: "The Codex lane received an empty prompt." }); return; }

    const outputFile = path.join(os.tmpdir(), `openworker-codex-${randomUUID()}.txt`);
    const args = [
      "exec",
      "--skip-git-repo-check",
      // A stateless answer service, not a resumable session in the user's history.
      "--ephemeral",
      "--sandbox", "read-only",
      "--color", "never",
      "--output-last-message", outputFile,
      "-C", workdir,
    ];
    // `~/.codex/config.toml` is re-read per exec, and a config with MCP servers
    // in it re-launches every one of them before the turn starts — measured at
    // ~31s of the ~36s round trip on this owner's machine, which makes a spoken
    // reply unusable. OpenWorker supplies its own tools, so this lane wants a
    // bare model: skipping the config takes a turn to ~4.5s. Auth is unaffected
    // (the CLI still reads CODEX_HOME). Set OPENWORKER_CODEX_USER_CONFIG=1 to
    // opt back into the personal config and accept the cost.
    if (text(env.OPENWORKER_CODEX_USER_CONFIG, 10) !== "1") args.push("--ignore-user-config");
    if (model) args.push("-m", model);
    args.push("-");

    let child;
    try {
      child = spawnImpl(cli.command, [...cli.prefixArgs, ...args], {
        cwd: workdir,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env,
        ...(cli.needsShell ? { shell: true } : {}),
      });
    } catch (error) {
      resolve({ ok: false, detail: text(error?.message || error, 300) || "The codex CLI could not be started." });
      return;
    }

    let settled = false;
    let diagnostics = "";
    const cleanup = () => { try { fs.rmSync(outputFile, { force: true }); } catch { /* best effort */ } };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      cleanup();
      resolve(value);
    };
    const kill = () => { try { child.kill(); } catch { /* already gone */ } };
    const onAbort = () => { kill(); finish({ ok: false, detail: "The Codex turn was cancelled." }); };
    const timer = setTimeout(() => { kill(); finish({ ok: false, detail: "The Codex turn timed out." }); }, timeoutMs);
    timer.unref?.();
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stderr?.on("data", (chunk) => { diagnostics = `${diagnostics}${chunk}`.slice(-2_000); });
    child.stdout?.on("data", () => { /* the final message comes from the output file, not the event log */ });
    child.once("error", (error) => finish({ ok: false, detail: text(error?.message || error, 300) || "The codex CLI failed." }));
    child.once("exit", (code) => {
      let answer = "";
      try { answer = fs.readFileSync(outputFile, "utf8").trim(); } catch { answer = ""; }
      if (answer) { finish({ ok: true, text: answer, model: model || "codex" }); return; }
      finish({
        ok: false,
        detail: text(diagnostics, 400) || `The codex CLI exited with code ${code} and produced no answer.`,
      });
    });

    const opening = systemPrompt ? `${systemPrompt}\n\n---\n\n${body}` : body;
    child.stdin.end(opening, "utf8");
  });
}
