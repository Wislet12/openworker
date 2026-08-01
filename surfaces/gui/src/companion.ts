// The OpenWorker Companion is a loopback sidecar the desktop shell starts and owns; it is what
// gives the standalone app text-to-speech. The GUI only ever ASKS whether it is there
// (`get_companion_status`) and then talks to its documented HTTP surface — so every failure mode
// here degrades to "voice mode unavailable, and here is why". Nothing in this module can affect
// text chat.
//
// Two routes to the same API, tried in this order:
//
//  1. The shell's proxy commands (`companion_voices`, `companion_speech`). PREFERRED — the
//     Companion's bearer token stays in the shell and never reaches the webview. The shell maps
//     the Companion's error bodies through verbatim, so the user still reads its own words.
//  2. Direct loopback HTTP, used only when the shell is too old to have those commands. EVERY
//     route needs the bearer token (companion/server.mjs), and the shell deliberately doesn't
//     publish it — so without the proxy this path 401s, and we say so rather than guessing:
//       GET  /v1/voices -> { voices: string[] }
//       POST /v1/speech { text, voice? } -> audio/wav
//       503 = no speech backend, 502 = the engine failed, 401 = bad/absent token

import {
  companionSpeak,
  companionVoiceList,
  getCompanionStatus,
  isTauri,
  ShellCommandMissing,
  type CompanionStatus,
} from "./tauri";

export type { CompanionStatus };

/** A voice the Companion offers. It reports plain system-voice names; objects are tolerated in
 * case that ever grows a label. */
export interface CompanionVoice {
  id: string;
  label: string;
}

export type SpeechAvailability =
  | { ok: true; port: number; token: string | null }
  | { ok: false; reason: string };

/** Reachability + authentication + the real voice list, all from one cheap loopback GET. */
export type SpeechProbe = { ok: true; voices: CompanionVoice[] } | { ok: false; reason: string };

const asVoice = (raw: unknown): CompanionVoice | null => {
  if (typeof raw === "string" && raw.trim()) return { id: raw, label: raw };
  if (raw && typeof raw === "object") {
    const v = raw as Record<string, unknown>;
    const id = [v.id, v.name, v.voice].find((x) => typeof x === "string" && x) as string | undefined;
    if (!id) return null;
    const label = [v.label, v.name, v.description].find((x) => typeof x === "string" && x) as
      | string
      | undefined;
    return { id, label: label || id };
  }
  return null;
};

export function normalizeVoices(raw: unknown): CompanionVoice[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(asVoice).filter(Boolean) as CompanionVoice[];
}

/** What the shell knows, turned into "can we speak, and if not, what do we tell the user".
 * The reasons are user-facing sentences — they land on the composer control and in Settings. */
export function speechAvailability(status: CompanionStatus | null | undefined): SpeechAvailability {
  if (!isTauri()) return { ok: false, reason: "Voice mode is available in the OpenWorker desktop app." };
  if (!status)
    return { ok: false, reason: "The OpenWorker Companion isn’t available in this version of the app." };
  if (!status.running)
    return {
      ok: false,
      reason: status.last_error
        ? `The OpenWorker Companion isn’t running — ${status.last_error}`
        : "The OpenWorker Companion isn’t running.",
    };
  if (status.features?.speech !== true)
    return {
      ok: false,
      reason: "The OpenWorker Companion is running, but this device has no speech voices installed.",
    };
  const port = Number(status.port);
  if (!port) return { ok: false, reason: "The OpenWorker Companion didn’t report a port." };
  return { ok: true, port, token: status.token ?? null };
}

/** Read the shell's view of the Companion. null whenever the command doesn't exist (older shell,
 * or the browser build) — callers treat that as "unavailable", never as an error. */
export const readCompanion = (): Promise<CompanionStatus | null> => getCompanionStatus();

const authHeaders = (token: string | null): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : {};

/** Bytes can arrive from the shell as a JSON number array, a typed array, or base64 — normalize
 * before they become a Blob, rather than handing the audio element something it can't play.
 * Copied into a plain ArrayBuffer so the Blob part is unambiguous whatever the source was. */
function toAudioBlob(raw: unknown): Blob {
  if (raw instanceof ArrayBuffer) return new Blob([raw], { type: "audio/wav" });
  const bytes =
    raw instanceof Uint8Array
      ? raw
      : Array.isArray(raw)
        ? Uint8Array.from(raw as number[])
        : typeof raw === "string" && raw
          ? Uint8Array.from(atob(raw), (character) => character.charCodeAt(0))
          : null;
  if (!bytes?.byteLength) throw new Error("The desktop app returned spoken audio it could not read.");
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Blob([buffer], { type: "audio/wav" });
}

/** Confirm the Companion actually answers us, and collect the voices it offers. Run before the
 * loop starts so a doomed voice conversation is never begun — most importantly, this is what
 * catches "no proxy commands AND no token", where every reply would 401. */
export async function probeSpeech(
  ready: Extract<SpeechAvailability, { ok: true }>,
): Promise<SpeechProbe> {
  // 1. The shell's proxy — the only route that needs no token in the webview.
  try {
    return { ok: true, voices: normalizeVoices(await companionVoiceList()) };
  } catch (error) {
    if (!(error instanceof ShellCommandMissing)) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  // 2. Older shell: talk to the port ourselves.
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${ready.port}/v1/voices`, {
      headers: authHeaders(ready.token),
    });
  } catch {
    return { ok: false, reason: `The OpenWorker Companion didn’t answer on port ${ready.port}.` };
  }
  if (res.status === 401 || res.status === 403)
    return {
      ok: false,
      reason:
        "Voice mode can’t sign in to the OpenWorker Companion — this build of the desktop app has no way to share its access token.",
    };
  if (!res.ok)
    return { ok: false, reason: `The OpenWorker Companion answered with HTTP ${res.status}.` };
  const body = (await res.json().catch(() => null)) as { voices?: unknown } | null;
  return { ok: true, voices: normalizeVoices(body?.voices) };
}

/** Synthesize `text`. Rejects with a readable message; the caller shows it and stops the loop. */
export async function fetchSpeech(
  ready: Extract<SpeechAvailability, { ok: true }>,
  text: string,
  voice?: string,
  signal?: AbortSignal,
): Promise<Blob> {
  // 1. The shell's proxy. It can't be aborted mid-flight (Tauri commands have no cancellation),
  // so barge-in is honoured on the way out — the audio is simply dropped, never played.
  try {
    return toAudioBlob(await companionSpeak(text, voice));
  } catch (error) {
    if (!(error instanceof ShellCommandMissing)) throw error;
  }

  // 2. Older shell: talk to the port ourselves.
  const res = await fetch(`http://127.0.0.1:${ready.port}/v1/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(ready.token) },
    body: JSON.stringify(voice ? { text, voice } : { text }),
    signal,
  });
  if (!res.ok) {
    // The Companion explains itself in the body (no speech backend, engine error…); prefer that
    // over a bare status code.
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    const detail = body?.error?.message;
    throw new Error(
      res.status === 401 || res.status === 403
        ? "Voice mode can’t sign in to the OpenWorker Companion."
        : detail || `The OpenWorker Companion could not speak that reply (HTTP ${res.status}).`,
    );
  }
  return res.blob();
}

/** Play synthesized audio to completion. Aborting (barge-in) stops playback and resolves — a
 * cancelled reply is not an error. Resolves immediately where there is no audio element
 * (jsdom) so the loop stays driveable in tests. */
export function playSpeech(blob: Blob, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return resolve();
    const AudioCtor = (globalThis as any).Audio;
    const makeUrl = (globalThis as any).URL?.createObjectURL;
    if (typeof AudioCtor !== "function" || typeof makeUrl !== "function") return resolve();

    const url: string = makeUrl(blob);
    const audio: HTMLAudioElement = new AudioCtor(url);
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      try {
        audio.pause();
      } catch {
        /* already torn down */
      }
      (globalThis as any).URL?.revokeObjectURL?.(url);
      err ? reject(err) : resolve();
    };
    const onAbort = () => finish();

    signal?.addEventListener("abort", onAbort);
    audio.addEventListener("ended", () => finish());
    audio.addEventListener("error", () => finish(new Error("The spoken reply could not be played.")));
    const started = audio.play?.();
    if (started && typeof started.then === "function") {
      started.catch(() => finish(new Error("The spoken reply could not be played.")));
    }
  });
}
