import { test, expect } from "bun:test";
import { createLag, createTranscript, voiceOnsetBefore, startSpokenText, pickLocalLanguage, supportsLocalSpeech } from "../src/spoken-text.js";
import { buildManifest } from "../manifest.js";

const ev = (resultIndex, ...texts) => ({ resultIndex, results: texts.map((transcript) => [{ transcript }]) });

// Drivable stand-in for the browser's recognizer.
function fakeSR() {
  class SR {
    static made = [];
    static available = async ({ langs }) => (langs[0] === "xx" ? "unavailable" : "downloadable");
    static install = async () => true;
    constructor() { SR.made.push(this); }
    start(track) { this.track = track; }
    stop() { this.onend(); }
    abort() {}
  }
  SR.prototype.processLocally = false;
  return SR;
}

test("a phrase is stamped when first heard, not when finalized", () => {
  const t = createTranscript();
  t.results(ev(0, "the"), 1000);
  t.results(ev(0, "the button is broken"), 4000);
  t.results(ev(1, "the button is broken", "see"), 9000);
  expect(t.phrases()).toEqual([
    { t: 1000, endT: 4000, text: "the button is broken" },
    { t: 9000, endT: 9000, text: "see" },
  ]);
});

// Stand-in for the audio delay line (Web Audio isn't available in bun).
function fakeLine(lag = 0, unheard = false) {
  const calls = [];
  const make = () => ({ track: "delayed", open: () => calls.push("open"), hold: () => calls.push("hold"), lagMs: () => lag, startOf: (t) => t, hasUnheard: () => unheard, close: () => calls.push("close") });
  return { make, calls };
}

test("the recognizer hears the delayed audio, and phrases are dated when they were said", async () => {
  const SR = fakeSR();
  const line = fakeLine(400);
  const t0 = Date.now();
  const s = startSpokenText(SR, "mic", "en-US", line.make);
  expect(SR.made[0].track).toBe("delayed");
  expect(line.calls).toEqual([]); // held back until the recognizer listens
  SR.made[0].onaudiostart();
  SR.made[0].onresult(ev(0, "first"));
  // Words still in the delay line when recording stops must not be cut off.
  const out = s.stop();
  setTimeout(() => SR.made[0].onresult(ev(1, "first", "last words")), 300);
  const { phrases } = await out;
  expect(phrases.map((p) => p.text)).toEqual(["first", "last words"]);
  expect(Math.abs(phrases[0].t - (t0 - 400))).toBeLessThan(60);
  expect(line.calls).toEqual(["open", "hold", "close"]);
});

test("the range covers the words, not the pause before the final result", () => {
  const t = createTranscript();
  t.results(ev(0, "it is"), 1000);
  t.results(ev(0, "it is broken"), 2000);
  const final = ev(0, "It is broken");
  final.results[0].isFinal = true;
  t.results(final, 3200);
  expect(t.phrases()).toEqual([{ t: 1000, endT: 2000, text: "It is broken" }]);
});

test("a phrase starts where the voice did, when that was just before", () => {
  expect(voiceOnsetBefore([1000, 6000], 6900)).toBe(6000);
  // Disconfirming: no recent onset (talking without a pause, or a quiet mic).
  expect(voiceOnsetBefore([1000], 6900)).toBe(6900);
  expect(voiceOnsetBefore([7000], 6900)).toBe(6900);
  const t = createTranscript();
  t.results(ev(0, "hi"), 6900, (now) => voiceOnsetBefore([6000], now));
  expect(t.phrases()[0].t).toBe(6000);
});

test("ranges never overlap, and back-to-back phrases don't share a start", () => {
  const t = createTranscript();
  const startOf = (now) => voiceOnsetBefore([1000, 7800], now);
  t.results(ev(0, "one"), 1500, startOf);
  t.results(ev(1, "one", "two"), 2200, startOf); // no pause: same onset as "one"
  t.results(ev(1, "one", "two more"), 8000, startOf);
  t.results(ev(2, "one", "two more", "three"), 8300, startOf); // began while "two" was updating
  expect(t.phrases().map((p) => [p.t, p.endT])).toEqual([[1000, 1500], [1500, 7800], [7800, 8300]]);
});

test("interim guesses merged into an earlier result don't linger, and blanks are dropped", () => {
  const t = createTranscript();
  t.results(ev(0, "hello", "wor"), 1000);
  t.results(ev(0, "hello world"), 1500);
  t.results(ev(1, "hello world", "  "), 1600);
  expect(t.phrases().map((p) => p.text)).toEqual(["hello world"]);
});

test("a new session restarts indices without overwriting earlier phrases", () => {
  const t = createTranscript();
  t.results(ev(0, "first"), 1000);
  t.sessionEnded();
  t.results(ev(0, "second"), 2000);
  expect(t.phrases().map((p) => p.text)).toEqual(["first", "second"]);
});

test("recognition is always local, and resumes after silence", async () => {
  const SR = fakeSR();
  const s = startSpokenText(SR, "mic", "en-US", fakeLine().make);
  expect(SR.made[0].processLocally).toBe(true);
  SR.made[0].onaudiostart();
  SR.made[0].onresult(ev(0, "before"));
  SR.made[0].onerror({ error: "no-speech" });
  SR.made[0].onend();
  await Bun.sleep(300);
  expect(SR.made.length).toBe(2);
  expect(SR.made[1].processLocally).toBe(true);
  SR.made[1].onaudiostart();
  SR.made[1].onresult(ev(0, "after"));
  const out = await s.stop();
  expect(out.phrases.map((p) => p.text)).toEqual(["before", "after"]);
  expect(out.error).toBeNull();
});

test("[disconfirming] a browser without on-device support never starts a recognizer", async () => {
  const SR = fakeSR();
  delete SR.prototype.processLocally;
  expect(supportsLocalSpeech(SR)).toBe(false);
  const out = await startSpokenText(SR, {}, "en-US").stop();
  expect(SR.made.length).toBe(0);
  expect(out.phrases).toEqual([]);
  expect(out.error).toContain("not supported");
});

test("a fatal error is reported and not retried", async () => {
  const SR = fakeSR();
  const s = startSpokenText(SR, "mic", "en-US", fakeLine().make);
  SR.made[0].onerror({ error: "service-not-allowed" });
  SR.made[0].onend();
  await Bun.sleep(300);
  expect(SR.made.length).toBe(1);
  expect((await s.stop()).error).toBe("service-not-allowed");
});

test("the lag doesn't pile up over many restarts, and no speech is skipped", () => {
  let now = 0;
  const lag = createLag(() => now);
  now = 1000;
  lag.open();
  for (let i = 0; i < 60; i++) { // a minute-long pause, a session ending every second
    now += 1000;
    lag.hold();
    now += 700;
    lag.open();
  }
  expect(lag.lagMs()).toBeLessThan(7000);
  // Speech while nobody listens is replayed, however long the gap.
  now += 1000;
  lag.hold();
  const spokenAt = now + 3000;
  for (now = spokenAt; now < spokenAt + 1000; now += 40) lag.loud();
  expect(lag.hasUnheard()).toBe(true);
  now = spokenAt + 6000;
  lag.open();
  expect(now - lag.lagMs()).toBeLessThanOrEqual(spokenAt);
  now += lag.lagMs();
  lag.hold();
  expect(lag.hasUnheard()).toBe(false);
});

test("a session that ends before it listened has heard nothing", () => {
  let now = 0;
  const lag = createLag(() => now);
  now = 3000;
  lag.hold();
  now = 3500;
  lag.open();
  expect(now - lag.lagMs()).toBeLessThanOrEqual(0); // from the very beginning
});

test("words said between two sessions are still heard after stop", async () => {
  const run = async (unheard) => {
    const SR = fakeSR();
    const s = startSpokenText(SR, "mic", "en-US", fakeLine(0, unheard).make);
    SR.made[0].onaudiostart();
    SR.made[0].onend();
    const out = s.stop(); // inside the restart delay
    if (SR.made[1]) { SR.made[1].onaudiostart(); SR.made[1].onresult(ev(0, "one more thing")); }
    return (await out).phrases.map((p) => p.text);
  };
  expect(await run(true)).toEqual(["one more thing"]);
  expect(await run(false)).toEqual([]); // disconfirming: nothing left, no extra session
});

test("a recognizer that never gets to listen is reported, even without a fatal error", async () => {
  const SR = fakeSR();
  const s = startSpokenText(SR, "mic", "en-US", fakeLine().make);
  SR.made[0].onerror({ error: "network" });
  SR.made[0].onend();
  expect((await s.stop()).error).toBe("network");
});

test("picks the first language available on-device, or null", async () => {
  const SR = fakeSR();
  expect(await pickLocalLanguage(SR, ["xx", "en-GB"])).toBe("en-GB");
  expect(await pickLocalLanguage(SR, ["xx"])).toBeNull();
});

test("the AI manifest counts and explains speech, and never lists it as a failure", () => {
  const m = buildManifest({ events: [{ t: 1, kind: "speech", title: "an error", detail: { message: "an error" } }] });
  expect(m.counts.speech).toBe(1);
  expect(m.schema.speech).toContain("said");
  expect(m.failures).toEqual([]);
});
