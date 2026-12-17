/**
 * Wi-Fi — Native Home Panel (<tr-wifi-home>).
 *
 * Reads live OS Wi-Fi telemetry through `this.host.run(...)`:
 *   - status --json
 *   - scan --json
 *   - preferred --json
 *   - fleet --json
 *   - power --state on|off --json
 *
 * Every figure comes from a real host command. No placeholder values or fake badges.
 */

const DASH = "—";
const REFRESH_SECONDS = 30;
const MAX_READING_AGE_MS = 60000;
const CONFIRM_MS = 10000;

function freshReading(reading, now = Date.now()) {
  const observed = Date.parse(reading?.observedAt);
  return Number.isFinite(observed) && observed <= now + 1000 && now - observed <= MAX_READING_AGE_MS;
}
const display = value => escapeHtml(value == null || value === "" ? DASH : value);
function table(headers, rows) {
  if (!rows.length) return '<p class="empty">No entries reported.</p>';
  return '<div class="table-wrap"><table><thead><tr>' + headers.map(h => '<th scope="col">' + display(h) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(row => '<tr>' + row.map(cell => '<td>' + display(cell) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
}
function renderDetail(command, data) {
  if (command === "scan" && Array.isArray(data.networks)) {
    return '<p>Nearby networks · ' + display(data.networks.length) + ' observed</p>' + table(["Network", "Channel", "Signal", "Security"], data.networks.map(n => [
      n.ssid || (n.redacted ? "Redacted" : "Unknown"), n.channel, Number.isFinite(n.rssiDbm) ? n.rssiDbm + " dBm" : Number.isFinite(n.signalPercent) ? n.signalPercent + "%" : DASH, n.security
    ]));
  }
  if (command === "preferred" && Array.isArray(data.preferred)) {
    return '<p>Saved profiles · ' + display(data.preferred.length) + '</p>' + table(["Profile name"], data.preferred.map(n => [typeof n === "string" ? n : n?.name]));
  }
  if (command === "fleet" && Array.isArray(data.nodes)) {
    return '<p>Coverage: ' + display(data.coverage) + ' · ' + display(data.okCount) + ' of ' + display(data.eligibleCount ?? data.total) + ' observed; ' + display(data.notApplicableCount ?? 0) + ' not applicable. Missing observations do not establish an outage.</p>' +
      table(["Node", "Observation", "Link", "Reason"], data.nodes.map(n => [n.node, n.state, n.status?.connected === true ? "Associated" : n.status?.connected === false ? "Not associated" : "Unknown", n.code || n.reason]));
  }
  if (command === "diagnose" && data.layers && typeof data.layers === "object") {
    return '<p>Passive evidence — not a reachability test.</p>' + table(["Layer", "State", "Evidence"], Object.entries(data.layers).map(([k,v]) => [k,v?.state,v?.reason])) +
      table(["Signal", "Noise", "SNR", "PHY rate"], [[data.rf?.rssiDbm,data.rf?.noiseDbm,data.rf?.snrDb,data.rf?.phyRateMbps]]);
  }
  if (command === "recovery" && data.checkpoint && typeof data.remoteDisruptiveAllowed === "boolean") {
    return '<p>Independent recovery: ' + display(data.independentRecovery) + '</p><p>' + display(data.reason) + '</p>' +
      table(["Checkpoint", "Permission", "Scope"], [[data.checkpoint.state, data.checkpoint.permission, data.checkpoint.scope]]);
  }
  if (command === "health" && data.schema === "wifi.health.v1") {
    return '<p>Passive link: ' + display(data.state) + ' · signal: ' + display(data.signal) + ' · freshness: ' + display(data.freshness) + '</p><p>Internet and Mesh reachability are untested.</p>';
  }
  if (command === "evidence-status" && data.scope === "read-only-policy") {
    return '<p>Signing policy: ' + display(data.policy) + ' · writer: ' + display(data.writer) + '</p><p>Key access and event persistence are not verified by this check.</p>';
  }
  if (command === "helper-status" && ["verified","missing","unverified","not-required"].includes(data.readiness)) {
    return '<p>Native helper: ' + display(data.readiness) + '</p><p>Association is not verified. Prepare the native helper here if needed.</p>';
  }
  if (command === "observe" && typeof data.eventId === "string" && data.eventId && Number.isFinite(Date.parse(data.committedAt))) {
    return '<p>Signed observation committed.</p><dl><dt>Event</dt><dd>' + display(data.eventId) + '</dd><dt>Committed</dt><dd>' + display(data.committedAt) + '</dd></dl>';
  }
  throw new Error("Unexpected response for " + command);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function asObject(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return null;
}

class WifiHome extends HTMLElement {
  constructor() {
    super();
    this.host = null;
    this.reading = null;
    this.lastError = null;
    this.lastAttempt = null;
    this.busy = false;
    this.confirmPowerOff = null;
    this.timer = null;
    this.connected = false;
    this.target = { node: "", interface: "" };
  }

  connectedCallback() {
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    if (this.connected) return;
    this.connected = true;
    this.render();
    this.timer = setInterval(() => void this.readStatus(), REFRESH_SECONDS * 1000);
    void this.readStatus();
  }

  disconnectedCallback() {
    this.connected = false;
    this.clearJoin();
    this.confirmPowerOff = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runCommand(subcommand, args = [], options) {
    if (!this.host || typeof this.host.run !== "function") {
      throw new Error("The host did not provide a command runner.");
    }
    const scopedReads = ["status","scan","preferred","diagnose","recovery","health"];
    const scoped = [...args];
    if (this.target.node && !scopedReads.includes(subcommand) && subcommand !== "fleet") {
      throw new Error("This action is available only on the local host.");
    }
    if (scopedReads.includes(subcommand)) {
      if (this.target.node) scoped.push("--node", this.target.node);
      if (this.target.interface) scoped.push("--interface", this.target.interface);
    } else if (subcommand === "observe" && this.target.interface) scoped.push("--interface", this.target.interface);
    const raw = options ? await this.host.run(subcommand, [...scoped, "--json"], options) : await this.host.run(subcommand, [...scoped, "--json"]);
    const parsed = asObject(raw);
    if (!parsed || parsed.ok !== true) {
      throw new Error(parsed?.error?.message || `Command "${subcommand}" failed.`);
    }
    return parsed;
  }

  async applyTarget() {
    if (this.busy) return;
    const node = this.shadowRoot.querySelector("#target-node").value.trim();
    const iface = this.shadowRoot.querySelector("#target-interface").value.trim();
    const error = this.shadowRoot.querySelector("#target-error");
    if ((node && !/^[a-zA-Z0-9][a-zA-Z0-9._ '’-]{0,63}$/.test(node)) ||
        (iface && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(iface))) {
      error.textContent = "Invalid node or interface identifier.";
      return;
    }
    error.textContent = "";
    this.target = { node, interface: iface };
    this.clearJoin();
    this.shadowRoot.querySelector("#join-networks").replaceChildren();
    this.reading = null;
    this.lastError = null;
    this.confirmPowerOff = null;
    this.shadowRoot.querySelector("#detail-output").textContent = "";
    await this.readStatus();
  }

  async readStatus() {
    if (this.busy) return;
    this.busy = true;
    this.lastAttempt = new Date();
    this.confirmPowerOff = null;
    this.paint();
    try {
      const next = await this.runCommand("status");
      if (!freshReading(next) || typeof next.interface !== "string" || !next.interface || (this.target.interface && next.interface !== this.target.interface) || !["darwin","linux"].includes(next.platform) || !["on","off","unknown"].includes(next.power) || ![true,false,null].includes(next.connected)) throw new Error("Invalid or stale Wi-Fi status.");
      if (this.reading && (next.interface !== this.reading.interface || next.platform !== this.reading.platform)) this.clearJoin();
      this.reading = next;
      this.lastError = null;
    } catch (err) {
      this.lastError = err?.message || String(err);
    } finally {
      this.busy = false;
      this.paint();
    }
  }

  async togglePower() {
    if (this.target.node || !freshReading(this.reading) || this.busy || this.lastError || !["on", "off"].includes(this.reading.power)) { this.confirmPowerOff = null; this.paint(); return; }
    const nextState = this.reading.power === "on" ? "off" : "on";
    const identity = this.reading.platform + ":" + this.reading.interface + ":" + this.reading.observedAt;
    const confirmed = this.confirmPowerOff?.identity === identity && this.confirmPowerOff.until >= Date.now();
    if (nextState === "off" && !confirmed) {
      this.confirmPowerOff = { identity, until: Date.now() + CONFIRM_MS };
      this.paint();
      return;
    }
    this.confirmPowerOff = null;
    const output = this.shadowRoot.querySelector("#detail-output");
    if (output) output.textContent = `Setting Wi-Fi radio ${nextState}…`;
    this.busy = true;
    this.paint();
    try {
      const args = ["--state", nextState];
      if (this.reading.platform === "darwin") args.push("--interface", this.reading.interface);
      const result = await this.runCommand("power", args);
      if (result.verification !== "radio-readback" || result.power !== nextState) {
        throw new Error("Requested radio state was not verified.");
      }
      if (output) output.textContent = `Verified radio power: ${nextState}.`;
    } catch (err) {
      if (output) output.textContent = `Power change failed: ${err?.message || String(err)}`;
    } finally {
      this.busy = false;
      await this.readStatus();
    }
  }

  async runDetail(command, label) {
    const output = this.shadowRoot.querySelector("#detail-output");
    if (this.busy) return;
    this.busy = true;
    this.confirmPowerOff = null;
    this.paint();
    if (output) output.textContent = `${label}…`;
    try {
      const data = await this.runCommand(command);
      if (output) output.innerHTML = renderDetail(command, data);
      if (command === "scan") this.populateNetworks(data.networks);
    } catch (err) {
      if (output) output.textContent = `${label} failed: ${err?.message || String(err)}`;
    } finally {
      this.busy = false;
      this.paint();
    }
  }


  clearJoin() {
    const root = this.shadowRoot;
    if (!root) return;
    for (const id of ["#join-ssid", "#join-password", "#join-key"]) {
      const field = root.querySelector(id);
      if (field) field.value = "";
    }
    const confirm = root.querySelector("#join-confirm");
    if (confirm) confirm.checked = false;
    const result = root.querySelector("#join-result");
    if (result) result.textContent = "";
  }

  populateNetworks(networks) {
    const list = this.shadowRoot.querySelector("#join-networks");
    list.replaceChildren();
    if (this.target.node || !Array.isArray(networks)) return;
    for (const name of new Set(networks.map(n => n?.ssid).filter(n => typeof n === "string" && n && !/[\x00-\x1f\x7f]/.test(n)))) {
      const option = document.createElement("option");
      option.value = name;
      list.append(option);
    }
  }

  paintJoin() {
    const root = this.shadowRoot;
    const blocked = this.busy || Boolean(this.target.node) || !this.reading || !freshReading(this.reading) || Boolean(this.lastError);
    const mode = root.querySelector("#join-mode").value;
    root.querySelector("#join-password-label").hidden = mode !== "password";
    root.querySelector("#join-key-label").hidden = mode !== "auth";
    for (const control of root.querySelectorAll("#join-form input, #join-form select, #join-submit")) control.disabled = blocked;
    root.querySelector("#join-submit").disabled = blocked || this.reading?.power !== "on" || !root.querySelector("#join-confirm").checked;
    root.querySelector("#btn-prepare").disabled = blocked || this.reading?.platform !== "darwin";
  }

  async prepareHelper() {
    if (this.target.node || this.busy || this.reading?.platform !== "darwin" || !freshReading(this.reading) || this.lastError) return;
    const output = this.shadowRoot.querySelector("#join-result");
    this.busy = true;
    this.paint();
    try {
      const result = await this.runCommand("helper-build");
      if (result.readiness !== "verified") throw new Error();
      output.textContent = "Native Wi-Fi helper ready.";
    } catch {
      output.textContent = "Could not prepare the native helper on this host. Check its build tools and permissions.";
    } finally { this.busy = false; this.paint(); }
  }

  async joinNetwork() {
    const root = this.shadowRoot;
    const output = root.querySelector("#join-result");
    if (this.target.node || this.busy || !freshReading(this.reading) || this.lastError || this.reading?.power !== "on" || !root.querySelector("#join-confirm").checked) return;
    const ssid = root.querySelector("#join-ssid").value;
    const mode = root.querySelector("#join-mode").value;
    const field = root.querySelector("#join-password");
    let password = field.value;
    const key = root.querySelector("#join-key").value.trim();
    field.value = "";
    root.querySelector("#join-confirm").checked = false;
    if (!ssid || new TextEncoder().encode(ssid).length > 32 || /[\x00-\x1f\x7f]/.test(ssid) ||
        !["password","auth","open"].includes(mode) || (mode === "password" && (!password || /[\r\n\x00]/.test(password))) ||
        (mode === "auth" && !/^[A-Z0-9][A-Z0-9_]{1,63}$/.test(key))) {
      password = "";
      output.textContent = "Enter a valid network name and selected credential.";
      this.paint();
      return;
    }
    const iface = this.reading.interface;
    const args = ["--ssid", ssid, "--interface", iface];
    if (mode === "auth") args.push("--secret-key", key);
    this.busy = true;
    this.confirmPowerOff = null;
    this.paint();
    output.textContent = "Connecting on the local execution host…";
    try {
      if (this.reading.platform === "darwin") {
        const helper = await this.runCommand("helper-status");
        if (helper.readiness === "missing") {
          output.textContent = "Preparing the native Wi-Fi helper…";
          const built = await this.runCommand("helper-build");
          if (built.readiness !== "verified") throw new Error("Helper not verified");
        } else if (helper.readiness !== "verified") {
          throw new Error("Helper requires explicit repair");
        }
        // A build may take longer than the status freshness window. Revalidate the
        // exact approved interface before releasing a credential to the owner.
        const current = await this.runCommand("status");
        if (!this.connected || this.target.node || !freshReading(current) || current.platform !== "darwin" ||
            current.interface !== iface || current.power !== "on") throw new Error("Local Wi-Fi target changed");
      }
      if (!this.connected || this.target.node) throw new Error("Local scope changed");
      output.textContent = "Connecting on the local execution host…";
      const pending = mode === "password" ? this.runCommand("connect", args, { stdin: password }) : this.runCommand("connect", args);
      password = "";
      const result = await pending;
      // The sandbox intentionally suppresses secret-operation output; only its success
      // acknowledgement is available. The native owner verifies the requested association.
      if (mode !== "password" && (!["native-association","active-profile"].includes(result.verification) || result.ssid !== ssid || result.interface !== iface)) {
        throw new Error("Unverified connection receipt");
      }
      output.textContent = "Connection accepted; refreshing link status.";
    } catch {
      output.textContent = "Connection could not be verified. Check the network, credential and native helper. If disconnected, use the device’s Wi-Fi menu.";
      return;
    } finally {
      password = "";
      this.busy = false;
      await this.readStatus();
      this.paint();
    }
    if (!this.lastError && freshReading(this.reading) && this.reading.interface === iface && this.reading.connected === true && this.reading.ssid === ssid) {
      output.textContent = "Connected to " + ssid + ". Fresh link status verified.";
    } else if (!this.lastError && freshReading(this.reading) && this.reading.interface === iface && this.reading.connected === true && this.reading.ssidRedacted) {
      output.textContent = "Connection accepted. Link is associated; macOS redacts the network name.";
    } else {
      output.textContent = "Connection accepted, but fresh link identity is not yet confirmed. Refresh after the device reconnects.";
    }
  }

  paint() {
    const stateEl = this.shadowRoot?.querySelector("#state");
    const errEl = this.shadowRoot?.querySelector("#error");
    const bodyEl = this.shadowRoot?.querySelector("#body");
    const powerBtn = this.shadowRoot?.querySelector("#toggle-power");
    if (!stateEl || !errEl || !bodyEl) return;

    if (this.lastError) {
      errEl.hidden = false;
      const attempt = this.lastAttempt ? this.lastAttempt.toLocaleTimeString() : DASH;
      errEl.textContent = `${this.lastError} (attempted ${attempt})`;
    } else {
      errEl.hidden = true;
      errEl.textContent = "";
    }

    const r = this.reading;
    const stale = !!r && (Boolean(this.lastError) || !freshReading(r));
    if (this.confirmPowerOff && this.confirmPowerOff.until < Date.now()) this.confirmPowerOff = null;
    for (const button of this.shadowRoot.querySelectorAll("button:not(#toggle-power)")) button.disabled = this.busy;
    for (const id of ["#btn-observe","#btn-helper","#btn-evidence"]) {
      this.shadowRoot.querySelector(id).disabled = this.busy || Boolean(this.target.node);
    }
    for (const input of this.shadowRoot.querySelectorAll(".target-fields input")) input.disabled = this.busy;
    this.shadowRoot.querySelector("#active-target").textContent = "Inspecting: " + (this.target.node || "Local host") + (this.target.interface ? " · " + this.target.interface : " · Automatic interface");
    this.paintJoin();
    if (!r) {
      stateEl.dataset.state = this.lastError ? "error" : "idle";
      stateEl.textContent = this.lastError ? "Error" : "Not read";
      bodyEl.innerHTML = `<p class="empty">Waiting for a live Wi-Fi reading from this host.</p>`;
      if (powerBtn) powerBtn.disabled = true;
      return;
    }

    const badgeText =
      r.power === "off"
        ? "Radio Off"
        : r.connected
          ? "Connected"
          : r.connected === false ? "Disconnected" : "Link Unknown";
    stateEl.dataset.state =
      r.power === "off" ? "warn" : r.connected ? "ok" : "warn";
    stateEl.textContent = stale ? "Stale · " + badgeText : badgeText;
    if (stale) stateEl.dataset.state = "warn";

    if (powerBtn) {
      powerBtn.disabled = Boolean(this.target.node) || this.busy || stale || !["on", "off"].includes(r.power);
      const scope = r.platform === "linux" ? "All Wi-Fi Radios" : "Radio";
      powerBtn.textContent = r.power === "on" ? (this.confirmPowerOff ? `Confirm: turn off ${scope}` : `Turn Off ${scope}`) : `Turn On ${scope}`;
    }

    const ssidDisplay = r.ssid
      ? escapeHtml(r.ssid)
      : r.ssidRedacted
        ? "Redacted (macOS privacy)"
        : DASH;
    const channelDisplay = r.channel
      ? `${escapeHtml(r.channel)}${r.band ? ` · ${escapeHtml(r.band)}` : ""}${r.width ? ` · ${escapeHtml(r.width)}` : ""}`
      : DASH;

    bodyEl.innerHTML = `
      <dl class="facts">
        <div class="fact"><dt>Interface</dt><dd>${escapeHtml(r.interface || DASH)} (${escapeHtml(r.platform || DASH)})</dd></div>
        <div class="fact"><dt>Radio Power</dt><dd>${escapeHtml(r.power || DASH)}</dd></div>
        <div class="fact"><dt>SSID</dt><dd>${ssidDisplay}</dd></div>
        <div class="fact"><dt>Security</dt><dd>${escapeHtml(r.security || DASH)}</dd></div>
        <div class="fact"><dt>IPv4</dt><dd>${escapeHtml(r.ipv4 || DASH)}</dd></div>
        <div class="fact"><dt>Gateway</dt><dd>${escapeHtml(r.router || DASH)}</dd></div>
        <div class="fact"><dt>Channel</dt><dd>${channelDisplay}</dd></div>
        <div class="fact"><dt>Observed</dt><dd>${r.observedAt ? escapeHtml(new Date(r.observedAt).toLocaleTimeString()) : DASH}</dd></div>
      </dl>
      ${r.privacyNote ? `<p class="note">${escapeHtml(r.privacyNote)}</p>` : ""}
    `;
  }

  render() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          --w-primary: var(--color-primary, #0f766e);
          --w-ok: var(--color-ok, #047857);
          --w-warn: var(--color-warn, #b45309);
          --w-danger: var(--color-danger, #b91c1c);
          --w-text: var(--color-text, #0f172a);
          --w-muted: var(--color-muted, #475569);
          --w-line: var(--color-line, #cbd5e1);
          --w-surface: var(--color-surface, #f8fafc);
          --w-radius: var(--radius, 6px);
          --w-motion: var(--motion, 150ms ease-out);
          font-family: var(--font-body, system-ui, sans-serif);
          color: var(--w-text);
        }
        * { box-sizing: border-box; }
        .card { background: var(--w-surface); border: 1px solid var(--w-line); border-radius: var(--w-radius); padding: 14px; }
        .top { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
        .ident { display: flex; align-items: center; gap: 10px; }
        h2 { margin: 0; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; }
        #state { font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--w-line); color: var(--w-muted); }
        #state[data-state="ok"] { color: var(--w-ok); border-color: var(--w-ok); }
        #state[data-state="warn"] { color: var(--w-warn); border-color: var(--w-warn); }
        #state[data-state="error"] { color: var(--w-danger); border-color: var(--w-danger); }
        .actions { display: flex; gap: 8px; flex-wrap: wrap; }
        .target-fields { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin-bottom: 10px; }
        .target-fields label { display: grid; gap: 4px; flex: 1 1 160px; min-width: 0; font-size: 12px; }
        .target-fields input { min-width: 0; width: 100%; min-height: 44px; padding: 8px; border: 1px solid var(--w-line); border-radius: var(--w-radius); background: transparent; color: inherit; font: inherit; }
        .target-fields [hidden] { display: none; }
        .target-fields input[type="checkbox"] { width: auto; min-height: auto; }
        .target-fields select { min-height: 44px; max-width: 100%; font: inherit; color: inherit; background: var(--w-surface); }
        .target-fields input:focus-visible { outline: 2px solid var(--w-primary); }
        button { min-height: 44px; padding: 8px 14px; font: inherit; font-size: 12px; font-weight: 600; border-radius: var(--w-radius); border: 1px solid var(--w-line); background: transparent; color: var(--w-text); cursor: pointer; transition: border-color var(--w-motion); }
        button:hover { border-color: var(--w-primary); }
        button:focus-visible { outline: 2px solid var(--w-primary); outline-offset: 1px; }
        button[disabled] { opacity: 0.5; cursor: not-allowed; }
        .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin: 0; }
        .fact { border-top: 1px solid var(--w-line); padding-top: 8px; }
        .fact dt { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--w-muted); margin-bottom: 3px; }
        .fact dd { margin: 0; font-family: var(--font-mono, monospace); font-size: 13px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
        .note { margin: 10px 0 0; font-size: 12px; color: var(--w-muted); }
        .error { margin: 0 0 10px; font-size: 12px; color: var(--w-danger); }
        .empty { margin: 0; font-size: 12px; color: var(--w-muted); }
        .detail { margin-top: 14px; }
        #detail-output { margin: 10px 0 0; padding: 10px; background: var(--w-surface); border: 1px solid var(--w-line); border-radius: var(--w-radius); font-family: var(--font-mono, monospace); font-size: 12px; max-height: 16rem; overflow: auto; white-space: pre-wrap; }
        .table-wrap { overflow-x: auto; }
        table { border-collapse: collapse; width: 100%; font-family: var(--font-body, system-ui, sans-serif); text-align: left; }
        th, td { padding: 9px 8px; border-bottom: 1px solid var(--w-line); overflow-wrap: anywhere; }
        th { color: var(--w-muted); font-weight: 600; }
        #detail-output dd { overflow-wrap: anywhere; }
        @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
      </style>
      <section class="card" data-design-component="wifi-status-card" aria-labelledby="wifi-title">
        <div class="top">
          <div class="ident">
            <h2 id="wifi-title">Wi-Fi Link</h2>
            <span id="state" data-state="idle">Not read</span>
          </div>
          <div class="actions">
            <button type="button" id="refresh">Refresh</button>
            <button type="button" id="toggle-power" disabled>Toggle Radio</button>
          </div>
        </div>
        <div class="target-fields" aria-label="Inspection target">
          <label>Mesh node (blank = local)<input id="target-node" maxlength="64" autocomplete="off" placeholder="Local host"></label>
          <label>Interface (blank = automatic)<input id="target-interface" maxlength="32" autocomplete="off" placeholder="Automatic"></label>
          <button type="button" id="apply-target">Inspect target</button>
        </div>
        <p id="active-target" class="note" role="status"></p>
        <p class="note">Remote inspection is read-only. Radio and signed observation controls require the local host.</p>
        <p id="target-error" class="error" role="alert"></p>
        <p class="error" id="error" role="alert" hidden></p>
        <div id="body"></div>
      </section>
      <section class="card detail" aria-labelledby="join-title">
        <h2 id="join-title">Connect to Wi-Fi</h2>
        <p class="note">Local execution host only. Connecting prepares a missing native helper if needed. Changing networks may interrupt this connection. Linux requires an existing saved profile.</p>
        <form id="join-form" class="target-fields">
          <label>Network name<input id="join-ssid" list="join-networks" maxlength="32" autocomplete="off"><datalist id="join-networks"></datalist></label>
          <label>Credential<select id="join-mode"><option value="password">Enter password</option><option value="auth">Saved Auth credential</option><option value="open">Open network</option></select></label>
          <label id="join-password-label">Wi-Fi password<input type="password" id="join-password" maxlength="4096" autocomplete="new-password"></label>
          <label id="join-key-label" hidden>Auth credential name<input id="join-key" maxlength="128" autocomplete="off"></label>
          <label><span><input type="checkbox" id="join-confirm"> I approve connecting this host to the selected network.</span></label>
          <button type="submit" id="join-submit" disabled>Connect</button>
        </form>
        <button type="button" id="btn-prepare">Prepare native helper</button>
        <p id="join-result" class="note" role="status" aria-live="polite"></p>
      </section>
      <section class="detail" data-design-component="wifi-action-bar" aria-label="Wi-Fi inspection actions">
        <div class="actions">
          <button type="button" id="btn-scan">Scan Nearby Networks</button>
          <button type="button" id="btn-preferred">Saved Profiles</button>
          <button type="button" id="btn-fleet">Mesh Fleet Status</button>
          <button type="button" id="btn-diagnose">Diagnose</button>
          <button type="button" id="btn-recovery">Recovery Readiness</button>
          <button type="button" id="btn-health">Link Health</button>
          <button type="button" id="btn-evidence">Signing Readiness</button>
          <button type="button" id="btn-helper">Native Helper Readiness</button>
          <button type="button" id="btn-observe">Record Signed Observation</button>
        </div>
        <p class="note">Recording is explicit and requires configured SSSS signing. Status refreshes never persist observations.</p>
        <div id="detail-output" role="status" aria-live="polite"></div>
      </section>
    `;

    this.shadowRoot.querySelector("#join-form").addEventListener("submit", event => { event.preventDefault(); void this.joinNetwork(); });
    this.shadowRoot.querySelector("#join-confirm").addEventListener("change", () => this.paintJoin());
    this.shadowRoot.querySelector("#join-mode").addEventListener("change", () => { this.shadowRoot.querySelector("#join-password").value = ""; this.shadowRoot.querySelector("#join-confirm").checked = false; this.paintJoin(); });
    for (const id of ["#join-ssid", "#join-key", "#join-password"]) this.shadowRoot.querySelector(id).addEventListener("input", () => { this.shadowRoot.querySelector("#join-confirm").checked = false; this.paintJoin(); });
    this.shadowRoot.querySelector("#btn-prepare").addEventListener("click", () => void this.prepareHelper());
    this.shadowRoot.querySelector("#apply-target")?.addEventListener("click", () => void this.applyTarget());
    this.shadowRoot.querySelector("#refresh")?.addEventListener("click", () => void this.readStatus());
    this.shadowRoot.querySelector("#toggle-power")?.addEventListener("click", () => void this.togglePower());
    this.shadowRoot.querySelector("#btn-scan")?.addEventListener("click", () => void this.runDetail("scan", "Scanning nearby networks"));
    this.shadowRoot.querySelector("#btn-preferred")?.addEventListener("click", () => void this.runDetail("preferred", "Reading saved profiles"));
    this.shadowRoot.querySelector("#btn-fleet")?.addEventListener("click", () => void this.runDetail("fleet", "Checking mesh fleet Wi-Fi"));
    this.shadowRoot.querySelector("#btn-diagnose")?.addEventListener("click", () => void this.runDetail("diagnose", "Assessing passive link evidence"));
    this.shadowRoot.querySelector("#btn-recovery")?.addEventListener("click", () => void this.runDetail("recovery", "Checking recovery prerequisites"));
    this.shadowRoot.querySelector("#btn-health")?.addEventListener("click", () => void this.runDetail("health", "Reading passive health"));
    this.shadowRoot.querySelector("#btn-evidence")?.addEventListener("click", () => void this.runDetail("evidence-status", "Checking signing readiness"));
    this.shadowRoot.querySelector("#btn-helper")?.addEventListener("click", () => void this.runDetail("helper-status", "Checking native helper"));
    this.shadowRoot.querySelector("#btn-observe")?.addEventListener("click", () => void this.runDetail("observe", "Recording signed observation"));
    this.paint();
  }
}

if (!customElements.get("tr-wifi-home")) {
  customElements.define("tr-wifi-home", WifiHome);
}
