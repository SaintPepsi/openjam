// Spoken text: narration transcribed on-device, shown where it was said.
// Chromium test builds ship no speech model, so the recognizer's OUTPUT is
// stubbed; everything downstream (worker, report, export, player) is real.
//
//   npm run build && npx playwright test e2e/spoken-text.spec.mjs
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { buildReportHTML } from "../report-builder.js";
import { launchExtension, serveFixture, openPopup, tabIdOf, sendAction, stopAndOpenViewer } from "../test/e2e/harness.mjs";

test.describe.configure({ mode: "serial" }); // one browser, recordings are global state

let context, extensionId, fixtureServer;
test.beforeAll(async () => {
  ({ context, extensionId } = await launchExtension());
  fixtureServer = await serveFixture();
});
test.afterAll(async () => {
  await context?.close();
  await fixtureServer?.close();
});

const audioSettings = (page) => page.evaluate(async () => (await chrome.storage.local.get("audioSettings")).audioSettings);

async function record(spokenLang) {
  const popup = await openPopup(context, extensionId);
  await popup.evaluate((v) => chrome.storage.local.set({ audioSettings: v }), { enabled: true, deviceId: null, spokenLang });
  const fixture = await context.newPage();
  await fixture.goto(fixtureServer.url);
  const started = await sendAction(popup, { action: "start", tabId: await tabIdOf(popup, fixtureServer.url) });
  expect(started.ok).toBe(true);
  await fixture.bringToFront();
  await fixture.locator("#inc").click();
  await fixture.waitForTimeout(600);
  return { popup, fixture };
}

// ---- capture → export -----------------------------------------------------

test("a spoken phrase lands in the downloaded HTML at the moment it was said", async () => {
  const { popup, fixture } = await record("en-US");
  // Stand in for the recognizer: answer the stop message with one phrase.
  await context.serviceWorkers()[0].evaluate(() => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      const res = await real(msg);
      if (msg.type !== "oj-audio-stop") return res;
      chrome.runtime.sendMessage = real;
      const t = res.audio.startWall + 200;
      return { ...res, spoken: { lang: "en-US", error: null, phrases: [{ t, endT: t + 300, text: "this counter is wrong" }] } };
    };
  });
  const viewer = await stopAndOpenViewer(context, popup);
  const [download] = await Promise.all([viewer.waitForEvent("download"), viewer.locator("#download").click()]);
  const page = await context.newPage();
  await page.setContent(await readFile(await download.path(), "utf8"), { waitUntil: "load" });

  const row = page.locator(".timeline .row", { hasText: "this counter is wrong" });
  await expect(row).toBeVisible();
  await expect(row.locator(".badge")).toHaveText("speech");
  // The range it was said in, on one line.
  await expect(row.locator(".time")).toHaveText(/^\+\d+\.\d\ds – \d+\.\d\ds$/);
  const [from, to] = (await row.locator(".time").innerText()).match(/[\d.]+/g).map(Number);
  expect(to - from).toBeCloseTo(0.3, 1);
  const cell = await row.locator(".time").evaluate((e) => [e.scrollWidth, e.clientWidth]);
  expect(cell[0]).toBeLessThanOrEqual(cell[1]);
  // Disconfirming: a momentary event has no range.
  await expect(page.locator(".timeline .row", { hasText: "Recording started" }).locator(".time")).not.toContainText("–");
  // In order: after the recording started, before it stopped.
  const rows = await page.locator(".timeline .row").allInnerTexts();
  const at = (s) => rows.findIndex((r) => r.includes(s));
  expect(at("Recording started")).toBeLessThan(at("this counter is wrong"));
  expect(at("this counter is wrong")).toBeLessThan(at("Recording stopped"));

  for (const p of [page, viewer, fixture, popup]) await p.close();
});

test("[disconfirming] no on-device model: audio is kept and the report says why there is no text", async () => {
  // Unstubbed: the real recognizer in this Chromium has no language pack.
  const { popup, fixture } = await record("en-US");
  const viewer = await stopAndOpenViewer(context, popup);
  await expect(viewer.locator(".timeline .row", { hasText: "Spoken text unavailable" })).toBeVisible();
  await expect(viewer.locator(".timeline .kind-speech")).toHaveCount(0);
  await expect(viewer.locator(".oj-waveform")).toBeVisible(); // narration survived
  for (const p of [viewer, fixture, popup]) await p.close();
});

test("[disconfirming] spoken text off: no phrases and no warning", async () => {
  const { popup, fixture } = await record(null);
  const viewer = await stopAndOpenViewer(context, popup);
  await expect(viewer.locator(".timeline .row").first()).toBeVisible();
  await expect(viewer.locator(".timeline .row", { hasText: "Spoken text" })).toHaveCount(0);
  await expect(viewer.locator(".timeline .kind-speech")).toHaveCount(0);
  for (const p of [viewer, fixture, popup]) await p.close();
});

test("clicking Start again while the report is being saved can't wipe the recording", async () => {
  // Regression: finishing the transcript takes seconds, the popup already offered
  // "Start recording", and a second start reset the session before it was saved:
  // the report had the audio but no replay. Disconfirming input: drop the
  // session.stopping check in startRecording().
  const { popup, fixture } = await record(null);
  await context.serviceWorkers()[0].evaluate(() => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === "oj-audio-stop") { chrome.runtime.sendMessage = real; await new Promise((r) => setTimeout(r, 3500)); }
      return real(msg);
    };
  });
  const tabId = await tabIdOf(popup, fixtureServer.url);
  const viewerOpens = context.waitForEvent("page");
  const stopped = sendAction(popup, { action: "stop" });
  await popup.waitForTimeout(1500);

  const button = popup.locator("[data-act=toggle]");
  await expect(button).toBeDisabled();
  await expect(button).toHaveText("Saving report…");
  const again = await sendAction(popup, { action: "start", tabId });
  expect(again.ok).toBe(false);
  expect(again.error).toContain("still being saved");

  await stopped;
  const viewer = await viewerOpens;
  const row = (text) => viewer.locator(".timeline .row", { hasText: text });
  await expect(row("Recording stopped")).toHaveCount(1);
  await expect(row("counter is now 1")).toHaveCount(1);
  // The 3.5 s of saving aren't part of the recording. Disconfirming input:
  // measure durationMs in finalizeRecording() again.
  const seconds = async (l) => {
    const [, n, unit] = (await l.innerText()).match(/([\d.]+)(ms|s)/);
    return unit === "s" ? Number(n) : n / 1000;
  };
  const stoppedAt = await seconds(row("Recording stopped").locator(".time"));
  expect(await seconds(viewer.locator("header .meta div", { hasText: "Duration" })) - stoppedAt).toBeLessThan(2);
  await expect(viewer.frameLocator("#replay .replayer-wrapper iframe").locator("#counter")).toBeAttached();

  // Once saved, recording works again.
  await expect(button).toBeEnabled();
  await expect(button).toHaveText("Start recording");
  expect((await sendAction(popup, { action: "start", tabId })).ok).toBe(true);
  const second = await stopAndOpenViewer(context, popup);
  for (const p of [second, viewer, fixture, popup]) await p.close();
});

test("a microphone that disappears mid-recording still leaves its audio", async () => {
  // The real recorder page, opened as a tab so the test can end the mic track.
  // Disconfirming input: always wait for onstop in offscreen.js stop().
  const popup = await openPopup(context, extensionId);
  const recorder = await context.newPage();
  await recorder.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => (window.micStream = await real(c));
  });
  await recorder.goto(`chrome-extension://${extensionId}/offscreen.html`);
  const tell = (msg) => popup.evaluate((m) => Promise.race([
    chrome.runtime.sendMessage(m),
    new Promise((r) => setTimeout(() => r("no answer"), 4000)),
  ]), msg);
  expect(await tell({ type: "oj-audio-start" })).toEqual({ ok: true });
  await recorder.waitForTimeout(500);
  await recorder.evaluate(() => window.micStream.getTracks().forEach((t) => t.stop()));
  await recorder.waitForTimeout(300);
  const res = await tell({ type: "oj-audio-stop" });
  expect(res).not.toBe("no answer");
  expect(res.audio.dataUrl.length).toBeGreaterThan(500);
  for (const p of [recorder, popup]) await p.close();
});

// ---- captions in the exported player --------------------------------------

const STUB_ENGINE = {
  ENGINE_IIFE:
    "window.RRWebReplayer=function(){var t=0;return{getMetaData:function(){return{totalTime:10000}}," +
    "getCurrentTime:function(){return t},on:function(){},pause:function(x){t=x},play:function(){},setConfig:function(){}};};",
  ENGINE_CSS: "",
};
const phrase = (t, endT, text) => ({ t, rel: t - 1000, kind: "speech", title: text, detail: { message: text, endT } });
const report = (events) => ({
  meta: { capturedAt: 1000 }, device: {}, events, audio: null,
  rrwebEvents: [{ type: 4, timestamp: 1000 }, { type: 3, timestamp: 11000 }],
});

test("captions show each phrase while it is being said, and nothing in between", async () => {
  const page = await context.newPage();
  const html = "<img src=x onerror=window.pwned=1>";
  await page.setContent(buildReportHTML(report([phrase(3000, 4000, "first"), phrase(8000, 9000, html)]), STUB_ENGINE), { waitUntil: "load" });
  const caption = page.locator(".oj-caption");
  const bar = page.locator(".oj-progress");
  const { width } = await bar.boundingBox();
  const seek = (ms) => bar.click({ position: { x: (width * ms) / 10000, y: 4 } });

  await expect(caption).toBeHidden(); // 0s
  await seek(2500);
  await expect(caption).toHaveText("first");
  await expect(caption).toBeVisible();
  await seek(5500);
  await expect(caption).toBeHidden();
  await seek(7500);
  await expect(caption).toHaveText(html); // shown as text, never as markup
  expect(await page.evaluate(() => window.pwned)).toBeUndefined();
  await page.close();
});

// ---- popup setup ----------------------------------------------------------

// The recognizer class is stubbed (no speech model here); the popup is real.
async function popupWithSpeech({ installs, spokenLang, installMs = 0 }) {
  const page = await context.newPage();
  await page.addInitScript(({ installs, installMs }) => {
    class SR {
      static available = async () => (window.installs ? "available" : "downloadable");
      static install = async () => {
        window.installs = (window.installs || 0) + 1;
        await new Promise((r) => setTimeout(r, installMs));
        return installs;
      };
    }
    SR.prototype.processLocally = false;
    window.SpeechRecognition = SR;
    window.close = () => {}; // stopping closes the popup; keep it for assertions
  }, { installs, installMs });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate((v) => chrome.storage.local.set({ audioSettings: v }), { enabled: true, deviceId: null, spokenLang });
  await page.reload();
  return page;
}
const checkbox = (popup) => popup.getByLabel("Add spoken text to the report");
const pressStart = (popup) => popup.locator("[data-act=toggle]").click();

test("narration brings spoken text by default: the first Start sets it up", async () => {
  // Regression: it was a separate opt-in, easy to miss, and the report came
  // out with audio but no text. Disconfirming input: drop ensureSpokenText().
  const popup = await popupWithSpeech({ installs: true });
  await expect(checkbox(popup)).toBeChecked();
  await pressStart(popup);
  await expect.poll(async () => (await audioSettings(popup)).spokenLang).toBeTruthy();
  expect(await popup.evaluate(() => window.installs)).toBe(1);
  await popup.reload();
  await expect(checkbox(popup)).toBeChecked();
  // The whole row fits inside the mic panel, which clips its overflow.
  // Polled: the panel animates open.
  await expect.poll(async () => {
    const row = await popup.locator(".spoken").boundingBox();
    const panel = await popup.locator(".mic").boundingBox();
    return panel.y + panel.height - (row.y + row.height);
  }).toBeGreaterThanOrEqual(0);
  await popup.close();
});

test("[disconfirming] unticked stays off: Start does not set speech up again", async () => {
  const popup = await popupWithSpeech({ installs: true });
  await checkbox(popup).uncheck();
  await expect.poll(async () => (await audioSettings(popup)).spokenLang).toBeNull();
  await popup.reload();
  await expect(checkbox(popup)).not.toBeChecked();
  await pressStart(popup);
  await expect(popup.locator(".err")).toBeVisible(); // this tab isn't recordable: Start has finished
  expect(await popup.evaluate(() => window.installs)).toBeUndefined();
  expect((await audioSettings(popup)).spokenLang).toBeNull();
  await popup.close();
});

test("a setup that was cut short is finished by the next Start", async () => {
  // Disconfirming input: only set up when spokenLang is undefined.
  const popup = await popupWithSpeech({ installs: true, spokenLang: "en-US" });
  await pressStart(popup);
  await expect(popup.locator(".err")).toBeVisible(); // Start has finished
  expect(await popup.evaluate(() => window.installs)).toBe(1);
  await popup.close();
});

test("Start stays disabled while speech is being set up", async () => {
  // Regression: the 1 s status poll re-enabled it, and a second click started
  // the recording twice. Disconfirming input: poll without the toggling check.
  const popup = await popupWithSpeech({ installs: true, installMs: 2500 });
  const button = popup.locator("[data-act=toggle]");
  await pressStart(popup);
  await popup.waitForTimeout(1600); // past a poll
  await expect(popup.locator(".warn")).toContainText("Setting up speech-to-text");
  expect(await button.isDisabled()).toBe(true);
  await expect(button).toBeEnabled(); // disconfirming: released once handled
  await popup.close();
});

test("two starts at once make one recording", async () => {
  // Disconfirming input: drop the second session.recording check in startRecording().
  const popup = await openPopup(context, extensionId);
  const fixture = await context.newPage();
  await fixture.goto(fixtureServer.url);
  await popup.evaluate(() => chrome.storage.local.set({ audioSettings: { enabled: false } }));
  const tabId = await tabIdOf(popup, fixtureServer.url);
  const results = await popup.evaluate((id) => Promise.all([1, 2].map(() => chrome.runtime.sendMessage({ action: "start", tabId: id }))), tabId);
  expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
  const viewer = await stopAndOpenViewer(context, popup);
  await expect(viewer.locator(".timeline .row", { hasText: "Recording started" })).toHaveCount(1);
  for (const p of [viewer, fixture, popup]) await p.close();
});

test("unticking during setup is respected when setup finishes", async () => {
  // Disconfirming input: drop the "switched off meanwhile" check in popup.js.
  const popup = await popupWithSpeech({ installs: true, spokenLang: null, installMs: 1200 });
  await checkbox(popup).check();
  await popup.waitForTimeout(300);
  await checkbox(popup).uncheck();
  await popup.waitForTimeout(1500);
  await expect(checkbox(popup)).not.toBeChecked();
  expect((await audioSettings(popup)).spokenLang).toBeNull();
  await popup.close();
});

test("[disconfirming] a failed setup switches it off and says so", async () => {
  const popup = await popupWithSpeech({ installs: false, spokenLang: null });
  await checkbox(popup).click();
  await expect(popup.locator(".warn")).toContainText("couldn't set up on-device speech");
  await expect(checkbox(popup)).not.toBeChecked();
  expect((await audioSettings(popup)).spokenLang).toBeNull();
  await popup.close();
});
