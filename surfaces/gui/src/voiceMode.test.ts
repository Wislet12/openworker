// The two pure pieces voice mode leans on: what actually gets spoken, and how a missing /
// half-configured Companion turns into a sentence the user can act on.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeVoices, speechAvailability } from "./companion";
import { getVoiceModePrefs, setVoiceModePrefs, speakableText } from "./voiceMode";

beforeEach(() => {
  localStorage.clear();
  (globalThis as any).__TAURI__ = { core: { invoke: async () => null } };
});
afterEach(() => {
  delete (globalThis as any).__TAURI__;
  localStorage.clear();
});

describe("speakableText", () => {
  it("reads the words, not the markdown", () => {
    expect(speakableText("## Done\n\n**Booked** the `flight` — see [the plan](./plan.md).")).toBe(
      "Done Booked the flight — see the plan.",
    );
  });

  it("drops fenced code rather than dictating it", () => {
    expect(speakableText("Run this:\n\n```sh\nrm -rf /\n```\n\nThen restart.")).toBe(
      "Run this: Then restart.",
    );
  });

  it("caps a long reply on a sentence boundary", () => {
    const spoken = speakableText(`${"Sentence one. ".repeat(200)}Tail.`);
    expect(spoken.length).toBeLessThanOrEqual(1200);
    expect(spoken.endsWith(".")).toBe(true);
  });

  it("is empty for an empty turn, so the loop re-arms instead of speaking nothing", () => {
    expect(speakableText("")).toBe("");
    expect(speakableText("```js\nconst a = 1;\n```")).toBe("");
  });
});

describe("speechAvailability", () => {
  it("a shell with no companion command at all is a plain unavailable, not an error", () => {
    const a = speechAvailability(null);
    expect(a.ok).toBe(false);
    expect(!a.ok && a.reason).toContain("isn’t available in this version");
  });

  it("stopped, and running-but-speechless, read differently — and a startup gap is quoted", () => {
    const stopped = speechAvailability({ running: false, port: null });
    expect(!stopped.ok && stopped.reason).toContain("isn’t running");
    const withReason = speechAvailability({ running: false, port: null, last_error: "no Node runtime" });
    expect(!withReason.ok && withReason.reason).toContain("no Node runtime");
    const speechless = speechAvailability({ running: true, port: 1, features: { speech: false } });
    expect(!speechless.ok && speechless.reason).toContain("no speech voices");
  });

  it("running without a bound port is not usable", () => {
    const a = speechAvailability({ running: true, port: null, features: { speech: true } });
    expect(a.ok).toBe(false);
    expect(!a.ok && a.reason).toContain("didn’t report a port");
  });

  it("ready carries the port and (when the shell shares it) the token the loop needs", () => {
    const ready = speechAvailability({
      running: true,
      port: 8811,
      token: "tok",
      features: { speech: true },
    });
    expect(ready.ok && ready.port).toBe(8811);
    expect(ready.ok && ready.token).toBe("tok");
    const noToken = speechAvailability({ running: true, port: 8811, features: { speech: true } });
    expect(noToken.ok && noToken.token).toBe(null);
  });

  it("is unavailable in the browser build, whatever a status might say", () => {
    delete (globalThis as any).__TAURI__;
    const a = speechAvailability({ running: true, port: 8811, features: { speech: true } });
    expect(a.ok).toBe(false);
    expect(!a.ok && a.reason).toContain("desktop app");
  });
});

describe("normalizeVoices", () => {
  it("accepts the Companion's plain names, tolerates objects, and ignores junk", () => {
    expect(normalizeVoices(["Microsoft Zira", { id: "river", label: "River" }, 7, {}, " "])).toEqual([
      { id: "Microsoft Zira", label: "Microsoft Zira" },
      { id: "river", label: "River" },
    ]);
  });

  it("is empty for anything that isn't a list", () => {
    expect(normalizeVoices(undefined)).toEqual([]);
    expect(normalizeVoices({})).toEqual([]);
  });
});

describe("voice mode preference", () => {
  it("is on by default and survives a round trip", () => {
    expect(getVoiceModePrefs()).toEqual({ enabled: true, voice: "" });
    setVoiceModePrefs({ enabled: false, voice: "river" });
    expect(getVoiceModePrefs()).toEqual({ enabled: false, voice: "river" });
    setVoiceModePrefs({ voice: "" });
    expect(getVoiceModePrefs().voice).toBe("");
  });
});
