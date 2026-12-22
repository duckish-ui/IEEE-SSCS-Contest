const $ = (id) => document.getElementById(id);
let devices = [], open = null, registering = false;

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body && JSON.stringify(body) });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

// All text goes in through textContent, so names can't inject markup.
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
function button(text, onClick) {
  const b = el("button", text);
  b.onclick = () => run(onClick);
  return b;
}
async function run(fn) {
  $("error").hidden = true;
  try { await fn(); } catch (err) {
    if (err.status === 401 && $("auth").hidden) return showAuth();
    $("error").textContent = err.message;
    $("error").hidden = false;
  }
}
function onSubmit(id, fn) {
  $(id).onsubmit = (e) => { e.preventDefault(); run(() => fn(Object.fromEntries(new FormData(e.target)), e.target)); };
}

function showAuth() { $("auth").hidden = false; $("home").hidden = $("logout").hidden = true; }

async function refresh() {
  const [alerts, list] = await Promise.all([api("GET", "/api/alerts"), api("GET", "/api/devices")]);
  devices = list;
  $("auth").hidden = true; $("home").hidden = $("logout").hidden = false;

  $("alerts").replaceChildren(...(alerts.length ? alerts.map((a) => {
    const li = el("li"); li.append(el("span", a.message, "bad"), button("Dismiss", async () => { await api("POST", `/api/alerts/${a.id}/ack`); await refresh(); }));
    return li;
  }) : [el("li", "Nothing right now.", "muted")]));

  $("devices").replaceChildren(...devices.map((d) => {
    const row = el("div", undefined, "row");
    const state = d.lastSeenAt ? (d.online ? "online" : `offline since ${new Date(d.lastSeenAt).toLocaleString()}`) : "never connected";
    row.append(button(d.name, () => { open = d.id; return detail(); }), el("span", state, d.online ? "ok" : "muted"));
    return row;
  }));
  if (open) await detail();
}

async function detail() {
  const d = devices.find((x) => x.id === open);
  const base = `/api/devices/${d.id}`;
  const [schedules, doses] = await Promise.all([api("GET", `${base}/schedules`), api("GET", `${base}/doses`)]);
  $("detail").hidden = false;
  $("detail-name").textContent = d.name;
  $("add-schedule").hidden = $("add-member").hidden = d.role !== "doctor";
  $("csv").href = `${base}/doses.csv`;
  $("schedules").replaceChildren(...schedules.map((s) => {
    const li = el("li", `${s.time}: ${s.pills.join(", ")} pills (slots 1-4)`);
    if (d.role === "doctor") li.append(button("Remove", async () => { await api("DELETE", `${base}/schedules/${s.id}`); await detail(); }));
    return li;
  }));
  $("doses").replaceChildren(...doses.map((x) => {
    const tr = el("tr");
    const cls = { dispensed: "ok", pending: "muted", dispensing: "muted" }[x.status] ?? "bad";
    tr.append(el("td", x.date), el("td", x.time), el("td", x.pills.join(", ")), el("td", x.status, cls));
    return tr;
  }));
}

$("auth-switch").onclick = () => {
  registering = !registering;
  $("auth-title").textContent = registering ? "Create an account" : "Sign in";
  $("auth-switch").textContent = registering ? "I have an account" : "Create an account";
  $("name-row").hidden = !registering;
};
onSubmit("auth-form", async (f) => { await api("POST", `/api/auth/${registering ? "register" : "login"}`, f); await refresh(); });
$("logout").onclick = () => run(async () => { await api("POST", "/api/auth/logout"); location.reload(); });
onSubmit("add-device", async (f, form) => {
  const { id, token } = await api("POST", "/api/devices", { name: f.name, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  $("token").replaceChildren("Device token, shown only once. Put it in firmware/include/config.h: ", el("code", token));
  $("token").hidden = false;
  open = id; form.reset(); await refresh();
});
onSubmit("add-schedule", async (f) => {
  await api("POST", `/api/devices/${open}/schedules`, { time: f.time, pills: [f.p0, f.p1, f.p2, f.p3].map(Number) });
  await detail();
});
onSubmit("add-member", async (f, form) => { await api("PUT", `/api/devices/${open}/members`, f); form.reset(); });

setInterval(() => { if (!$("home").hidden && !document.hidden) run(refresh); }, 15_000);
run(refresh);
