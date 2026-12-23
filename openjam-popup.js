/* ============================================================================
 * <openjam-popup> — shared OpenJam popup component
 * ----------------------------------------------------------------------------
 * One source of truth for the OpenJam recording popup, used in BOTH:
 *   1. The marketing landing page  (attribute: demo tilt)
 *   2. The actual Chrome extension  (popup.html — driven by popup.js)
 *
 * Vanilla custom element. No framework, no build step, no remote code — safe
 * for an MV3 extension. Styles live in Shadow DOM so nothing leaks in or out.
 *
 * It only renders features OpenJam actually has:
 *   • Start recording  ↔  Stop & open report
 *   • Mic narration    → a toggle that reveals the microphone device list
 *   • Status (Idle / Recording + event count) and a hint line
 *
 * ── Using it in the extension (popup.html) ──────────────────────────────────
 *   <openjam-popup id="oj"></openjam-popup>
 *   <script src="openjam-popup.js"></script>
 *   <script type="module" src="popup.js"></script>
 *
 * ── Wiring it from popup.js ─────────────────────────────────────────────────
 *   const oj = document.getElementById('oj');
 *   const send = (action, extra) => chrome.runtime.sendMessage({ action, ...extra });
 *
 *   oj.addEventListener('oj-toggle', async () => {
 *     const s = await send('getStatus');
 *     if (s.recording) { const r = await send('stop'); if (r.ok) window.close(); else oj.showError(r.error); }
 *     else { const r = await send('start', { tabId }); if (!r.ok) oj.showError(r.error); }
 *     oj.setStatus(await send('getStatus'));
 *   });
 *   oj.addEventListener('oj-mic-toggle',  e => saveAudio({ enabled: e.detail.enabled }));
 *   oj.addEventListener('oj-mic-change',  e => saveAudio({ deviceId: e.detail.deviceId }));
 *
 *   // Poll status like the current popup does:
 *   setInterval(async () => oj.setStatus(await send('getStatus')), 1000);
 *
 * ── Public API ──────────────────────────────────────────────────────────────
 *   .recording (bool)                 get/set recording state
 *   .setStatus({ recording, saving, eventCount })  saving: button disabled until the report is stored
 *   .setMics([{id,label}], selectedId)
 *   .setSpokenText({ supported, enabled })  "Spoken text" checkbox under the mic picker
 *   .showError(msg) / .showWarning(msg) / .clearNotices()
 *   attributes: recording, mic, demo, tilt
 *   events (bubbling, composed): oj-toggle, oj-mic-toggle{enabled}, oj-mic-change{deviceId}, oj-spoken-toggle{enabled}, oj-action{id}
 * ========================================================================== */
(function () {
  "use strict";
  if (customElements.get("openjam-popup")) return;

  var TPL = document.createElement("template");
  TPL.innerHTML = [
    "<style>",
    ":host{",
    /* tokens:start */
    "  --bg:#0f1115; --bg2:#0b0d12; --panel:#171a21; --panel2:#1d212b;",
    "  --line:#2a2f3a; --line-soft:#212632;",
    "  --fg:#e6e9ef; --muted:#8b93a3; --dim:#5b6472;",
    "  --accent:#6ea8fe; --accent2:#58a6ff; --blue:var(--accent2); --accent-ink:#0b0d12;",
    "  --green:#3fb950; --gold:#d29922; --orange:var(--gold); --terra:#d97757;",
    "  --red:#f85149; --violet:#bc8cff; --audio:#1d2b45;",
    /* tokens:end */
    "  --sans:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,Roboto,sans-serif;",
    "  --mono:ui-monospace,'SF Mono',SFMono-Regular,'Cascadia Code',Menlo,Consolas,monospace;",
    /* text-align is inherited and crosses the shadow boundary: pin it left so a
       centered host page (the landing hero) can't center the popup's text. */
    "  display:block; color:var(--fg); font-family:var(--sans); text-align:left;",
    "}",
    /* 3D wrapper (only tilts when [tilt] is set) */
    ".stage{perspective:1400px}",
    ":host([tilt]) .stage{animation:oj-float 6.5s ease-in-out infinite}",
    "@keyframes oj-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-12px)}}",
    ".card{",
    "  transform-style:preserve-3d; transform:rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg));",
    "  background:linear-gradient(180deg,#1b1f28,#141821); border:1px solid #303747;",
    "  border-radius:16px; padding:13px; box-shadow:0 30px 70px -30px rgba(0,0,0,.85), 0 1px 0 rgba(255,255,255,.06) inset;",
    "}",
    /* header */
    ".head{display:flex; align-items:center; gap:8px; padding:3px 5px 12px}",
    ".fruit{font-size:13px; white-space:nowrap; flex:0 0 auto; margin-right:3px}",
    ".name{font-weight:700; font-size:14px; letter-spacing:-.01em}",
    ".status{margin-left:auto; display:flex; align-items:center; gap:6px; font-family:var(--mono); font-size:10.5px; letter-spacing:.04em; color:var(--muted)}",
    ".dot{width:7px; height:7px; border-radius:50%; background:var(--dim); flex:0 0 auto}",
    ":host([recording]) .dot{background:var(--red); box-shadow:0 0 0 0 rgba(248,81,73,.5); animation:oj-pulse 2s ease-out infinite}",
    ":host([recording]) .st-lbl{color:var(--red)}",
    "@keyframes oj-pulse{0%{box-shadow:0 0 0 0 rgba(248,81,73,.5)}70%{box-shadow:0 0 0 7px rgba(248,81,73,0)}100%{box-shadow:0 0 0 0 rgba(248,81,73,0)}}",
    ".st-meta{color:var(--dim)}",
    /* rows */
    ".row{display:flex; align-items:center; gap:11px; width:100%; text-align:left; box-sizing:border-box;",
    "  background:var(--bg); border:1px solid var(--line); border-radius:11px; padding:12px 13px; margin-bottom:8px;",
    "  color:var(--fg); font-size:14px; font-weight:600; font-family:var(--sans); cursor:pointer;",
    "  transition:border-color .16s ease, background .16s ease, transform .1s ease}",
    ".row:not(.primary):hover{border-color:#3a4252; background:#141922}",
    ".row .ic{width:18px; height:18px; flex:0 0 auto; display:grid; place-items:center}",
    ".ic svg{width:16px; height:16px; stroke:var(--accent); stroke-width:2; fill:none; stroke-linecap:round; stroke-linejoin:round}",
    ".row.primary{background:var(--accent); color:var(--accent-ink); border-color:transparent; justify-content:center; font-weight:700}",
    ".row.primary:disabled{opacity:.6; cursor:progress}",
    ".row.primary .ic svg{stroke:var(--accent-ink)}",
    ".row.primary:hover{background:#8bbcff}",
    ":host([recording]) .row.primary{background:var(--red); color:#fff}",
    ":host([recording]) .row.primary .ic svg{stroke:#fff}",
    ":host([recording]) .row.primary:hover{background:#ff6b63}",
    ".dotr{width:9px; height:9px; border-radius:50%; background:currentColor}",
    /* mic block */
    ".mic{display:block; padding:0; border:1px solid var(--line); border-radius:11px; overflow:hidden; margin-bottom:8px; background:var(--bg); cursor:default}",
    ":host([mic]) .mic{background:var(--audio); border-color:transparent; box-shadow:inset 3px 0 0 var(--accent)}",
    ".mic-head{display:flex; align-items:center; gap:11px; padding:12px 13px; cursor:pointer}",
    ".mic-head .ic svg{stroke:var(--muted)}",
    ":host([mic]) .mic-head .ic svg{stroke:var(--accent)}",
    /* label takes the free space so the mic-sub keeps its width and doesn't
       wrap when the status column appears alongside it */
    ".mic-txt{flex:1 1 auto; min-width:0}",
    ".mic-lbl{font-size:14px; font-weight:600}",
    ".mic-sub{display:block; font-family:var(--mono); font-size:10.5px; font-weight:500; color:var(--dim); margin-top:2px; letter-spacing:.02em}",
    /* switch stacked over the live "listening…" indicator, right-aligned. The
       column centers vertically, so the idle toggle doesn't shift when the
       indicator (recording-only) is absent; when present it lands on the
       mic-sub line, under the toggle. */
    ".sw-col{flex:0 0 auto; display:flex; flex-direction:column; align-items:flex-end; gap:5px}",
    ".sw{width:36px; height:21px; border-radius:999px; background:var(--line); position:relative; flex:0 0 auto; transition:background .18s ease}",
    ".sw::after{content:''; position:absolute; top:2px; left:2px; width:17px; height:17px; border-radius:50%; background:var(--muted); transition:transform .18s ease, background .18s ease}",
    ":host([mic]) .sw{background:var(--accent)}",
    ":host([mic]) .sw::after{transform:translateX(15px); background:var(--accent-ink)}",
    /* mic body (device list) collapses when off */
    ".mic-body{max-height:0; opacity:0; transition:max-height .24s ease, opacity .2s ease; padding:0 13px}",
    ":host([mic]) .mic-body{max-height:120px; opacity:1; padding-bottom:12px}",
    "select{width:100%; box-sizing:border-box; background:var(--bg); color:var(--fg); border:1px solid var(--line);",
    "  border-radius:8px; padding:7px 9px; font-size:12.5px; font-family:var(--sans); margin-bottom:4px}",
    ".spoken{display:flex; align-items:center; gap:8px; margin-top:6px; font-size:12.5px; color:var(--fg); cursor:pointer}",
    ".spoken input{margin:0; accent-color:var(--accent); cursor:pointer}",
    /* "listening…" indicator: shown beside the toggle while recording with mic on */
    ".listening{font-family:var(--mono); font-size:10px; color:var(--accent); letter-spacing:.04em; white-space:nowrap}",
    ".listening::before{content:'\\25CF'; margin-right:4px}",
    /* notices */
    ".notice{font-size:11.5px; border-radius:8px; padding:8px 10px; margin-top:2px; font-weight:600; line-height:1.4}",
    ".err{border:1px solid var(--red); background:rgba(248,81,73,.15); color:#ff7b72}",
    ".warn{border:1px solid var(--gold); background:rgba(210,153,34,.15); color:#e3b341}",
    // Links inside a notice take the notice's own colour: the browser default
    // (#0000ee) on the red box was unreadable (#48 screenshot).
    ".notice a{color:inherit; text-decoration:underline; text-underline-offset:2px; display:inline-block; margin-top:6px}",
    ".warn .act{display:block; margin-top:8px; padding:6px 10px; border:1px solid var(--gold); border-radius:6px; background:transparent; color:inherit; font:inherit; cursor:pointer}",
    ".hint{color:var(--muted); font-size:11.5px; line-height:1.5; padding:4px 5px 2px}",
    ".hint a{color:var(--accent)}",
    "[hidden]{display:none !important}",
    "@media (prefers-reduced-motion:reduce){",
    "  :host([tilt]) .stage{animation:none}",
    "  .card{transition:none} .dot{animation:none !important}",
    "}",
    "</style>",
    "<div class='stage'>",
    "  <div class='card' part='card'>",
    "    <div class='head'>",
    "      <span class='fruit' aria-hidden='true'>🍓🫐🍇🍒</span>",
    "      <span class='name'>OpenJam</span>",
    "      <span class='status'><span class='dot'></span><span class='st-lbl'>Idle</span><span class='st-meta'></span></span>",
    "    </div>",
    "    <button type='button' class='row primary' data-act='toggle'>",
    "      <span class='ic'><span class='dotr'></span></span><span class='t'>Start recording</span>",
    "    </button>",
    "    <div class='mic'>",
    "      <div class='mic-head' data-act='mic' role='switch' tabindex='0' aria-checked='false' aria-label='Mic narration'>",
    "        <span class='ic'><svg viewBox='0 0 24 24' aria-hidden='true'><rect x='9' y='3' width='6' height='11' rx='3'/><path d='M5 11a7 7 0 0 0 14 0M12 18v3'/></svg></span>",
    "        <span class='mic-txt'><span class='mic-lbl'>Mic narration</span><span class='mic-sub'>Off · talk through the bug</span></span>",
    "        <span class='sw-col'>",
    "          <span class='sw' aria-hidden='true'></span>",
    "          <span class='listening' hidden>listening…</span>",
    "        </span>",
    "      </div>",
    "      <div class='mic-body'>",
    "        <select aria-label='Microphone'></select>",
    "        <label class='spoken' hidden><input type='checkbox'>Add spoken text to the report</label>",
    "      </div>",
    "    </div>",
    "    <div class='notice err' hidden></div>",
    "    <div class='notice warn' hidden></div>",
    "    <div class='hint'>Records console, network, errors &amp; a full session replay on the active tab.</div>",
    "  </div>",
    "</div>"
  ].join("");

  class OpenJamPopup extends HTMLElement {
    static get observedAttributes() { return ["recording", "mic", "demo"]; }

    constructor() {
      super();
      this.attachShadow({ mode: "open" }).appendChild(TPL.content.cloneNode(true));
      this._elapsed = 0;
      this._eventCount = 0;
      this._saving = false;
      this._error = "";
      this._warning = "";
      this._warningActions = [];
      this._renderedActions = null; // the actions array the buttons were last built from
      this._reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }

    connectedCallback() {
      var r = this.shadowRoot;
      this._elToggle = r.querySelector("[data-act=toggle]");
      this._elToggleT = r.querySelector(".row.primary .t");
      this._elIcon = r.querySelector(".row.primary .ic");
      this._elMicHead = r.querySelector("[data-act=mic]");
      this._elMicSub = r.querySelector(".mic-sub");
      this._elSelect = r.querySelector("select");
      this._elSpoken = r.querySelector(".spoken");
      this._elSpokenBox = r.querySelector(".spoken input");
      this._elListening = r.querySelector(".listening");
      this._elStLbl = r.querySelector(".st-lbl");
      this._elStMeta = r.querySelector(".st-meta");
      this._elErr = r.querySelector(".err");
      this._elWarn = r.querySelector(".warn");
      this._elWarnText = this._elWarn.appendChild(document.createElement("span"));
      this._elWarnActions = this._elWarn.appendChild(document.createElement("div"));

      // interactions
      this._elToggle.addEventListener("click", () => this._onToggle());
      this._elMicHead.addEventListener("click", () => this._onMic());
      this._elMicHead.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") { e.preventDefault(); this._onMic(); }
      });
      this._elSelect.addEventListener("change", () => {
        this._emit("oj-mic-change", { deviceId: this._elSelect.value || null });
      });
      this._elSpokenBox.addEventListener("change", () => {
        this._emit("oj-spoken-toggle", { enabled: this._elSpokenBox.checked });
      });

      this._render();

      if (this.hasAttribute("demo")) this._startDemo();
      if (this.hasAttribute("tilt")) this._startTilt();
    }

    disconnectedCallback() {
      cancelAnimationFrame(this._tiltRaf);
      this._stopDemo();
      if (this._tiltHandler) window.removeEventListener("mousemove", this._tiltHandler);
    }

    attributeChangedCallback() { if (this._elToggle) this._render(); }

    /* ---------- public API ---------- */
    get recording() { return this.hasAttribute("recording"); }
    set recording(v) { v ? this.setAttribute("recording", "") : this.removeAttribute("recording"); }
    get micEnabled() { return this.hasAttribute("mic"); }
    set micEnabled(v) { v ? this.setAttribute("mic", "") : this.removeAttribute("mic"); }

    setStatus(s) {
      s = s || {};
      if ("recording" in s) this.recording = !!s.recording;
      if ("eventCount" in s && s.eventCount != null) this._eventCount = s.eventCount;
      this._saving = !!s.saving;
      if (this._elToggle) this._elToggle.disabled = this._saving; // round-trip settled: release the re-entrancy guard
      this._render();
    }

    setMics(list, selectedId) {
      this._elSelect.innerHTML = "";
      (list || []).forEach((m) => {
        var o = document.createElement("option");
        o.value = m.id != null ? m.id : m.deviceId;
        o.textContent = m.label || "Microphone";
        if (o.value === selectedId) o.selected = true;
        this._elSelect.appendChild(o);
      });
    }

    // Hidden until the host says the browser can transcribe on-device.
    setSpokenText(s) {
      this._elSpoken.hidden = !s.supported;
      this._elSpokenBox.checked = !!s.enabled;
    }

    showError(msg) { this._error = msg || ""; this._render(); }
    // actions: [{ label, id }] rendered as buttons under the text; each click
    // emits oj-action{id}. The host owns whatever the action does.
    showWarning(msg, opts) { this._warning = msg || ""; this._warningActions = (opts && opts.actions) || []; this._render(); }
    clearNotices() { this._error = ""; this._warning = ""; this._warningActions = []; this._render(); }

    /* ---------- internals ---------- */
    _emit(name, detail) {
      this.dispatchEvent(new CustomEvent(name, { detail: detail || {}, bubbles: true, composed: true }));
    }

    _onToggle() {
      // Re-entrancy guard: ignore a second toggle while a start/stop round-trip
      // is in flight. The button's disabled state IS the flag; setStatus clears
      // it once the host's round-trip settles. Demo has no host, so it clears
      // synchronously below.
      if (this._elToggle.disabled) return;
      this._elToggle.disabled = true;
      // In live mode the host flips state (via setStatus after chrome round-trip).
      // In demo mode we own the state.
      this._emit("oj-toggle", { recording: !this.recording });
      if (this.hasAttribute("demo")) { this._demoToggle(); this._elToggle.disabled = false; }
    }

    _onMic() {
      var next = !this.micEnabled;
      this.micEnabled = next;
      this._render();
      this._emit("oj-mic-toggle", { enabled: next });
    }

    // ui = fn(state): the single place that writes display DOM. Every derived
    // value is read from component state here; handlers mutate state and call
    // _render, so what's shown can't drift from what's true.
    _render() {
      if (!this._elToggle) return;
      this._elMicHead.setAttribute("aria-checked", String(this.micEnabled));
      var rec = this.recording && !this._saving;
      this._elToggleT.textContent = this._saving ? "Saving report…" : rec ? "Stop & open report" : "Start recording";
      this._elIcon.innerHTML = rec
        ? "<svg viewBox='0 0 24 24' aria-hidden='true'><rect x='6' y='6' width='12' height='12' rx='2' fill='currentColor' stroke='none'/></svg>"
        : "<span class='dotr'></span>";
      this._elStLbl.textContent = this._saving ? "Saving" : rec ? "REC" : "Idle";
      // meta: demo shows a timer; live shows the event count
      if (rec) {
        this._elStMeta.textContent = this.hasAttribute("demo")
          ? this._fmt(this._elapsed)
          : (this._eventCount ? this._eventCount + " events" : "");
      } else {
        this._elStMeta.textContent = "";
      }
      this._elMicSub.textContent = this.micEnabled
        ? (rec ? "Recording" : "On · talk through the bug")
        : "Off · talk through the bug";
      this._elListening.hidden = !(rec && this.micEnabled);
      // notices: err carries HTML (issue link); warn is plain text. Hidden when empty.
      this._elErr.innerHTML = this._error || "";
      this._elErr.hidden = !this._error;
      this._elWarnText.textContent = this._warning || "";
      // Buttons carry focus and click state, so rebuild them only when the
      // actions array itself changes (showWarning/clearNotices), never on the
      // per-second status tick.
      if (this._warningActions !== this._renderedActions) {
        this._renderedActions = this._warningActions;
        this._elWarnActions.replaceChildren();
        for (var i = 0; i < this._warningActions.length; i++) {
          var a = this._warningActions[i];
          var b = document.createElement("button");
          b.className = "act";
          b.type = "button";
          b.textContent = a.label;
          b.addEventListener("click", this._emit.bind(this, "oj-action", { id: a.id }));
          this._elWarnActions.appendChild(b);
        }
      }
      this._elWarn.hidden = !this._warning;
    }

    _fmt(ms) {
      var s = Math.floor(ms / 1000), m = Math.floor(s / 60), ss = s % 60;
      return (m < 10 ? "0" : "") + m + ":" + (ss < 10 ? "0" : "") + ss;
    }

    /* ---------- demo mode (marketing) ---------- */
    _startDemo() {
      this.recording = true;
      this.micEnabled = true;
      this.setMics([{ id: "default", label: "MacBook Pro Microphone" }, { id: "ext", label: "External USB Mic" }], "default");
      this._elapsed = 14000;
      this._render();
      // running REC timer
      this._demoTimer = setInterval(() => {
        if (this.recording) { this._elapsed += 1000; this._render(); }
      }, 1000);
    }

    _stopDemo() {
      if (this._demoTimer) clearInterval(this._demoTimer);
    }

    _demoToggle() {
      // Demo owns its own state (no host round-trip). Stopping clears the
      // recording flag and stops the REC timer; starting spins a fresh demo.
      // _render reflects the flipped state either way.
      if (this.recording) {
        this.recording = false;
        this._stopDemo();
        this._elapsed = 0;
        this._eventCount = 0;
        this._render();
      } else {
        this._startDemo();
      }
    }

    /* ---------- 3D tilt (marketing hero) ---------- */
    _startTilt() {
      if (this._reduce) { this.style.setProperty("--rx", "6deg"); this.style.setProperty("--ry", "-8deg"); return; }
      var card = this.shadowRoot.querySelector(".card");
      var hovering = false, tx = 6, ty = -8, cx = 6, cy = -8;
      this._tiltHandler = (e) => {
        var r = this.getBoundingClientRect();
        var px = (e.clientX - (r.left + r.width / 2)) / r.width;
        var py = (e.clientY - (r.top + r.height / 2)) / r.height;
        if (Math.abs(px) > 1.4 || Math.abs(py) > 1.4) { hovering = false; return; }
        tx = 6 - py * 12; ty = -8 + px * 16; hovering = true;
      };
      window.addEventListener("mousemove", this._tiltHandler, { passive: true });
      var loop = () => {
        var t = Date.now();
        var targetX = hovering ? tx : 6 + Math.sin(t / 1700) * 1.6;
        var targetY = hovering ? ty : -8 + Math.cos(t / 1500) * 1.6;
        cx += (targetX - cx) * 0.09; cy += (targetY - cy) * 0.09;
        card.style.setProperty("--rx", cx.toFixed(2) + "deg");
        card.style.setProperty("--ry", cy.toFixed(2) + "deg");
        this._tiltRaf = requestAnimationFrame(loop);
      };
      this._tiltRaf = requestAnimationFrame(loop);
    }
  }

  customElements.define("openjam-popup", OpenJamPopup);
})();
