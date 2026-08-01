// Voice mode — the hands-free loop, driven end to end through the composer with a mocked
// __TAURI__ global (dictation), a mocked fetch (the Companion's /v1/speech) and a fake Audio
// element. The point of most of these is the DEGRADED paths: no Companion, no speech feature,
// dictation not set up — none of which may break the composer.
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer";

const DICTATION_READY = {
  recording: false,
  model_installed: true,
  model_verified: true,
  test_passed: true,
  download_in_progress: false,
  model_name: "Whisper Base English (local)",
  model_bytes: 147964211,
  supported: true,
  device_summary: "Windows 11 · x64",
  compatibility_reason: null,
};
const DICTATION_UNSET = { ...DICTATION_READY, model_verified: false, test_passed: false };

// The shell's real shape (src-tauri CompanionStatus). `token` is optional there — it is included
// here so the loop tests exercise the authenticated path; the "no token" case has its own test.
const COMPANION_READY = {
  running: true,
  port: 8811,
  token: "tok-123",
  features: { speech: true, codex: false, composio: false },
  last_error: null,
  log_path: "C:/state/openworker-companion.log",
};

// The mic level script: loud enough to register speech, then silence until the loop settles.
const LEVELS = [0.6, 0.55, 0.5, ...Array(40).fill(0)];

let invoke: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
let levelIndex = 0;

class FakeAudio {
  static instances: FakeAudio[] = [];
  listeners: Record<string, Array<() => void>> = {};
  paused = false;
  constructor(public src: string) {
    FakeAudio.instances.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  pause() {
    this.paused = true;
  }
  play() {
    return Promise.resolve();
  }
  fire(type: string) {
    (this.listeners[type] || []).slice().forEach((fn) => fn());
  }
}

const props = (extra: Partial<Parameters<typeof Composer>[0]> = {}) => ({
  mode: "interactive",
  model: "gpt-5.6-sol",
  running: false,
  connected: true,
  onSend: vi.fn(),
  onInterrupt: vi.fn(),
  onModeChange: vi.fn(),
  onModelChange: vi.fn(),
  ...extra,
});

// `companion_voices` / `companion_speech` are deliberately NOT answered by default, so the base
// mock is an OLDER shell and the existing tests keep covering the loopback fallback. Tests that
// want the proxy route pass them in `over` (an Error value means the command exists and failed).
const mockShell = (over: Record<string, unknown> = {}) => {
  invoke = vi.fn(async (cmd: string) => {
    if (cmd in over) {
      const value = (over as any)[cmd];
      if (value instanceof Error) throw value;
      return value;
    }
    if (cmd === "get_dictation_status") return DICTATION_READY;
    if (cmd === "get_companion_status") return COMPANION_READY;
    if (cmd === "start_dictation") return { ...DICTATION_READY, recording: true };
    if (cmd === "stop_dictation") return "book the flight";
    if (cmd === "cancel_dictation") return null;
    if (cmd === "dictation_level") return LEVELS[Math.min(levelIndex++, LEVELS.length - 1)];
    // Exactly how Tauri rejects an unregistered command — which is how the GUI tells an older
    // shell apart from a command that exists and failed.
    throw new Error(`Command ${cmd} not found`);
  });
  (globalThis as any).__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
};

beforeEach(() => {
  levelIndex = 0;
  FakeAudio.instances = [];
  localStorage.clear();
  mockShell();
  fetchMock = vi.fn(async (url: string) =>
    String(url).endsWith("/v1/voices")
      ? { ok: true, status: 200, json: async () => ({ voices: ["Microsoft Zira"] }) }
      : { ok: true, status: 200, blob: async () => new Blob(["wav"]) },
  );
  (globalThis as any).fetch = fetchMock;
  (globalThis as any).Audio = FakeAudio;
  (globalThis as any).URL.createObjectURL = vi.fn(() => "blob:speech");
  (globalThis as any).URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  delete (globalThis as any).__TAURI__;
  delete (globalThis as any).Audio;
  localStorage.clear();
});

const startVoiceMode = async () => {
  const toggle = await screen.findByLabelText("Start voice mode");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_companion_status", undefined));
  fireEvent.click(toggle);
  return toggle;
};

describe("Composer voice mode", () => {
  it("is not offered outside the desktop app", () => {
    delete (globalThis as any).__TAURI__;
    render(<Composer {...props()} />);
    expect(screen.queryByTestId("voice-mode-toggle")).toBeNull();
  });

  it("is hidden entirely when the preference is off", async () => {
    localStorage.setItem("openwork-voice-mode", "0");
    render(<Composer {...props()} />);
    await screen.findByLabelText("Start dictation"); // the composer is otherwise normal
    expect(screen.queryByTestId("voice-mode-toggle")).toBeNull();
  });

  it("no Companion → the toggle explains itself and opens Settings instead of recording", async () => {
    mockShell({ get_companion_status: null });
    const onConfigureVoiceInput = vi.fn();
    render(<Composer {...props({ onConfigureVoiceInput })} />);

    const toggle = await screen.findByTestId("voice-mode-toggle");
    await waitFor(() => expect(toggle.getAttribute("aria-disabled")).toBe("true"));
    expect(toggle.getAttribute("title")).toContain("Companion");
    fireEvent.click(toggle);
    await waitFor(() => expect(onConfigureVoiceInput).toHaveBeenCalled());
    expect(invoke).not.toHaveBeenCalledWith("start_dictation", undefined);
    expect(screen.queryByTestId("voice-mode-strip")).toBeNull();
  });

  it("Companion without speech → unavailable, with the reason on the control", async () => {
    mockShell({ get_companion_status: { running: true, port: 8811, features: { speech: false } } });
    render(<Composer {...props()} />);

    const toggle = await screen.findByTestId("voice-mode-toggle");
    await waitFor(() => expect(toggle.getAttribute("title")).toContain("no speech voices installed"));
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
  });

  // Today's shell deliberately keeps the Companion's bearer token out of the webview, so the
  // GUI has no way to authenticate. The probe must catch that BEFORE a conversation starts.
  it("a Companion we can’t authenticate with is caught by the probe, not mid-reply", async () => {
    mockShell({ get_companion_status: { ...COMPANION_READY, token: null } });
    fetchMock.mockImplementation(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: "Unauthorized" } }),
    }));
    render(<Composer {...props()} />);

    const toggle = await screen.findByTestId("voice-mode-toggle");
    await waitFor(() => expect(toggle.getAttribute("title")).toContain("can’t sign in"));
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(invoke).not.toHaveBeenCalledWith("start_dictation", undefined);
  });

  it("dictation not set up → routes to Voice settings, not to a broken loop", async () => {
    mockShell({ get_dictation_status: DICTATION_UNSET });
    const onConfigureVoiceInput = vi.fn();
    render(<Composer {...props({ onConfigureVoiceInput })} />);

    const toggle = await screen.findByTestId("voice-mode-toggle");
    await waitFor(() => expect(toggle.getAttribute("title")).toContain("Voice Input setup"));
    fireEvent.click(toggle);
    await waitFor(() => expect(onConfigureVoiceInput).toHaveBeenCalled());
    expect(invoke).not.toHaveBeenCalledWith("start_dictation", undefined);
  });

  it("runs the loop: listen → send as a normal message → speak the reply → listen again", async () => {
    const p = props();
    const { rerender } = render(<Composer {...p} voiceReply={null} />);
    await startVoiceMode();

    // Listening: the mic is open and the composer says so.
    await screen.findByTestId("voice-mode-strip");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("start_dictation", undefined));
    expect(screen.getByLabelText("Send").hasAttribute("disabled")).toBe(true);

    // Held silence after speech ends the utterance and submits it through the NORMAL path.
    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith("book the flight"), { timeout: 6000 });
    expect(await screen.findByText("Thinking…")).toBeTruthy();

    // The turn completes → the reply goes to the Companion and plays.
    rerender(<Composer {...p} voiceReply={{ text: "**Booked.** See `itinerary.md`.", nonce: 1 }} />);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/v1/speech"))).toBe(true),
    );
    const [url, init] = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/v1/speech"))!;
    expect(url).toBe("http://127.0.0.1:8811/v1/speech");
    expect(init.headers.Authorization).toBe("Bearer tok-123");
    expect(JSON.parse(init.body).text).toBe("Booked. See itinerary.md."); // markdown stripped
    await screen.findByText("Speaking…");

    // Playback ending re-arms the microphone — that's the loop.
    await waitFor(() => expect(FakeAudio.instances.length).toBe(1));
    act(() => FakeAudio.instances[0].fire("ended"));
    await waitFor(() =>
      expect(invoke.mock.calls.filter((c) => c[0] === "start_dictation").length).toBe(2),
    );
  }, 15000);

  // The shell proxies speech so the Companion's bearer token never enters the webview. When
  // those commands exist they are the route taken — no loopback request is made at all.
  it("prefers the shell's speech proxy, so no token is ever needed in the GUI", async () => {
    mockShell({
      get_companion_status: { ...COMPANION_READY, token: null },
      companion_voices: ["Microsoft Zira", "Microsoft David"],
      companion_speech: [82, 73, 70, 70], // "RIFF"
    });
    const p = props();
    const { rerender } = render(<Composer {...p} voiceReply={null} />);
    await startVoiceMode();

    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith("book the flight"), { timeout: 6000 });
    rerender(<Composer {...p} voiceReply={{ text: "Booked.", nonce: 1 }} />);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("companion_speech", { text: "Booked.", voice: null }),
    );
    await screen.findByText("Speaking…");
    expect(fetchMock).not.toHaveBeenCalled();
  }, 15000);

  it("a proxied failure is reported in the Companion's own words", async () => {
    mockShell({
      get_companion_status: { ...COMPANION_READY, token: null },
      companion_voices: ["Microsoft Zira"],
      companion_speech: new Error("No speech backend on this device."),
    });
    const p = props();
    const { rerender } = render(<Composer {...p} voiceReply={null} />);
    await startVoiceMode();
    await waitFor(() => expect(p.onSend).toHaveBeenCalled(), { timeout: 6000 });

    rerender(<Composer {...p} voiceReply={{ text: "Booked.", nonce: 1 }} />);
    expect((await screen.findByRole("alert")).textContent).toContain("No speech backend on this device.");
    expect(screen.queryByTestId("voice-mode-strip")).toBeNull();
  }, 15000);

  it("barge-in stops playback and hands the microphone straight back", async () => {
    const p = props();
    const { rerender } = render(<Composer {...p} voiceReply={null} />);
    await startVoiceMode();

    await waitFor(() => expect(p.onSend).toHaveBeenCalled(), { timeout: 6000 });
    rerender(<Composer {...p} voiceReply={{ text: "A long spoken answer.", nonce: 1 }} />);
    await screen.findByText("Speaking…");
    await waitFor(() => expect(FakeAudio.instances.length).toBe(1));

    fireEvent.click(screen.getByTestId("voice-mode-bargein"));
    expect(FakeAudio.instances[0].paused).toBe(true);
    await waitFor(() =>
      expect(invoke.mock.calls.filter((c) => c[0] === "start_dictation").length).toBe(2),
    );
  }, 15000);

  // main.tsx renders the app inside StrictMode, so the composer really does mount twice.
  it("opens the microphone exactly once when mounted under StrictMode", async () => {
    const p = props();
    render(
      <StrictMode>
        <Composer {...p} voiceReply={null} />
      </StrictMode>,
    );
    await startVoiceMode();
    await screen.findByTestId("voice-mode-strip");

    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith("book the flight"), { timeout: 6000 });
    expect(invoke.mock.calls.filter((c) => c[0] === "start_dictation").length).toBe(1);
    expect(invoke.mock.calls.filter((c) => c[0] === "cancel_dictation").length).toBe(0);
  }, 15000);

  it("a fast stop/start closes the old recording before opening the new one", async () => {
    render(<Composer {...props()} />);
    await startVoiceMode();
    await screen.findByTestId("voice-mode-strip");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("start_dictation", undefined));

    fireEvent.click(screen.getByLabelText("Stop voice mode"));
    fireEvent.click(await screen.findByLabelText("Start voice mode"));

    await waitFor(() =>
      expect(invoke.mock.calls.filter((c) => c[0] === "start_dictation").length).toBe(2),
    );
    expect(
      invoke.mock.calls
        .map((c) => c[0])
        .filter((name) => name === "start_dictation" || name === "cancel_dictation"),
    ).toEqual(["start_dictation", "cancel_dictation", "start_dictation"]);
  });

  it("stopping voice mode closes the microphone and restores push-to-talk", async () => {
    render(<Composer {...props()} />);
    await startVoiceMode();
    await screen.findByTestId("voice-mode-strip");

    fireEvent.click(screen.getByLabelText("Stop voice mode"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("cancel_dictation", undefined));
    expect(screen.queryByTestId("voice-mode-strip")).toBeNull();
    await screen.findByLabelText("Start dictation");
  });

  it("a Companion that fails mid-reply surfaces the error and leaves text chat alone", async () => {
    const p = props();
    const { rerender } = render(<Composer {...p} voiceReply={null} />);
    await startVoiceMode();
    await waitFor(() => expect(p.onSend).toHaveBeenCalled(), { timeout: 6000 });

    // The Companion explains itself in the body; that message is what the user sees.
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({ error: { message: "No speech backend on this device." } }),
    });
    rerender(<Composer {...p} voiceReply={{ text: "Booked.", nonce: 1 }} />);

    expect((await screen.findByRole("alert")).textContent).toContain("No speech backend");
    expect(screen.queryByTestId("voice-mode-strip")).toBeNull();
    // The composer still works: the textarea and Send are back.
    const box = screen.getByPlaceholderText(/Ask the coworker/) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "type instead" } });
    fireEvent.click(screen.getByLabelText("Send"));
    expect(p.onSend).toHaveBeenCalledWith("type instead", []);
  }, 15000);
});
