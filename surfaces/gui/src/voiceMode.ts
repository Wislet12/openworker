// Voice mode — the hands-free conversation loop: listen → send as a NORMAL user message →
// speak the reply → listen again.
//
// Deliberately NOT a realtime socket. Input is the same local Whisper dictation the composer's
// push-to-talk mic uses (§37), the turn is an ordinary session message (the loop never touches
// the message pipeline — it calls the same `onSend` the textarea does), and output is the
// OpenWorker Companion's loopback /v1/speech. Any of those three missing just means voice mode
// is unavailable with a reason; text chat is untouched.
//
// End-of-utterance is detected in the GUI from `dictation_level` (the same 0..1 mic RMS that
// draws the composer waveform): once speech has been heard, ~1.2s under the gate ends the turn.
// The mic is CLOSED while a reply plays — with no echo cancellation in the native capture path,
// an open mic would transcribe the assistant's own voice back into the next turn.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchSpeech,
  playSpeech,
  probeSpeech,
  readCompanion,
  speechAvailability,
  type CompanionStatus,
  type CompanionVoice,
  type SpeechAvailability,
  type SpeechProbe,
} from "./companion";
import {
  cancelDictation,
  getDictationLevel,
  isTauri,
  listenCompanionStatus,
  startDictation,
  stopDictation,
} from "./tauri";

export type VoicePhase = "off" | "listening" | "thinking" | "speaking";

/** A completed assistant turn handed to the loop. `nonce` changes per turn so an identical
 * reply twice in a row still speaks twice. */
export interface VoiceReply {
  text: string;
  nonce: number;
}

// --- preference (persisted, per-device like the theme) ---------------------------------------
// This is the master switch only: it decides whether voice mode is OFFERED. The live loop always
// starts from off, so relaunching the app never opens the microphone on its own.

const ENABLED_KEY = "openwork-voice-mode";
const VOICE_KEY = "openwork-voice-mode-voice";
const PREF_EVENT = "openwork:voice-mode-pref";

export interface VoiceModePrefs {
  enabled: boolean;
  voice: string; // "" = let the Companion pick
}

export function getVoiceModePrefs(): VoiceModePrefs {
  try {
    return {
      enabled: localStorage.getItem(ENABLED_KEY) !== "0",
      voice: localStorage.getItem(VOICE_KEY) || "",
    };
  } catch {
    return { enabled: true, voice: "" };
  }
}

export function setVoiceModePrefs(next: Partial<VoiceModePrefs>) {
  try {
    if (next.enabled !== undefined) localStorage.setItem(ENABLED_KEY, next.enabled ? "1" : "0");
    if (next.voice !== undefined) {
      if (next.voice) localStorage.setItem(VOICE_KEY, next.voice);
      else localStorage.removeItem(VOICE_KEY);
    }
  } catch {
    /* private mode — the change still applies for this session */
  }
  window.dispatchEvent(new CustomEvent(PREF_EVENT));
}

/** Settings + composer share one preference, so turning voice mode off in either place turns it
 * off in both. */
export function useVoiceModePrefs(): [VoiceModePrefs, (next: Partial<VoiceModePrefs>) => void] {
  const [prefs, setPrefs] = useState<VoiceModePrefs>(getVoiceModePrefs);
  useEffect(() => {
    const sync = () => setPrefs(getVoiceModePrefs());
    window.addEventListener(PREF_EVENT, sync);
    return () => window.removeEventListener(PREF_EVENT, sync);
  }, []);
  return [prefs, setVoiceModePrefs];
}

// --- speech preparation ------------------------------------------------------------------------

/** Longest reply we hand to the Companion. A wall of text becomes minutes of audio nobody can
 * skim; the full answer is still on screen. Cut on a sentence boundary when there is one. */
const MAX_SPOKEN_CHARS = 1200;

/** Markdown reads terribly aloud (“star star important star star”). Strip the syntax, keep the
 * words, and drop fenced code entirely — nobody wants a shell script dictated. */
export function speakableText(raw: string): string {
  const text = (raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= MAX_SPOKEN_CHARS) return text;
  const head = text.slice(0, MAX_SPOKEN_CHARS);
  const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  return (stop > MAX_SPOKEN_CHARS / 2 ? head.slice(0, stop + 1) : head).trim();
}

// --- Companion discovery -------------------------------------------------------------------
// Two questions, and both have to be answered before the loop is offered: does the shell say a
// Companion with speech is running, and does it actually answer US? The second is what catches
// a Companion we can't authenticate with — far better than starting a conversation that 401s on
// the first reply. Shared by the composer and the Settings card so they never disagree.

export interface CompanionSpeech {
  status: CompanionStatus | null;
  availability: SpeechAvailability;
  voices: CompanionVoice[];
  /** Why speech is unusable, or null when it is usable. */
  reason: string | null;
  /** False until the first check completes (so Settings can say "looking…"). */
  checked: boolean;
  refresh: () => void;
}

export function useCompanionSpeech(): CompanionSpeech {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [probe, setProbe] = useState<SpeechProbe | null>(null);
  const [checked, setChecked] = useState(false);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    if (!isTauri()) {
      setStatus(null);
      setProbe(null);
      setChecked(true);
      return;
    }
    setChecked(false);
    void (async () => {
      const next = await readCompanion();
      if (!active) return;
      setStatus(next);
      const ready = speechAvailability(next);
      setProbe(ready.ok ? await probeSpeech(ready) : null);
      if (active) setChecked(true);
    })();
    return () => {
      active = false;
    };
  }, [tick]);

  // Re-check when the shell restarts the sidecar, and when the window regains focus (Node or a
  // voice may have been installed while the user was away).
  useEffect(() => {
    let unlisten = () => {};
    void listenCompanionStatus(() => refresh()).then((stop) => {
      unlisten = stop;
    });
    window.addEventListener("focus", refresh);
    return () => {
      unlisten();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  const availability = speechAvailability(status);
  return {
    status,
    availability,
    voices: probe?.ok ? probe.voices : [],
    reason: !availability.ok ? availability.reason : probe && !probe.ok ? probe.reason : null,
    checked,
    refresh,
  };
}

// --- the loop -----------------------------------------------------------------------------------

// The native microphone is ONE resource, and two listening cycles can overlap whenever the user
// stops and restarts faster than the shell answers (or a remount lands mid-open). So every
// start/stop/cancel runs one at a time and in order, and a cycle that has already been superseded
// never opens the mic — otherwise a stale start would leave a recording nobody is watching.
let micQueue: Promise<unknown> = Promise.resolve();
let micGeneration = 0;
const onMic = <T>(job: () => Promise<T>): Promise<T> => {
  const next = micQueue.then(job, job);
  micQueue = next.catch(() => undefined);
  return next;
};

const SAMPLE_MS = 100; // matches the composer's waveform poll rate
const SPEECH_GATE = 0.12; // dictation_level is RMS×8, so room tone sits well under this
const SILENCE_HOLD_MS = 1200; // quiet this long AFTER speech ends the utterance
const NO_SPEECH_MS = 20000; // nothing at all for this long → stop, rather than hot-mic forever
const MAX_UTTERANCE_MS = 60000; // hard ceiling on one spoken turn

export interface VoiceModeOptions {
  /** Master preference — false hides voice mode entirely. */
  enabled: boolean;
  /** Local dictation is installed, verified and mic-tested (the composer already computes this). */
  dictationReady: boolean;
  /** Preferred Companion voice ("" = its default). */
  voice: string;
  /** The most recently completed assistant turn. */
  reply?: VoiceReply | null;
  /** Send through the EXISTING session path — same function the textarea's Send calls. */
  onSubmit: (text: string) => void;
}

export interface VoiceModeState {
  phase: VoicePhase;
  active: boolean;
  listening: boolean;
  /** Recent mic levels (0..1), newest last — drives the composer waveform while listening. */
  levels: number[];
  seconds: number;
  availability: SpeechAvailability;
  voices: CompanionVoice[];
  /** Why voice mode can't run right now, or null when it can. */
  blockedReason: string | null;
  /** Set-up gap the user can fix in Settings → Voice (rather than a Companion problem). */
  needsSetup: boolean;
  error: string | null;
  notice: string | null;
  /** Screen-reader/status text for the current phase. */
  statusLabel: string;
  start: () => void;
  stop: () => void;
  /** Cancel the reply that's playing and listen again. */
  bargeIn: () => void;
  dismissError: () => void;
  refresh: () => void;
}

const PHASE_LABEL: Record<VoicePhase, string> = {
  off: "",
  listening: "Voice mode listening",
  thinking: "Voice mode thinking",
  speaking: "Voice mode speaking",
};

export function useVoiceMode(options: VoiceModeOptions): VoiceModeState {
  const { enabled, dictationReady, voice, reply, onSubmit } = options;

  const [phase, setPhase] = useState<VoicePhase>("off");
  const [listenNonce, setListenNonce] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [seconds, setSeconds] = useState(0);
  const [speech, setSpeech] = useState<VoiceReply | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const companion = useCompanionSpeech();
  const { availability, voices } = companion;

  // Live mirrors for the async loop, which must not close over stale render values.
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const playbackRef = useRef<AbortController | null>(null);
  const handledReplyRef = useRef<number | null>(null);

  const relisten = useCallback(() => {
    setListenNonce((n) => n + 1);
    setPhase("listening");
  }, []);

  const stop = useCallback(() => {
    playbackRef.current?.abort();
    setPhase("off");
    setLevels([]);
    setSeconds(0);
  }, []);

  const fail = useCallback(
    (cause: unknown) => {
      playbackRef.current?.abort();
      setError(cause instanceof Error ? cause.message : "Voice mode stopped unexpectedly.");
      setPhase("off");
      setLevels([]);
    },
    [],
  );

  // The preference going off (Settings, another surface) must stop a running loop.
  useEffect(() => {
    if (!enabled) stop();
  }, [enabled, stop]);

  const blockedReason = !enabled
    ? "Voice mode is turned off in Settings."
    : !isTauri()
      ? "Voice mode is available in the OpenWorker desktop app."
      : !dictationReady
        ? "Finish Voice Input setup to use voice mode."
        : companion.reason;
  const needsSetup = enabled && isTauri() && !dictationReady;

  const start = useCallback(() => {
    setError(null);
    setNotice(null);
    setLevels([]);
    setSeconds(0);
    relisten();
  }, [relisten]);

  // -- listening: open the mic, watch the level, end the utterance on a held silence -----------
  useEffect(() => {
    if (phase !== "listening") return;
    const generation = ++micGeneration;
    let disposed = false;
    let settled = false; // the recording has been handed off (stopped or cancelled)
    let started = false;
    let timer = 0;
    let busy = false;
    let heard = false;
    let quietMs = 0;
    let elapsedMs = 0;

    const settle = async (reason: "speech" | "silence") => {
      if (settled || disposed) return;
      settled = true;
      if (timer) window.clearInterval(timer);
      if (reason === "silence") {
        await onMic(() => cancelDictation()).catch(() => undefined);
        if (disposed) return;
        setNotice("Voice mode stopped — I didn’t hear anything.");
        setPhase("off");
        return;
      }
      let transcript = "";
      try {
        transcript = ((await onMic(() => stopDictation())) || "").trim();
      } catch (stopError) {
        if (!disposed) fail(stopError);
        return;
      }
      if (disposed) return;
      // Nothing usable came back (a cough, a door) — quietly listen again.
      if (!transcript) {
        setLevels([]);
        setSeconds(0);
        setListenNonce((n) => n + 1);
        return;
      }
      setPhase("thinking");
      onSubmitRef.current(transcript);
    };

    const tick = async () => {
      if (busy || settled || disposed) return;
      busy = true;
      const level = (await getDictationLevel()) ?? 0;
      busy = false;
      if (settled || disposed) return;
      setLevels((cur) => [...cur.slice(-13), level]);
      elapsedMs += SAMPLE_MS;
      setSeconds(Math.floor(elapsedMs / 1000));
      if (level >= SPEECH_GATE) {
        heard = true;
        quietMs = 0;
      } else if (heard) {
        quietMs += SAMPLE_MS;
      }
      if (!heard && elapsedMs >= NO_SPEECH_MS) return void settle("silence");
      if (heard && (quietMs >= SILENCE_HOLD_MS || elapsedMs >= MAX_UTTERANCE_MS)) return void settle("speech");
    };

    void (async () => {
      try {
        await onMic(async () => {
          if (generation !== micGeneration) return; // superseded before the mic ever opened
          await startDictation();
          started = true;
        });
      } catch (startError) {
        if (!disposed) fail(startError);
        return;
      }
      if (!started) return;
      if (disposed) {
        void onMic(() => cancelDictation()).catch(() => undefined);
        return;
      }
      timer = window.setInterval(() => void tick(), SAMPLE_MS);
    })();

    return () => {
      disposed = true;
      if (timer) window.clearInterval(timer);
      if (started && !settled) void onMic(() => cancelDictation()).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, listenNonce]);

  // -- the turn finished: speak it (or, with nothing to say, listen again) ----------------------
  useEffect(() => {
    if (!reply || reply.nonce === handledReplyRef.current) return;
    handledReplyRef.current = reply.nonce;
    if (phaseRef.current !== "thinking") return; // not our turn — never speak unprompted
    const text = speakableText(reply.text);
    if (!text) {
      relisten();
      return;
    }
    setSpeech({ text, nonce: reply.nonce });
    setPhase("speaking");
  }, [reply, relisten]);

  // -- speaking: synthesize, play, re-arm -------------------------------------------------------
  useEffect(() => {
    if (phase !== "speaking" || !speech) return;
    const controller = new AbortController();
    playbackRef.current = controller;
    void (async () => {
      try {
        const ready = availabilityRef.current;
        if (!ready.ok) throw new Error(ready.reason);
        const audio = await fetchSpeech(ready, speech.text, voiceRef.current || undefined, controller.signal);
        if (controller.signal.aborted) return;
        await playSpeech(audio, controller.signal);
      } catch (speakError) {
        if (controller.signal.aborted) return;
        fail(speakError);
        return;
      }
      if (controller.signal.aborted) return;
      relisten();
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, speech]);

  // -- barge-in: stop the reply and hand the floor straight back to the user ---------------------
  const bargeIn = useCallback(() => {
    playbackRef.current?.abort();
    relisten();
  }, [relisten]);

  // Escape always ends the conversation (matching push-to-talk dictation's Escape-to-cancel).
  useEffect(() => {
    if (phase === "off") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, stop]);

  return {
    phase,
    active: phase !== "off",
    listening: phase === "listening",
    levels,
    seconds,
    availability,
    voices,
    blockedReason,
    needsSetup,
    error,
    notice,
    statusLabel: PHASE_LABEL[phase],
    start,
    stop,
    bargeIn,
    dismissError: () => {
      setError(null);
      setNotice(null);
    },
    refresh: companion.refresh,
  };
}
