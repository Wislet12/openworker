/**
 * Text-to-speech for standalone voice mode.
 *
 * Voice mode has to work on a machine where JARVIS is closed, so this lane uses
 * only what the OS already ships: the Windows Speech API through PowerShell,
 * and `say`/`espeak` on macOS/Linux. No model download, no Python runtime, no
 * network — a voice reply must never be the thing that fails.
 *
 * Quality is deliberately traded for reliability. A richer engine can be added
 * as another backend behind `synthesize()` without changing the HTTP contract.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

const MAX_TEXT_CHARS = 4_000;
const DEFAULT_TIMEOUT_MS = 60_000;

function speakableText(value) {
  // SSML/markup would be read aloud verbatim, and a runaway reply would tie up
  // the synthesizer, so bound and flatten the input before it reaches the OS.
  return String(value ?? "")
    .replace(/```[\s\S]*?```/g, " code block ")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function run(command, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, detail: String(error?.message || stderr || stdout || "").slice(0, 400) });
    });
  });
}

/** Enumerate installed system voices so the GUI can offer a real choice. */
export async function listVoices({ platform = process.platform } = {}) {
  if (platform !== "win32") return [];
  const script = "Add-Type -AssemblyName System.Speech; "
    + "(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() "
    + "| Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name }";
  return new Promise((resolve) => {
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000 }, (error, stdout) => {
      if (error) { resolve([]); return; }
      resolve(String(stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 24));
    });
  });
}

export async function speechAvailable({ platform = process.platform } = {}) {
  if (platform === "win32") return (await listVoices({ platform })).length > 0;
  return false;
}

/**
 * Render `text` to a WAV buffer. Resolves `{ ok, audio, contentType }` or
 * `{ ok: false, detail }` — a failed synthesis is reported, never thrown.
 */
export async function synthesize({ text, voice = "", platform = process.platform, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const body = speakableText(text);
  if (!body) return { ok: false, detail: "Speech synthesis needs some text." };
  if (platform !== "win32") return { ok: false, detail: `Voice mode has no speech backend for ${platform} yet.` };

  const target = path.join(os.tmpdir(), `openworker-speech-${randomUUID()}.wav`);
  // Both values cross into PowerShell as string literals, so single quotes are
  // doubled; nothing here is ever interpolated into an executable position.
  const quoted = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    voice ? `try { $synth.SelectVoice(${quoted(voice)}) } catch { }` : "",
    `$synth.SetOutputToWaveFile(${quoted(target)})`,
    `$synth.Speak(${quoted(body)})`,
    "$synth.Dispose()",
  ].filter(Boolean).join("; ");

  const result = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs });
  try {
    if (!result.ok || !fs.existsSync(target)) {
      return { ok: false, detail: result.detail || "The system speech engine produced no audio." };
    }
    const audio = fs.readFileSync(target);
    if (!audio.byteLength) return { ok: false, detail: "The system speech engine produced an empty file." };
    return { ok: true, audio, contentType: "audio/wav" };
  } finally {
    try { fs.rmSync(target, { force: true }); } catch { /* best effort */ }
  }
}
