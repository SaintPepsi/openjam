# Spoken text

Part of the [OpenJam feature set](README.md).

## What it does

Turns [mic narration](audio-narration.md) into text and puts each phrase in the report **at
the moment it was said**:

- a `speech` row on the timeline, between the console, network and error events around it
  (searchable and filterable like any other event), with the range it was said in
  (`+6.02s – 8.41s`),
- a caption over the [session replay](session-replay.md) while the phrase is being spoken,
- an event in `#openjam-data`, so an AI agent can read what you said next to what happened.

All three are in the downloaded HTML and work offline.

It comes with narration: turn on "Mic narration" in the popup and spoken text is on too. Untick
"Add spoken text to the report" to record audio only. The choice is remembered as
`audioSettings.spokenLang` (the language, `null` when off, absent until the first use sets it up).

Transcription runs **while you record**, in the offscreen document that already holds the
microphone (`src/spoken-text.js`), using the browser's `SpeechRecognition` with
[`processLocally`](https://developer.mozilla.org/docs/Web/API/SpeechRecognition/processLocally)
always on. OpenJam never uses the API's remote mode, not even as a fallback.

## What to expect / limitations

- **Your voice stays on your machine.** The first narrated recording (or turning narration
  on) sets up speech, and Chrome may download a language pack, which can take several seconds. That is Chrome fetching a speech model; no audio or report data is sent.
- **Needs a browser with on-device speech recognition.** Without it, the checkbox isn't shown.
- **Language** is the first of your browser's languages that has on-device support. There is no
  picker yet.
- **It is a machine transcript.** Expect mistakes, especially in names and jargon. The audio is
  still in the report as the reference.
- **Timing** runs from where your voice became audible to the last word recognized, give or take
  about half a second. If you talk without pausing, a phrase's start can trail by up to a second.
  The speech model needs a moment to load when recording starts; the audio is held back
  until it is ready so the first words aren't lost, which can make stopping take a few seconds.
- **Fail-open.** If transcription can't run, the audio is still recorded and the timeline gets a
  "Spoken text unavailable" warning with the reason.
- **Not retroactive.** Existing reports aren't transcribed.
- **Spoken secrets become searchable text.** Check the transcript before sharing a report.

## Test data

- Phrase timing, session restarts, local-only guard: `test/spoken-text.test.js`
- Recording → downloaded HTML, captions, popup opt-in: `e2e/spoken-text.spec.mjs`. The test
  browser has no speech model, so the recognizer's output is stubbed there.

## Related

- [Audio narration](audio-narration.md) — the track being transcribed
- [Bug report export](bug-report.md) — the file the text ends up in
- [AI manifest](ai-manifest.md) — counts and describes `speech` events
- [Privacy & data control](privacy.md) — nothing uploaded; you decide what's shared
