// Offscreen document: the ONLY place OpenJam can run getUserMedia + MediaRecorder
// (the MV3 service worker has no DOM). Records mic narration to a webm/opus blob,
// returns it to the worker as a base64 data URL (chrome messaging is JSON-only, so
// a Blob/ArrayBuffer would be lost). Created and closed by background.js per
// recording. Reuses the extension-scoped mic grant obtained in the popup.

import { startSpokenText } from "./src/spoken-text.js";

const MIME = "audio/webm;codecs=opus";
let recorder = null;
let chunks = [];
let stream = null;
let startWall = null;
let spokenText = null; // on-device transcription of the same track, when opted in

async function start(deviceId, spokenLang) {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: deviceId ? { deviceId: { exact: deviceId } } : true,
  });
  chunks = [];
  recorder = new MediaRecorder(stream, MediaRecorder.isTypeSupported(MIME) ? { mimeType: MIME } : undefined);
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  startWall = Date.now();
  recorder.start();
  spokenText = spokenLang ? startSpokenText(globalThis.SpeechRecognition, stream.getAudioTracks()[0], spokenLang) : null;
}

function stop() {
  return new Promise((resolve) => {
    if (!recorder) return resolve(null);
    const finish = async () => {
      const durationMs = Date.now() - startWall;
      const blob = new Blob(chunks, { type: MIME });
      const dataUrl = await new Promise((res) => {
        const fr = new FileReader();
        fr.onloadend = () => res(fr.result);
        fr.readAsDataURL(blob);
      });
      // Before the tracks stop: the recognizer needs a live track to flush.
      const spoken = spokenText ? await spokenText.stop() : null;
      if (stream) stream.getTracks().forEach((t) => t.stop());
      recorder = null; stream = null; spokenText = null;
      resolve({ audio: { dataUrl, mime: MIME, startWall, durationMs }, spoken });
    };
    // It stops by itself when the mic goes away (unplugged): onstop is long past.
    if (recorder.state === "inactive") return finish();
    recorder.onstop = finish;
    recorder.stop();
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "oj-audio-start") {
    start(msg.deviceId || null, msg.spokenLang || null).then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }
  if (msg.type === "oj-audio-stop") {
    stop().then((r) => sendResponse(r)).catch(() => sendResponse(null));
    return true;
  }
});
