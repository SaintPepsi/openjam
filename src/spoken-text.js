// Spoken text: turns mic narration into timestamped phrases while recording.
// Everything here is ON-DEVICE ONLY. The Web Speech API's default mode may send
// audio to a remote service, so nothing starts unless the browser supports
// `processLocally`, and it is always set to true. There is no remote fallback.
// https://developer.mozilla.org/docs/Web/API/SpeechRecognition/processLocally
//
// The recognizer class is passed in, so the logic is unit-testable without a mic.

export function supportsLocalSpeech(SR) {
  return !!SR && "processLocally" in SR.prototype && typeof SR.available === "function" && typeof SR.install === "function";
}

// First of the user's languages the browser can transcribe on-device, or null.
export async function pickLocalLanguage(SR, languages) {
  for (const lang of languages) {
    try {
      if ((await SR.available({ langs: [lang], processLocally: true })) !== "unavailable") return lang;
    } catch {
      // malformed tag: try the next one
    }
  }
  return null;
}

// Loading the on-device model takes a moment (0.5-3.5 s measured on Chrome 159)
// and Chrome drops part of what is said meanwhile, typically the first sentence.
// So the recognizer doesn't listen to the mic directly: it hears it through a
// delay line that holds everything back until the recognizer is ready.
const READY_MARGIN_MS = 300;
// Below FLUSH_TIMEOUT_MS, so stop() can always play out what is still held.
const MAX_LAG_MS = 14_000;
// Every session restart adds to the lag. Past this much, silence nobody needs to
// hear is skipped. Not sooner: a very quiet voice can look like silence.
const CATCH_UP_AFTER_MS = 5000;

// The recognizer reports a phrase up to a second after it began, so the start is
// moved back to where the voice became audible, if that was just before.
const VOICE_LEVEL = 0.02; // peak amplitude, 0..1
const PAUSE_MS = 400; // quiet this long, then loud again = a new onset
const MAX_LATENCY_MS = 1500;
export function voiceOnsetBefore(onsets, t) {
  const recent = onsets.filter((o) => o <= t && o >= t - MAX_LATENCY_MS);
  return recent.length ? recent[recent.length - 1] : t;
}

// The delay line's bookkeeping, apart from Web Audio so it can be tested: how far
// behind the mic the recognizer is, and what it hasn't heard yet. Epoch ms.
export function createLag(clock = Date.now) {
  const voice = []; // { from, to } stretches in which the mic was loud
  let heardUpTo = clock();
  let lag = 0;
  let isOpen = false;
  const unheard = () => voice.find((v) => v.to > heardUpTo);

  return {
    loud() {
      const now = clock();
      const last = voice[voice.length - 1];
      if (last && now - last.to <= PAUSE_MS) last.to = now;
      else voice.push({ from: now, to: now });
    },
    // Recognizer is listening: continue from where it last left off.
    open() {
      const now = clock();
      let from = heardUpTo;
      if (now - from > CATCH_UP_AFTER_MS) {
        const next = unheard();
        from = next ? Math.max(from, next.from - PAUSE_MS) : now;
      }
      lag = Math.min(now - from + READY_MARGIN_MS, MAX_LAG_MS);
      isOpen = true;
      return lag;
    },
    // Recognizer session over. One that never listened has heard nothing.
    hold() {
      if (isOpen) heardUpTo = Math.max(heardUpTo, clock() - lag);
      isOpen = false;
    },
    lagMs: () => lag,
    hasUnheard: () => !!unheard(),
    startOf: (t) => voiceOnsetBefore(voice.map((v) => v.from), t),
  };
}

function createDelayLine(mic) {
  const ctx = new AudioContext();
  const delay = ctx.createDelay(MAX_LAG_MS / 1000);
  const gate = ctx.createGain();
  const out = ctx.createMediaStreamDestination();
  gate.gain.value = 0;
  const source = ctx.createMediaStreamSource(new MediaStream([mic]));
  source.connect(delay).connect(gate).connect(out);

  const lag = createLag();
  const analyser = ctx.createAnalyser();
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const voiceTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    if (samples.some((x) => Math.abs(x) > VOICE_LEVEL)) lag.loud();
  }, 40);

  return {
    ...lag,
    track: out.stream.getAudioTracks()[0],
    open() {
      delay.delayTime.setValueAtTime(lag.open() / 1000, ctx.currentTime);
      gate.gain.setValueAtTime(1, ctx.currentTime);
    },
    hold() {
      lag.hold();
      gate.gain.setValueAtTime(0, ctx.currentTime);
    },
    close() { clearInterval(voiceTimer); ctx.close(); },
  };
}

// Folds recognition results into phrases: { t, endT, text }, wall-clock epoch ms
// like every other lane. t..endT is when the words were being said: the final result
// only arrives after the speaker has paused, so it corrects the text, not the times.
export function createTranscript() {
  const done = [];
  let open = new Map(); // result index -> phrase, for the current recognizer session

  return {
    // `startOf(now)` dates a phrase first heard at `now`.
    results({ resultIndex, results }, now, startOf = (t) => t) {
      for (let i = resultIndex; i < results.length; i++) {
        const text = results[i][0].transcript.trim();
        const phrase = open.get(i);
        if (!text) { open.delete(i); continue; }
        if (phrase) Object.assign(phrase, { text, endT: results[i].isFinal ? phrase.endT : now });
        else {
          // Said right after the previous phrase, without a pause: both would
          // trace back to the same onset, so this one starts where that ended.
          const last = [...done, ...open.values()].pop();
          const t = startOf(now);
          open.set(i, { t: last && t <= last.t ? Math.min(last.endT, now) : t, endT: now, text });
        }
      }
      // Interim guesses can be merged into an earlier result; drop the leftovers.
      for (const i of open.keys()) if (i >= results.length) open.delete(i);
    },
    // Result indices restart at 0 with every recognizer session. Unfinalized
    // phrases are kept: a best guess at the last words beats losing them.
    sessionEnded() {
      done.push(...open.values());
      open = new Map();
    },
    // In order, and never overlapping: a phrase is over once the next one starts.
    phrases: () =>
      [...done, ...open.values()]
        .sort((a, b) => a.t - b.t)
        .map((p, i, all) => (all[i + 1] ? { ...p, endT: Math.min(p.endT, all[i + 1].t) } : p)),
  };
}

// Retrying these can't help; anything else (no-speech, …) just ends the session.
const FATAL = new Set(["not-allowed", "service-not-allowed", "language-not-supported", "audio-capture"]);
const RESTART_DELAY_MS = 250;
const FLUSH_TIMEOUT_MS = 15_000; // for the held-back audio to play out after stop()
const STOP_TIMEOUT_MS = 2000;

// Transcribes `track` until stop(), which resolves { lang, phrases, error }.
// Never throws: a failure is reported in `error` and the audio is unaffected.
export function startSpokenText(SR, mic, lang, makeLine = createDelayLine) {
  const transcript = createTranscript();
  let error = null;
  let lastError = "speech recognition did not start"; // reported only if it never listened
  let everListened = false;
  let stopping = false;
  let active = false; // a recognizer session is running
  let listening = false; // ...and has started taking audio
  let restartTimer = null;
  let line = null;
  let recognizer = null;
  const spokenNow = () => Date.now() - line.lagMs(); // when the audio being heard was said

  function run() {
    try {
      recognizer = new SR();
      recognizer.lang = lang;
      recognizer.processLocally = true;
      recognizer.continuous = true;
      recognizer.interimResults = true;
      recognizer.onaudiostart = () => { line.open(); listening = everListened = true; };
      recognizer.onresult = (e) => transcript.results(e, spokenNow(), line.startOf);
      recognizer.onerror = (e) => { lastError = e.error; if (FATAL.has(e.error)) error = e.error; };
      recognizer.onend = () => {
        active = listening = false;
        line.hold();
        transcript.sessionEnded();
        // The browser ends sessions on its own (silence); keep listening.
        if (!stopping && !error) restartTimer = setTimeout(run, RESTART_DELAY_MS);
      };
      recognizer.start(line.track);
      active = true;
    } catch (err) {
      error = String(err);
    }
  }

  // Resolves once `done()` or after `ms`; polling keeps every exit path in one place.
  async function until(done, ms) {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  if (supportsLocalSpeech(SR)) {
    try {
      line = makeLine(mic);
      run();
    } catch (err) {
      error = String(err);
    }
  } else error = "on-device speech recognition is not supported by this browser";

  return {
    async stop() {
      stopping = true;
      clearTimeout(restartTimer);
      // Stopped between two sessions: one more for what was said since the last.
      if (!active && !error && line.hasUnheard()) run();
      const stoppedAt = Date.now();
      // Let the recognizer hear everything up to the moment of stop().
      await until(() => !active || (listening && spokenNow() >= stoppedAt), FLUSH_TIMEOUT_MS);
      if (active) recognizer.stop(); // delivers the final result, then onend
      await until(() => !active, STOP_TIMEOUT_MS);
      if (active) recognizer.abort();
      line?.close();
      return { lang, phrases: transcript.phrases(), error: error || (everListened ? null : lastError) };
    },
  };
}
