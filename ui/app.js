// bambu-mcp web UI. Plain browser JS, no build step.
// All data is rendered with textContent (never innerHTML).
"use strict";

const MODELS = ["x1c", "x1", "x1e", "p1s", "p1p", "a1", "a1mini", "h2d"];
const CONTROL = ["auto", "direct", "ha", "readonly"];
const BEDS = ["", "auto", "textured_plate", "cool_plate", "engineering_plate", "hot_plate"];
const REFRESH_MS = 10000;

const $ = (id) => document.getElementById(id);
let session = null;
let tab = "status";
let timer = null;
let view = null; // settings as loaded

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, opts = {}) {
  const init = { credentials: "same-origin", headers: {} };
  if (opts.body !== undefined) {
    init.method = "POST";
    init.headers["content-type"] = "application/json";
    init.headers["x-bambu-ui"] = "1";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch("api/" + path, init);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "login") {
    showLogin();
    throw new Error("Signed out");
  }
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}

// ---------- shell ----------

function show(section) {
  for (const id of ["login", "status", "settings"]) $(id).hidden = id !== section;
}

function showLogin() {
  session = null;
  clearInterval(timer);
  $("tabs").hidden = true;
  $("logout").hidden = true;
  $("meta").textContent = "";
  show("login");
  $("login-form").token.focus();
}

function banner(text, kind, action) {
  const b = $("banner");
  b.replaceChildren();
  if (!text) {
    b.hidden = true;
    return;
  }
  b.className = "banner" + (kind ? " " + kind : "");
  b.append(h("span", {}, text));
  if (action) b.append(action);
  b.hidden = false;
}

function selectTab(name) {
  tab = name;
  for (const b of $("tabs").querySelectorAll("button")) {
    if (b.dataset.tab === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  show(name);
  clearInterval(timer);
  if (name === "status") {
    loadStatus();
    timer = setInterval(() => document.visibilityState === "visible" && loadStatus(), REFRESH_MS);
  } else {
    loadSettings();
  }
}

async function start() {
  try {
    session = await api("session");
  } catch {
    return;
  }
  $("tabs").hidden = false;
  $("logout").hidden = false;
  $("meta").textContent = "v" + session.version;
  if (!session.settings) $("tabs").querySelector('[data-tab="settings"]').hidden = true;
  selectTab(tab);
}

// ---------- status ----------

const STATE_KIND = {
  printing: "info",
  preparing: "info",
  paused: "warn",
  finished: "ok",
  idle: "ok",
  failed: "bad",
  offline: "bad",
};

function temp(s) {
  return s || "—";
}

function ago(iso) {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return new Date(iso).toLocaleString();
}

function printerCard(p) {
  const st = p.status;
  const card = h("div", { class: "card" });
  const state = st ? st.state : "unknown";
  card.append(
    h(
      "div",
      { class: "row" },
      h("h2", { style: "margin:0" }, p.name),
      h("span", { class: "pill " + (STATE_KIND[state] || "") }, state),
      h("span", { class: "spacer" }),
      h("span", { class: "muted" }, p.id + " · " + p.model),
    ),
  );
  if (p.statusError) card.append(h("p", { class: "error" }, p.statusError));
  if (st) {
    if (st.job && st.job.name) {
      const pct = st.job.progressPct;
      card.append(
        h("p", { style: "margin:8px 0 0" }, st.job.name),
        pct !== undefined && pct !== null
          ? h(
              "div",
              { class: "bar" },
              h("span", { style: "width:" + Math.max(0, Math.min(100, pct)) + "%" }),
            )
          : null,
      );
    }
    const kv = h("dl", { class: "kv" });
    const add = (k, v) =>
      v !== undefined && v !== null && v !== "" && kv.append(h("dt", {}, k), h("dd", {}, v));
    if (st.job) {
      add("Progress", st.job.progressPct !== undefined ? st.job.progressPct + "%" : "");
      add("Layer", st.job.layer);
      add("Remaining", st.job.remainingMin !== undefined ? st.job.remainingMin + " min" : "");
      add("ETA", st.job.eta ? new Date(st.job.eta).toLocaleTimeString() : "");
      add("Ended", st.job.endedAt ? new Date(st.job.endedAt).toLocaleString() : "");
    }
    add("Stage", st.stage);
    add("Nozzle", temp(st.nozzle));
    add("Bed", temp(st.bed));
    add("Chamber", st.chamber !== undefined ? st.chamber + "°C" : "");
    add("Updated", ago(st.updatedAt));
    card.append(kv);
    if (st.hms && st.hms.length) {
      card.append(h("h3", {}, "HMS errors"));
      for (const e of st.hms) {
        card.append(
          h(
            "p",
            { class: e.severity === "fatal" || e.severity === "serious" ? "error" : "" },
            e.code + " — " + (e.description || "no description"),
          ),
        );
      }
    }
  }
  card.append(h("h3", {}, "AMS"));
  if (p.amsError) card.append(h("p", { class: "muted" }, p.amsError));
  if (p.ams) {
    const trays = h("div", { class: "trays" });
    for (const t of p.ams) {
      const where = t.unit === "external" ? "Ext" : "AMS " + t.unit + "·" + t.slot;
      const label = t.empty ? "empty" : [t.type, t.color && t.color.name].filter(Boolean).join(" ");
      trays.append(
        h(
          "div",
          {
            class: "tray" + (t.active ? " active" : ""),
            title: [where, t.name, t.color && t.color.hex].filter(Boolean).join(" · "),
          },
          h("span", {
            class: "sw",
            style: t.color && !t.empty ? "background:" + safeColor(t.color.hex) : "",
          }),
          h(
            "span",
            { class: "t" },
            h("b", {}, where),
            " ",
            label,
            t.remainPct !== null && t.remainPct !== undefined && !t.empty
              ? " " + t.remainPct + "%"
              : "",
          ),
        ),
      );
    }
    card.append(trays);
  }
  const capBox = h("div");
  const btn = h("button", { type: "button", style: "margin-top:12px" }, "Check capabilities");
  btn.addEventListener("click", () => loadCaps(p.id, capBox, btn, true));
  card.append(btn, capBox);
  if (capsCache[p.id]) renderCaps(capBox, capsCache[p.id]);
  return card;
}

function safeColor(hex) {
  return /^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex || "")
    ? (hex[0] === "#" ? hex : "#" + hex).slice(0, 7)
    : "transparent";
}

let capsCache = {};
const CAP_LABEL = {
  haStatus: "HA status",
  haControl: "HA control",
  haCamera: "HA camera",
  lanReachable: "LAN reachable",
  lanAuth: "LAN login (access code)",
  lanControl: "LAN control (Developer Mode)",
  ftps: "FTPS upload",
  camera: "Direct camera",
  slicer: "Slicer",
};

async function loadCaps(id, box, btn, refresh) {
  btn.disabled = true;
  btn.textContent = "Checking…";
  try {
    const r = await api(
      "capabilities?printer=" + encodeURIComponent(id) + (refresh ? "&refresh=1" : ""),
    );
    capsCache[id] = r.caps;
    renderCaps(box, r.caps);
  } catch (err) {
    box.replaceChildren(h("p", { class: "error" }, err.message));
  } finally {
    btn.disabled = false;
    btn.textContent = "Check capabilities";
  }
}

function renderCaps(box, caps) {
  const t = h("table", { class: "caps", style: "margin-top:8px" });
  for (const [k, c] of Object.entries(caps)) {
    const kind = c.ok === true ? "ok" : c.ok === false ? "bad" : "warn";
    const word = c.ok === true ? "yes" : c.ok === false ? "no" : "unknown";
    t.append(
      h(
        "tr",
        {},
        h("td", {}, CAP_LABEL[k] || k),
        h("td", {}, h("span", { class: "pill " + kind }, word)),
        h("td", { class: "muted" }, c.detail || "", c.fix ? h("div", {}, "Fix: " + c.fix) : null),
      ),
    );
  }
  box.replaceChildren(t);
}

async function loadStatus() {
  let s;
  try {
    s = await api("status");
  } catch (err) {
    if (err.message !== "Signed out") banner("Couldn't load status: " + err.message, "bad");
    return;
  }
  if ($("banner").classList.contains("bad")) banner("");
  if (!s.ha) banner("Home Assistant isn't configured, so live status is unavailable.", "bad");
  $("printers").replaceChildren(...s.printers.map(printerCard));

  $("events").replaceChildren(
    ...(s.events.length
      ? s.events
          .slice()
          .reverse()
          .map((e) =>
            h(
              "li",
              {},
              h(
                "span",
                { class: "pill " + (STATE_KIND[e.kind] || (e.kind === "hms" ? "bad" : "")) },
                e.kind,
              ),
              " ",
              e.printer,
              e.job ? " · " + e.job : "",
              e.detail ? " · " + e.detail : "",
              h("div", { class: "muted" }, ago(e.at)),
            ),
          )
      : [h("li", { class: "muted" }, "Nothing since the server started.")]),
  );

  const q = s.queue;
  $("queue").replaceChildren(
    ...(q.error
      ? [h("li", { class: "error" }, q.error)]
      : q.length
        ? q.map((j, i) =>
            h(
              "li",
              {},
              i + 1 + ". " + j.file,
              " ",
              h(
                "span",
                { class: "muted" },
                (j.printer ? "→ " + j.printer : "any printer") +
                  " · " +
                  ago(j.addedAt) +
                  " · id " +
                  j.id,
              ),
            ),
          )
        : [h("li", { class: "muted" }, "Empty.")]),
  );

  const ws = $("workspace");
  ws.replaceChildren(
    h("tr", {}, h("th", {}, "File"), h("th", {}, "Size"), h("th", {}, "Modified")),
  );
  if (!s.workspace.length)
    ws.append(h("tr", {}, h("td", { class: "muted", colspan: 3 }, "No files.")));
  for (const f of s.workspace) {
    ws.append(
      h(
        "tr",
        {},
        h("td", {}, f.path),
        h("td", {}, f.sizeKB >= 1024 ? (f.sizeKB / 1024).toFixed(1) + " MB" : f.sizeKB + " KB"),
        h("td", { class: "muted" }, ago(f.modified)),
      ),
    );
  }

  $("log").textContent = s.log
    .slice()
    .reverse()
    .map((e) => {
      const { t, level, msg, ...rest } = e;
      const extra = Object.keys(rest).length ? " " + JSON.stringify(rest) : "";
      return (
        new Date(t).toLocaleTimeString() + " " + level.toUpperCase().padEnd(5) + " " + msg + extra
      );
    })
    .join("\n");
}

// ---------- settings ----------

function field(label, input, hint) {
  return h("label", {}, label, input, hint ? h("span", { class: "muted" }, hint) : null);
}
function text(name, value, attrs) {
  return h("input", { name, value: value ?? "", ...(attrs || {}) });
}
function num(name, value, attrs) {
  return h("input", { name, type: "number", value: value ?? "", ...(attrs || {}) });
}
function select(name, options, value) {
  return h(
    "select",
    { name },
    options.map((o) => h("option", { value: o, selected: o === (value ?? "") }, o || "(not set)")),
  );
}
function secretState(s) {
  return s.set
    ? h("span", { class: "pill ok secret-state" }, "set" + (s.where ? " · " + s.where : ""))
    : h("span", { class: "pill warn secret-state" }, "not set");
}
function secretField(label, name, state, opts) {
  const wrap = h(
    "label",
    {},
    h("span", { class: "row" }, label, secretState(state)),
    h("input", {
      name,
      type: "password",
      autocomplete: "new-password",
      placeholder: state.set ? "Leave blank to keep" : "Enter to set",
      spellcheck: "false",
    }),
  );
  if (opts && opts.removable && state.set) {
    wrap.append(
      h(
        "label",
        { class: "check" },
        h("input", { type: "checkbox", name: name + "__remove" }),
        "Remove",
      ),
    );
  }
  if (opts && opts.hint) wrap.append(h("span", { class: "muted" }, opts.hint));
  return wrap;
}

function renderSettings(v) {
  view = v;
  const form = $("settings-form");
  form.replaceChildren();
  if (v.restartPending) restartBanner();
  else banner("");

  for (const p of v.printers) {
    const k = (f) => "p." + p.id + "." + f;
    form.append(
      h(
        "fieldset",
        { class: "card" },
        h("h2", {}, p.name + " ", h("span", { class: "muted" }, "(" + p.id + ")")),
        h(
          "div",
          { class: "fields" },
          field("Name", text(k("name"), p.name, { required: true })),
          field("Aliases", text(k("aliases"), p.aliases.join(", ")), "Comma separated"),
          field("Model", select(k("model"), MODELS, p.model)),
          field(
            "Host / IP",
            text(k("host"), p.host, { placeholder: "From Home Assistant" }),
            "Blank = use the IP HA reports",
          ),
          field("Control", select(k("control"), CONTROL, p.control)),
          field("Bed type", select(k("bedType"), BEDS, p.bedType ?? "")),
          field(
            "Nozzle (mm)",
            num(k("nozzleDiameter"), p.nozzleDiameter, { step: "0.2", min: "0.2", max: "2" }),
          ),
          secretField("Access code", k("accessCode"), p.accessCode, {
            removable: true,
            hint: "Printer screen: Settings → Network → Access Code",
          }),
          secretField("Serial", k("serial"), p.serial),
        ),
      ),
    );
  }

  form.append(
    h(
      "fieldset",
      { class: "card" },
      h("h2", {}, "Home Assistant"),
      h(
        "div",
        { class: "fields" },
        field("URL", text("ha.url", v.homeAssistant.url, { type: "url" })),
        secretField("Long-lived token", "ha.token", v.homeAssistant.token),
      ),
    ),
    h(
      "fieldset",
      { class: "card" },
      h("h2", {}, "Slicer, safety and workspace"),
      h(
        "div",
        { class: "fields" },
        h(
          "label",
          { class: "check" },
          h("input", { type: "checkbox", name: "slicer.enabled", checked: v.slicer.enabled }),
          "Slicing enabled",
        ),
        field(
          "Slice timeout (s)",
          num("slicer.timeoutSec", v.slicer.timeoutSec, { min: "1", max: "3600" }),
        ),
        field(
          "Max nozzle °C",
          num("safety.maxNozzleC", v.safety.maxNozzleC, { min: "0", max: "350" }),
        ),
        field("Max bed °C", num("safety.maxBedC", v.safety.maxBedC, { min: "0", max: "120" })),
        field(
          "Max file size (MB)",
          num("workspace.maxFileMB", v.workspace.maxFileMB, { min: "1" }),
        ),
      ),
    ),
    h(
      "div",
      { class: "actions" },
      h("button", { type: "submit", class: "primary" }, "Save"),
      h(
        "span",
        { id: "save-msg", class: "muted" },
        v.secretsFile
          ? "Secrets are saved to " + v.secretsFile + ", never shown here."
          : "Set secretsFile in the config to save secrets here.",
      ),
    ),
  );
}

function restartBanner() {
  const btn =
    session && session.allowRestart
      ? h("button", { type: "button", class: "primary", onclick: restart }, "Restart now")
      : null;
  banner(
    btn
      ? "Saved changes take effect after a restart."
      : "Saved changes take effect after the server restarts (UI restart is off).",
    "",
    btn,
  );
}

/** Only the fields that differ from what was loaded. */
function buildPatch(form) {
  const f = new FormData(form);
  const get = (n) => (f.get(n) ?? "").toString().trim();
  const patch = {};
  const put = (sec, key, val) => {
    patch[sec] = patch[sec] || {};
    patch[sec][key] = val;
  };
  for (const p of view.printers) {
    const k = (x) => "p." + p.id + "." + x;
    const pp = {};
    if (get(k("name")) !== p.name) pp.name = get(k("name"));
    const aliases = get(k("aliases"))
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);
    if (aliases.join("\n") !== p.aliases.join("\n")) pp.aliases = aliases;
    if (get(k("model")) !== p.model) pp.model = get(k("model"));
    if (get(k("control")) !== p.control) pp.control = get(k("control"));
    if (get(k("host")) !== (p.host ?? "")) pp.host = get(k("host")) || null;
    if (get(k("bedType")) !== (p.bedType ?? "")) pp.bedType = get(k("bedType")) || null;
    const nd = get(k("nozzleDiameter"));
    if (nd !== (p.nozzleDiameter === null ? "" : String(p.nozzleDiameter)))
      pp.nozzleDiameter = nd === "" ? null : Number(nd);
    if (f.get(k("accessCode") + "__remove")) pp.accessCode = null;
    else if (get(k("accessCode"))) pp.accessCode = get(k("accessCode"));
    if (get(k("serial"))) pp.serial = get(k("serial"));
    if (Object.keys(pp).length) put("printers", p.id, pp);
  }
  if (get("ha.url") && get("ha.url") !== (view.homeAssistant.url ?? ""))
    put("homeAssistant", "url", get("ha.url"));
  if (get("ha.token")) put("homeAssistant", "token", get("ha.token"));
  const enabled = f.get("slicer.enabled") === "on";
  if (enabled !== view.slicer.enabled) put("slicer", "enabled", enabled);
  const nums = [
    ["slicer", "timeoutSec"],
    ["safety", "maxNozzleC"],
    ["safety", "maxBedC"],
    ["workspace", "maxFileMB"],
  ];
  for (const [sec, key] of nums) {
    const v = get(sec + "." + key);
    if (v !== "" && Number(v) !== view[sec][key]) put(sec, key, Number(v));
  }
  return patch;
}

async function loadSettings() {
  try {
    renderSettings(await api("settings"));
  } catch (err) {
    if (err.message !== "Signed out")
      $("settings-form").replaceChildren(h("p", { class: "error card" }, err.message));
  }
}

async function saveSettings(ev) {
  ev.preventDefault();
  const form = ev.target;
  const patch = buildPatch(form);
  const msg = $("save-msg");
  if (!Object.keys(patch).length) {
    msg.className = "muted";
    msg.textContent = "Nothing changed.";
    return;
  }
  const btn = form.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    const r = await api("settings", { body: patch });
    renderSettings(r.view);
    const m = $("save-msg");
    m.className = "";
    m.textContent = "Saved: " + r.changed.join(", ") + ".";
  } catch (err) {
    msg.className = "error";
    msg.textContent = err.message;
    btn.disabled = false;
  }
}

async function restart() {
  banner("Restarting…");
  try {
    await api("restart", { body: {} });
  } catch (err) {
    banner("Restart failed: " + err.message, "bad");
    return;
  }
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, 1500));
  while (Date.now() - t0 < 60000) {
    try {
      const res = await fetch("/healthz", { cache: "no-store" });
      if (res.ok) {
        banner("Restarted.");
        setTimeout(() => banner(""), 3000);
        capsCache = {};
        return selectTab(tab);
      }
    } catch {
      /* still down */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  banner("The server hasn't come back after a minute. Check pm2 / Docker on the server.", "bad");
}

// ---------- wiring ----------

document.addEventListener("DOMContentLoaded", () => {
  $("login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = ev.target.token;
    $("login-error").textContent = "";
    try {
      await api("login", { body: { token: input.value } });
      input.value = "";
      start();
    } catch (err) {
      $("login-error").textContent = err.message;
    }
  });
  $("logout").addEventListener("click", async () => {
    await api("logout", { body: {} }).catch(() => undefined);
    showLogin();
  });
  for (const b of $("tabs").querySelectorAll("button"))
    b.addEventListener("click", () => selectTab(b.dataset.tab));
  $("settings-form").addEventListener("submit", saveSettings);
  start();
});
