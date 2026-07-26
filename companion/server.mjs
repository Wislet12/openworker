/**
 * OpenWorker Companion.
 *
 * The standalone OpenWorker desktop app runs with JARVIS closed, so anything
 * JARVIS used to lend it — Composio tools, the Codex OAuth model lane, speech
 * for voice mode — has to come from a process the app owns. The Tauri shell
 * spawns this service next to the Python sidecar and it registers itself into
 * OpenWorker's own provider and MCP registries.
 *
 * Strictly additive, and strictly optional. Every feature degrades on its own:
 * a missing `codex` CLI, an absent Composio key, or a platform with no speech
 * backend each disable just that feature. If this whole process fails to start,
 * OpenWorker must behave exactly as it did before it existed.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  chatCompletion,
  chatCompletionChunk,
  parseAssistantToolCalls,
  probeCodexAuth,
  promptFromChatRequest,
  resolveCodexCli,
  runCodexTurn,
} from "./codexLane.mjs";
import { listVoices, speechAvailable, synthesize } from "./speechLane.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CODEX_PROVIDER = "codex";

function text(value, max = 600) {
  return String(value ?? "").trim().slice(0, max);
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) args[key] = "true";
    else { args[key] = next; index += 1; }
  }
  return args;
}

/**
 * Shared JARVIS modules live in `electron/` in the repo and are copied to
 * `vendor/` when the app is packaged, so try both before giving up.
 */
async function loadShared(name) {
  for (const candidate of [`./vendor/${name}`, `../../../electron/${name}`]) {
    try { return await import(new URL(candidate, import.meta.url).href); }
    catch (error) { if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error; }
  }
  return null;
}

/** Composio's key lives in the operator's JARVIS env file; first match wins, as JARVIS loads it. */
function loadComposioEnv(env = process.env) {
  if (text(env.COMPOSIO_API_KEY, 10)) return env;
  const candidates = [
    path.join(os.homedir(), ".jarvis-iris", ".env"),
    path.join(os.homedir(), ".iris", ".env"),
    path.resolve(HERE, "..", "..", "..", ".env"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      for (const line of fs.readFileSync(candidate, "utf8").split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!match) continue;
        const [, key, raw] = match;
        if (env[key]) continue;
        env[key] = raw.trim().replace(/^["']|["']$/g, "");
      }
    } catch { /* an unreadable env file is simply no key */ }
  }
  return env;
}

function tokensMatch(expected, candidate) {
  const left = Buffer.from(String(expected || ""), "utf8");
  const right = Buffer.from(String(candidate || ""), "utf8");
  if (!left.length || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function bearer(header) {
  const match = /^Bearer\s+(.+)$/i.exec(String(header || "").trim());
  return match ? match[1].trim() : "";
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { request.pause(); reject(new Error("The companion request body is too large.")); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("The companion request body is not valid JSON.")); }
    });
    request.on("error", reject);
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(server.address().port); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

async function openWorkerJson(endpoint, route, { method = "GET", body, timeoutMs = 15_000 } = {}) {
  const response = await fetch(`${endpoint}${route}`, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`OpenWorker returned HTTP ${response.status}`);
  const raw = await response.text();
  return raw ? JSON.parse(raw) : null;
}

export async function startCompanion({
  stateDir = path.join(os.homedir(), ".openworker-companion"),
  openWorkerEndpoint = "",
  port = 0,
  env = process.env,
  log = () => {},
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  loadComposioEnv(env);

  const token = randomBytes(32).toString("base64url");
  const features = { codex: false, composio: false, speech: false };
  const detail = { codex: "", composio: "", speech: "" };

  // -- Codex OAuth lane ------------------------------------------------------
  const codexCli = resolveCodexCli({ env });
  const codexAuth = await probeCodexAuth(codexCli, { env });
  features.codex = codexAuth.ok === true;
  detail.codex = codexAuth.detail;
  const codexModel = text(env.OPENWORKER_CODEX_MODEL, 120);
  // Advertised to OpenWorker's model picker and its provider "Test" probe. The
  // CLI accepts any id its account allows, so this is a convenience list, not a
  // restriction — a hand-typed `codex:<id>` is passed straight through.
  const codexModels = [...new Set([codexModel, "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].filter(Boolean))];
  const codexWorkdir = path.join(stateDir, "codex-workdir");
  fs.mkdirSync(codexWorkdir, { recursive: true });

  // -- Speech lane -----------------------------------------------------------
  features.speech = await speechAvailable();
  const voices = features.speech ? await listVoices() : [];
  detail.speech = features.speech ? `${voices.length} system voices available.` : `No speech backend on ${process.platform}.`;

  // -- HTTP surface ----------------------------------------------------------
  const server = http.createServer((request, response) => {
    const send = (status, payload, headers = {}) => {
      const body = payload === undefined ? "" : Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), "utf8");
      response.writeHead(status, {
        "Content-Type": Buffer.isBuffer(payload) ? headers["Content-Type"] || "application/octet-stream" : "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...(body.length ? { "Content-Length": body.length } : {}),
        ...headers,
      });
      response.end(body.length ? body : undefined);
    };
    if (!tokensMatch(token, bearer(request.headers.authorization))) {
      send(401, { error: { message: "Unauthorized", type: "authentication_error" } });
      return;
    }
    const { pathname } = new URL(request.url || "/", "http://127.0.0.1");
    const method = String(request.method || "GET").toUpperCase();

    if (method === "GET" && pathname === "/health") {
      send(200, { ok: true, features, detail, voices, pid: process.pid });
      return;
    }
    if (method === "GET" && pathname === "/v1/voices") {
      send(200, { voices });
      return;
    }
    // OpenWorker's Settings "Test" button probes GET <base_url>/models and
    // treats any non-2xx as a bad key, so the lane has to answer it.
    if (method === "GET" && ["/v1/models", "/models"].includes(pathname)) {
      if (!features.codex) { send(503, { error: { message: detail.codex, type: "unavailable" } }); return; }
      send(200, {
        object: "list",
        data: codexModels.map((id) => ({ id, object: "model", created: 0, owned_by: "codex-oauth" })),
      });
      return;
    }
    if (method === "POST" && pathname === "/v1/speech") {
      void (async () => {
        try {
          const body = await readBody(request);
          if (!features.speech) { send(503, { error: { message: detail.speech, type: "unavailable" } }); return; }
          const result = await synthesize({ text: body?.text, voice: text(body?.voice, 120) });
          if (!result.ok) { send(502, { error: { message: result.detail, type: "speech_error" } }); return; }
          send(200, result.audio, { "Content-Type": result.contentType });
        } catch (error) {
          send(400, { error: { message: text(error?.message || error, 240), type: "bad_request" } });
        }
      })();
      return;
    }
    if (method === "POST" && ["/v1/chat/completions", "/chat/completions"].includes(pathname)) {
      void (async () => {
        const controller = new AbortController();
        response.once("close", () => { if (!response.writableEnded) controller.abort(); });
        try {
          const body = await readBody(request);
          if (!features.codex) { send(503, { error: { message: detail.codex, type: "unavailable" } }); return; }
          const turn = promptFromChatRequest(body);
          if (!turn.prompt) { send(400, { error: { message: "The request carried no prompt.", type: "bad_request" } }); return; }
          // OpenWorker addresses this provider as `codex:<model>`; the CLI wants the bare name.
          const requested = text(body?.model, 120).replace(/^codex:/i, "");
          const result = await runCodexTurn({
            cli: codexCli,
            prompt: turn.prompt,
            systemPrompt: turn.systemPrompt,
            model: requested || codexModel,
            workdir: codexWorkdir,
            env,
            signal: controller.signal,
          });
          if (!result.ok) { send(502, { error: { message: result.detail, type: "provider_error" } }); return; }
          // A Codex turn returns a tool call as text; OpenWorker's loop needs a
          // real tool-call turn, so convert before answering.
          const { text: replyText, toolCalls } = parseAssistantToolCalls(result.text);
          const completion = chatCompletion(`openworker-${randomUUID()}`, requested || result.model, replyText, toolCalls);
          if (body?.stream === true) {
            response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
            response.write(`data: ${JSON.stringify(chatCompletionChunk(completion, replyText, toolCalls))}\n\n`);
            response.end("data: [DONE]\n\n");
            return;
          }
          send(200, completion);
        } catch (error) {
          send(500, { error: { message: text(error?.message || error, 300), type: "companion_error" } });
        }
      })();
      return;
    }
    send(404, { error: { message: "Not found", type: "not_found" } });
  });

  const boundPort = await listen(server, Number(port) || 0);
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  // -- Composio lane ---------------------------------------------------------
  let composio = null;
  const composioModule = await loadShared("openWorkerComposio.mjs");
  const providerModule = await loadShared("composioProvider.mjs");
  if (composioModule && providerModule && text(env.COMPOSIO_API_KEY, 10)) {
    try {
      composio = composioModule.createOpenWorkerComposioLayer({
        provider: providerModule.createComposioProvider({ env }),
        stateDir,
        envFilePath: () => "",
        env,
        fetchImpl: (url, init) => openWorkerJson("", url, init),
      });
      features.composio = true;
      detail.composio = "Composio connectors are published to OpenWorker as MCP tools.";
    } catch (error) {
      detail.composio = text(error?.message || error, 240);
    }
  } else {
    detail.composio = text(env.COMPOSIO_API_KEY, 10)
      ? "The Composio bridge modules are not staged with this build."
      : "No COMPOSIO_API_KEY found in the local environment.";
  }

  // -- Register with OpenWorker ---------------------------------------------
  const registered = { provider: false, composio: false };
  if (openWorkerEndpoint) {
    if (features.codex) {
      try {
        await openWorkerJson(openWorkerEndpoint, "/v1/providers", {
          method: "POST",
          body: { name: CODEX_PROVIDER, fields: { api_key: token, base_url: `${baseUrl}/v1` } },
        });
        registered.provider = true;
      } catch (error) {
        detail.codex = `${detail.codex} Registration failed: ${text(error?.message || error, 160)}`.trim();
      }
    }
    if (composio) {
      try {
        await composio.attach({ endpoint: openWorkerEndpoint });
        registered.composio = composio.snapshot().openWorker?.registered === true;
      } catch (error) {
        detail.composio = text(error?.message || error, 240);
      }
    }
  }

  const handle = { port: boundPort, token, pid: process.pid, features, detail, registered, startedAt: new Date().toISOString() };
  const handleFile = path.join(stateDir, "companion.json");
  fs.writeFileSync(`${handleFile}.tmp`, JSON.stringify(handle, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(`${handleFile}.tmp`, handleFile);
  log(`companion ready on ${baseUrl} (codex=${features.codex} composio=${features.composio} speech=${features.speech})`);

  async function stop() {
    try { await composio?.detach(); } catch { /* the next launch re-registers */ }
    await new Promise((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    try { fs.rmSync(handleFile, { force: true }); } catch { /* best effort */ }
  }

  return { ...handle, baseUrl, url: baseUrl, stop, composio };
}

// -- CLI -------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = parseArgs(process.argv.slice(2));
  const companion = await startCompanion({
    stateDir: args["state-dir"] || path.join(os.homedir(), ".openworker-companion"),
    openWorkerEndpoint: (args.openworker || "").replace(/\/+$/, ""),
    port: args.port || 0,
    log: (message) => process.stderr.write(`[companion] ${message}\n`),
  });
  // The shell reads exactly this line to learn the port and token.
  process.stdout.write(`COMPANION_READY ${JSON.stringify({ port: companion.port, token: companion.token, features: companion.features })}\n`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await companion.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // The shell owns this process; a closed stdin means the app is gone.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdin.resume();
}
