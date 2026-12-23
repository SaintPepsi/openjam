// Popup controller — drives <openjam-popup> from the background capture engine.
// Same messages the previous popup used (getStatus / start / stop) + the same
// mic-permission flow; only the DOM wiring changed to the component's API/events.

import { renderErrorReport } from "./issue-link.js";
import { supportsLocalSpeech, pickLocalLanguage } from "./src/spoken-text.js";

const ENV = { version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent };
const oj = document.getElementById("oj");
const send = (action, extra) => chrome.runtime.sendMessage({ action, ...extra });

// The popup is anchored to the window the user clicked from, so this query is reliable.
async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

// renderErrorReport bundles the error callout + "Report on GitHub" link AND the
// PII warning into one container. The component has two distinct notice slots —
// a red error box and a gold warning box — so split them: error + link go to
// showError, the PII warning to showWarning. Keeps them visually separate.
function showFailure(error) {
  const tmp = document.createElement("div");
  renderErrorReport(tmp, error, ENV);
  const pii = tmp.querySelector(".pii-warning");
  const piiText = pii ? pii.textContent : "";
  if (pii) pii.remove();
  oj.showError(tmp.innerHTML);
  oj.showWarning(piiText);
}

// Reduced-mode start (another extension blocks the debugger, #48): gold
// notice with one "Manage extension" button per blocking id. Pages can't link
// to chrome://extensions, but an extension may open it with tabs.create.
function showReduced({ warning, blockedBy }) {
  const actions = (blockedBy || []).map((id) => ({ label: "Manage extension " + id.slice(0, 8) + "…", id }));
  oj.showWarning(warning, { actions });
}
oj.addEventListener("oj-action", (e) => {
  chrome.tabs.create({ url: "chrome://extensions/?id=" + encodeURIComponent(e.detail.id) });
});

/* ---------------- record / stop ---------------- */
let toggling = false; // the poll must not re-enable the button while a click is being handled
oj.addEventListener("oj-toggle", async () => {
  toggling = true;
  try { await toggle(); } finally { toggling = false; }
  await refresh();
});

async function toggle() {
  oj.clearNotices();
  const status = await send("getStatus");
  if (status.saving) return;
  if (status.recording) {
    oj.setStatus({ recording: false, saving: true });
    const res = await send("stop");
    if (!res.ok) showFailure(res.error);
    else window.close();                    // report opens in a new tab, popup closes
  } else {
    await ensureSpokenText();
    const res = await send("start", { tabId: await activeTabId() });
    if (!res.ok) showFailure(res.error);
    else if (res.warning) showReduced(res);
  }
}

async function refresh() {
  const s = await send("getStatus");
  oj.setStatus({ recording: !!s.recording, saving: !!s.saving, eventCount: s.eventCount || 0 });
}

/* ---------------- mic narration (audio) ---------------- */
// A getUserMedia prompt can't survive in the toolbar popup, so we only read the
// permission state here and defer the grant to the focused mic-permission page.
async function micGranted() {
  try { return (await navigator.permissions.query({ name: "microphone" })).state === "granted"; }
  catch { return false; }
}

async function listMics(selectedId) {
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  oj.setMics(mics.map((m) => ({ id: m.deviceId, label: m.label || "Microphone" })), selectedId);
}

async function saveAudio(patch) {
  const { audioSettings } = await chrome.storage.local.get("audioSettings");
  const next = { enabled: false, deviceId: null, ...(audioSettings || {}), ...patch };
  if (!next.enabled) next.deviceId = null;
  await chrome.storage.local.set({ audioSettings: next });
}

oj.addEventListener("oj-mic-toggle", async (e) => {
  const enabled = e.detail.enabled;
  await saveAudio({ enabled });
  if (!enabled) { oj.showError(""); return; }   // toggling off abandons the grant flow the error describes
  if (!(await micGranted())) {
    // Popup can't prompt — open the focused permission tab, like the old popup did.
    chrome.tabs.create({ url: chrome.runtime.getURL("mic-permission.html") });
    oj.showError("Opening a tab to grant microphone access — click Allow there, then reopen this popup.");
    return;
  }
  await listMics(null);
  oj.showError("");   // grant is present now: clear any stale "grant access" error
  await ensureSpokenText();
});

oj.addEventListener("oj-mic-change", (e) => saveAudio({ deviceId: e.detail.deviceId }));

async function loadAudio() {
  const { audioSettings } = await chrome.storage.local.get("audioSettings");
  const s = audioSettings || { enabled: false, deviceId: null };
  // The switch reflects real capability, not stored intent: enabled-but-not-granted
  // shows OFF with a hint, so we never render it ON above an empty picker.
  const granted = s.enabled && (await micGranted());
  oj.micEnabled = granted;
  if (granted) await listMics(s.deviceId);
  else if (s.enabled) oj.showWarning("Microphone access isn't granted. Turn narration on to grant it.");
}

/* ---------------- spoken text (on-device transcription) ---------------- */
// audioSettings.spokenLang: the language to transcribe, null = turned off (or
// not possible here), undefined = never set up. On by default with narration.
const SR = globalThis.SpeechRecognition;
let settingUp = null; // one setup at a time, shared by every caller

// Must be called from a user click: install() needs user activation and may
// make Chrome download a language pack. Nothing the user says is ever sent.
function setUpSpokenText() {
  settingUp ??= (async () => {
    const lang = await pickLocalLanguage(SR, navigator.languages);
    let ready = false;
    if (lang) {
      // Saved before the download: closing the popup must not lose the choice.
      await saveAudio({ spokenLang: lang });
      oj.showWarning("Setting up speech-to-text (" + lang + "), one time only, up to a minute. Keep this open. Chrome may download a language pack. Your voice stays on this machine.");
      try { ready = await SR.install({ langs: [lang], processLocally: true }); } catch { /* reported below */ }
    }
    oj.clearNotices();
    const { audioSettings } = await chrome.storage.local.get("audioSettings");
    if (lang && audioSettings.spokenLang !== lang) return; // switched off meanwhile
    oj.setSpokenText({ supported: true, enabled: ready });
    if (ready) return;
    await saveAudio({ spokenLang: null });
    oj.showWarning(lang
      ? "Chrome couldn't set up on-device speech for " + lang + ". Narration will still be recorded as audio."
      : "Chrome has no on-device speech for your languages. Narration will still be recorded as audio.");
  })().finally(() => { settingUp = null; });
  return settingUp;
}

// Narration is on, and text was never set up or its setup was cut short (closed
// browser): the language is saved but Chrome doesn't have it.
async function ensureSpokenText() {
  if (!supportsLocalSpeech(SR) || !(await micGranted())) return;
  const { audioSettings } = await chrome.storage.local.get("audioSettings");
  if (!audioSettings || !audioSettings.enabled || audioSettings.spokenLang === null) return;
  const lang = audioSettings.spokenLang;
  if (settingUp || !lang || (await SR.available({ langs: [lang], processLocally: true })) === "downloadable") await setUpSpokenText();
}

oj.addEventListener("oj-spoken-toggle", async (e) => {
  oj.clearNotices();
  if (e.detail.enabled) await setUpSpokenText();
  else await saveAudio({ spokenLang: null });
});

async function loadSpokenText() {
  if (!supportsLocalSpeech(SR)) return;
  const { audioSettings } = await chrome.storage.local.get("audioSettings");
  const lang = audioSettings ? audioSettings.spokenLang : undefined;
  oj.setSpokenText({ supported: true, enabled: lang !== null });
  if (lang && (await SR.available({ langs: [lang], processLocally: true })) === "downloading") {
    oj.showWarning("Chrome is still downloading the " + lang + " language pack. Spoken text starts once it is ready.");
  }
}

/* ---------------- boot + poll ---------------- */
refresh();
loadAudio();
loadSpokenText();
setInterval(() => { if (!toggling) refresh(); }, 1000);
