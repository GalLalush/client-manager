(() => {
"use strict";

const cfg = window.CRM_CONFIG;
const BUCKET = "client-files";
const MAX_FILE = 50 * 1024 * 1024;
const app = document.getElementById("app");

/* ---------- עזרים ---------- */

// בונה אלמנטים. טקסט תמיד נכנס כטקסט ולא כ-HTML.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "checked" || k === "disabled" || k === "hidden") el[k] = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(3).filter((x) => x != null && x !== false));
  return el;
}

let toastTimer;
function toast(text) {
  const t = document.getElementById("toast");
  // הודעה חייבת לשבת בתוך חלון פתוח, אחרת הוא מכסה אותה
  (([...document.querySelectorAll("dialog[open]")].pop()) || document.body).append(t);
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 3200);
}

const fmt = (d) => (d ? d.split("-").reverse().join(".") : "");
const today = () => {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

function cleanUrl(raw) {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[^/:]+:\d/.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { throw new Error("bad"); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) throw new Error("bad");
  return s;
}

const ERR = {
  already_exists: "המייל הזה כבר ברשימה.",
  bad_email: "כתובת המייל לא תקינה.",
  forbidden: "אין לך הרשאה לפעולה הזו.",
  no_access: "אין לך גישה לאתר. צריך לפנות למנהל.",
  not_signed_in: "ההתחברות פגה. צריך להיכנס מחדש.",
  invite_invalid: "הקישור פג או שכבר השתמשו בו. צריך לבקש מהמנהל קישור חדש.",
  weak_password: "הסיסמה צריכה להיות באורך 8 תווים לפחות. אם היא ארוכה מספיק, כדאי לבחור סיסמה פחות נפוצה.",
  transfer_failed: "אפשר להעביר בעלות רק למי שכבר נכנס לאתר.",
};
const say = (e) => ERR[e && e.code] || ERR[e && e.message] || "משהו השתבש. כדאי לבדוק את החיבור לאינטרנט ולנסות שוב.";

const STATUS = { pending: "ממתין", approved: "אושר", rejected: "לא אושר" };
const ROLES = { owner: "בעלים", admin: "מנהל", all: "כל הלקוחות", limited: "לקוחות נבחרים" };

/* ---------- חיבור ---------- */

// "להישאר מחובר": הכניסה נשמרת במכשיר. אחרת היא נמחקת כשסוגרים את הדפדפן.
const KEEP = "crm.keep";
const store = {
  getItem: (k) => sessionStorage.getItem(k) ?? localStorage.getItem(k),
  setItem: (k, v) => {
    const keep = localStorage.getItem(KEEP) === "1";
    (keep ? localStorage : sessionStorage).setItem(k, v);
    (keep ? sessionStorage : localStorage).removeItem(k);
  },
  removeItem: (k) => { sessionStorage.removeItem(k); localStorage.removeItem(k); },
};
const sb = supabase.createClient(cfg.url, cfg.key, {
  auth: { storage: store, storageKey: "crm.session", detectSessionInUrl: false },
});

const must = ({ data, error }) => { if (error) throw error; return data; };

async function api(action, body = {}) {
  const { data } = await sb.auth.getSession();
  const r = await fetch(cfg.url + "/functions/v1/api", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", apikey: cfg.key,
      ...(data.session ? { Authorization: "Bearer " + data.session.access_token } : {}),
    },
    body: JSON.stringify({ action, ...body }),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(out.error || "server_error"), { code: out.error });
  return out;
}

async function allRows(make) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = must(await make().range(from, from + 999));
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

/* ---------- מצב ---------- */

const S = { me: null, clients: [], members: [], access: [], keys: [], page: "clients", q: "", sort: "name" };
const isAdmin = () => S.me.role === "owner" || S.me.role === "admin";
const canEdit = () => isAdmin() || S.me.can_edit;
const canCreate = () => isAdmin() || (S.me.role === "all" && S.me.can_edit);

async function load() {
  const jobs = [allRows(() => sb.from("clients").select("*").order("id"))];
  if (isAdmin()) jobs.push(
    allRows(() => sb.from("members").select("*").order("created_at").order("id")),
    allRows(() => sb.from("client_access").select("*").order("client_id").order("member_id")),
    sb.from("bot_keys").select("id,name,key_hint,created_at,last_used_at").order("created_at").then(must));
  const [c, m = [], a = [], k = []] = await Promise.all(jobs);
  Object.assign(S, { clients: c, members: m, access: a, keys: k });
}

/* ---------- טפסים וחלונות ---------- */

// מריץ פעולה של טופס: נועל את הכפתור ומציג שגיאה במקום
function submit(fn) {
  return async (ev) => {
    ev.preventDefault();
    const f = ev.currentTarget;
    const b = f.querySelector("[type=submit]"), err = f.querySelector(".err");
    err.textContent = "";
    b.disabled = true;
    try { await fn(f); }
    catch (e) { console.error(e); err.textContent = e.show || say(e); }
    finally { b.disabled = false; }
  };
}
const show = (text) => Object.assign(new Error(text), { show: text });

const field = (label, input, cls) => h("label", { class: "field " + (cls || "") }, h("span", {}, label), input);

function dialog(cls, content) {
  const d = h("dialog", { class: cls }, content);
  d.addEventListener("close", () => {
    const t = document.getElementById("toast");
    if (d.contains(t)) document.body.append(t);
    d.remove();
  });
  document.body.append(d);
  d.showModal();
  return d;
}

function ask(title, text, action, danger) {
  return new Promise((done) => {
    let yes = false;
    const d = dialog("pop", h("form", { method: "dialog" },
      h("h2", {}, title), h("p", {}, text),
      h("div", { class: "row" },
        h("button", { class: "btn " + (danger ? "danger" : "main"), onclick: () => { yes = true; } }, action),
        h("button", { class: "btn" }, "ביטול"))));
    d.addEventListener("close", () => done(yes));
  });
}

function showSecret(title, text, value) {
  const inp = h("input", { type: "text", dir: "ltr", readonly: true, value, "aria-label": title, onfocus: () => inp.select() });
  const d = dialog("pop", h("form", { method: "dialog" },
    h("h2", {}, title), h("p", {}, text),
    h("div", { class: "copy" }, inp, h("button", { type: "button", class: "btn main", onclick: async () => {
      try { await navigator.clipboard.writeText(value); toast("הועתק"); } catch { inp.select(); toast("אפשר להעתיק את הטקסט המסומן"); }
    } }, "העתקה")),
    h("button", { class: "btn" }, "סגירה")));
  return d;
}
const inviteUrl = (t) => location.origin + location.pathname + "#invite=" + t;

/* ---------- כניסה ---------- */

function loginView(note) {
  app.replaceChildren(h("div", { class: "gate" }, h("form", { onsubmit: submit(async (f) => {
    localStorage.setItem(KEEP, f.keep.checked ? "1" : "0");
    const { error } = await sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
    if (error) throw error.code === "invalid_credentials" ? show("המייל או הסיסמה לא נכונים.") : error;
    await start();
  }) },
    h("h1", {}, "ניהול לקוחות"),
    note && h("p", {}, note),
    field("מייל", h("input", { type: "email", name: "email", dir: "ltr", autocomplete: "username", required: true })),
    field("סיסמה", h("input", { type: "password", name: "password", dir: "ltr", autocomplete: "current-password", required: true })),
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "keep", checked: localStorage.getItem(KEEP) !== "0" }), "להישאר מחובר במכשיר הזה"),
    h("p", { class: "err", role: "alert" }),
    h("button", { class: "btn main", type: "submit" }, "כניסה"),
    h("p", {}, "שכחת סיסמה? המנהל יכול לשלוח לך קישור חדש."))));
}

async function inviteView(token) {
  let info;
  try { info = await api("invite_info", { token }); }
  catch (e) {
    if (e.code === "invite_invalid") history.replaceState(null, "", location.pathname);
    return loginView(say(e));
  }
  app.replaceChildren(h("div", { class: "gate" }, h("form", { onsubmit: submit(async (f) => {
    if (f.p1.value !== f.p2.value) throw show("שתי הסיסמאות לא זהות.");
    await api("invite_accept", { token, password: f.p1.value });
    history.replaceState(null, "", location.pathname);
    localStorage.setItem(KEEP, f.keep.checked ? "1" : "0");
    must(await sb.auth.signInWithPassword({ email: info.email, password: f.p1.value }));
    await start();
  }) },
    h("h1", {}, info.existing ? "קביעת סיסמה חדשה" : (info.name ? `שלום ${info.name}` : "ברוכים הבאים")),
    h("p", {}, "הכניסה לאתר היא עם המייל והסיסמה שנקבעת כאן."),
    field("מייל", h("input", { type: "email", dir: "ltr", value: info.email, readonly: true, autocomplete: "username" })),
    field("סיסמה (8 תווים לפחות)", h("input", { type: "password", name: "p1", dir: "ltr", minlength: 8, maxlength: 72, autocomplete: "new-password", required: true })),
    field("אותה סיסמה שוב", h("input", { type: "password", name: "p2", dir: "ltr", autocomplete: "new-password", required: true })),
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "keep", checked: true }), "להישאר מחובר במכשיר הזה"),
    h("p", { class: "err", role: "alert" }),
    h("button", { class: "btn main", type: "submit" }, "כניסה לאתר"))));
}

async function signOut() {
  S.me = null;
  await sb.auth.signOut({ scope: "local" });
  loginView();
}

function accountDialog() {
  const d = dialog("pop", h("form", { onsubmit: submit(async (f) => {
    must(await sb.auth.updateUser({ password: f.pw.value }));
    d.close(); toast("הסיסמה הוחלפה");
  }) },
    h("h2", {}, S.me.name || S.me.email),
    h("p", { class: "sub" }, `${S.me.email} · ${ROLES[S.me.role]}`),
    field("סיסמה חדשה (8 תווים לפחות)", h("input", { type: "password", name: "pw", dir: "ltr", minlength: 8, maxlength: 72, autocomplete: "new-password", required: true })),
    h("p", { class: "err", role: "alert" }),
    h("div", { class: "row" },
      h("button", { class: "btn main", type: "submit" }, "החלפת סיסמה"),
      h("button", { class: "btn", type: "button", onclick: () => { d.close(); signOut(); } }, "יציאה מהאתר"),
      h("button", { class: "btn", type: "button", onclick: () => d.close() }, "סגירה"))));
}

/* ---------- מסגרת ---------- */

function render() {
  const tab = (id, label) => h("button", { "aria-current": S.page === id && "page", onclick: () => { S.page = id; render(); } }, label);
  const main = h("main");
  app.replaceChildren(
    h("div", { class: "top" }, h("div", { class: "in" },
      h("h1", {}, "ניהול לקוחות"),
      h("nav", {}, isAdmin() && [tab("clients", "לקוחות"), tab("people", "אנשים והרשאות"), tab("bot", "חיבור בוט")]),
      h("button", { class: "me", onclick: accountDialog }, S.me.name || S.me.email))),
    main);
  ({ clients: clientsPage, people: peoplePage, bot: botPage })[isAdmin() ? S.page : "clients"](main);
}

/* ---------- רשימת לקוחות ---------- */

function visible() {
  const words = S.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = S.clients.filter((c) => {
    const hay = (c.name + " " + c.occupation).toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const byName = (a, b) => a.name.localeCompare(b.name, "he");
  const byDate = (k, dir) => (a, b) => {
    if (a[k] === b[k]) return byName(a, b);
    if (!a[k]) return 1;
    if (!b[k]) return -1;
    return (a[k] < b[k] ? -1 : 1) * dir;
  };
  return list.sort({ name: byName, joined: byDate("joined_on", -1), shoot: byDate("shoot_on", 1), deadline: byDate("editing_deadline", 1) }[S.sort]);
}

let drawList = () => {};
function clientsPage(main) {
  const count = h("span", { class: "count", "aria-live": "polite" });
  const box = h("div");
  const search = h("input", {
    type: "search", class: "search", placeholder: "חיפוש לפי שם או עיסוק", "aria-label": "חיפוש לפי שם או עיסוק",
    value: S.q, oninput: () => { S.q = search.value; drawList(); },
  });
  const sort = h("select", { "aria-label": "סדר הרשימה", onchange: () => { S.sort = sort.value; drawList(); } },
    [["name", "לפי שם"], ["joined", "החדשים ראשונים"], ["shoot", "לפי יום צילום"], ["deadline", "לפי דדליין עריכה"]]
      .map(([v, t]) => h("option", { value: v }, t)));
  sort.value = S.sort;
  drawList = () => {
    const list = visible();
    count.textContent = S.q ? `${list.length} מתוך ${S.clients.length} לקוחות` : S.clients.length === 1 ? "לקוח אחד" : `${S.clients.length} לקוחות`;
    box.replaceChildren(list.length ? table(list) : h("div", { class: "sheet" }, h("div", { class: "empty" },
      S.clients.length ? h("p", {}, "לא נמצא לקוח עם השם או העיסוק הזה.")
        : canCreate() ? [h("p", {}, "עוד אין לקוחות ברשימה."), h("button", { class: "btn main", onclick: () => clientPanel(null) }, "הוספת הלקוח הראשון")]
        : h("p", {}, "עוד לא שויכו אליך לקוחות. המנהל יכול לשייך אותם."))));
  };
  main.append(h("div", { class: "tools" }, search, sort, count,
    canCreate() && h("button", { class: "btn main", onclick: () => clientPanel(null) }, "לקוח חדש")), box);
  drawList();
}

const none = () => h("span", { class: "none" }, "אין");
const link = (url, text) => h("a", { class: "open", href: url, target: "_blank", rel: "noopener noreferrer" }, text);
const material = (c, kind) => {
  const url = c[kind + "_url"], path = c[kind + "_file_path"];
  if (!url && !path) return none();
  return h("div", { class: "links" }, url && link(url, "קישור"),
    path && h("button", { type: "button", class: "open", title: c[kind + "_file_name"], onclick: () => openFile(path) }, "קובץ"));
};

async function openFile(path) {
  // החלון נפתח מיד בלחיצה, אחרת דפדפנים בטלפון חוסמים אותו
  const w = window.open("", "_blank");
  if (w) w.opener = null;
  try {
    const { signedUrl } = must(await sb.storage.from(BUCKET).createSignedUrl(path, 600));
    if (w) w.location.replace(signedUrl); else location.assign(signedUrl);
  } catch (e) { if (w) w.close(); console.error(e); toast("לא הצלחתי לפתוח את הקובץ."); }
}

function table(list) {
  const now = today();
  const date = (d) => (d ? h("span", { class: "date" }, fmt(d)) : none());
  const td = (label, cls, ...kids) => h("td", { "data-l": label, class: cls }, ...kids);
  return h("div", { class: "sheet" }, h("table", {},
    h("thead", {},
      h("tr", { class: "groups" }, h("th", { class: "who" }, ""),
        h("th", { class: "g", colspan: 2 }, "אסטרטגיה"), h("th", { class: "g", colspan: 3 }, "קריאייטיב"),
        h("th", { class: "g", colspan: 3 }, "צילום ועריכה"), h("th", { class: "g" }, "אתר")),
      h("tr", {}, h("th", { class: "who" }, "לקוח"), h("th", { class: "g" }, "פגישה"), h("th", {}, "אסטרטגיה מוכנה"),
        h("th", { class: "g" }, "פגישה"), h("th", {}, "חומר"), h("th", {}, "אישור"),
        h("th", { class: "g" }, "יום צילום"), h("th", {}, "דדליין עריכה"), h("th", {}, "סרטונים"),
        h("th", { class: "g" }, "דף נחיתה"))),
    h("tbody", {}, list.map((c) => {
      const late = c.editing_deadline && c.editing_deadline < now && !c.videos_url;
      return h("tr", {},
        h("td", { class: "who" }, h("button", { type: "button", onclick: () => clientPanel(c) }, h("b", {}, c.name), h("span", {}, c.occupation))),
        td("פגישת אסטרטגיה", "g", date(c.strategy_meeting_on)),
        td("אסטרטגיה מוכנה", "", material(c, "strategy")),
        td("פגישת קריאייטיב", "g", date(c.creative_meeting_on)),
        td("קריאייטיב", c.creative_status, material(c, "creative")),
        td("אישור קריאייטיב", c.creative_status,
          h("button", { type: "button", class: "st " + c.creative_status, disabled: !canEdit(), "aria-haspopup": canEdit() && "menu",
            onclick: (e) => statusMenu(e.currentTarget, c) }, STATUS[c.creative_status])),
        td("יום צילום", "g", date(c.shoot_on)),
        td("דדליין עריכה", "", c.editing_deadline
          ? h("span", { class: "date" + (late ? " late" : ""), title: late && "הדדליין עבר ועוד אין קישור לסרטונים" }, fmt(c.editing_deadline), late && " באיחור") : none()),
        td("סרטונים", "", c.videos_url ? link(c.videos_url, "צפייה") : none()),
        td("דף נחיתה או אתר", "g last", c.landing_url ? link(c.landing_url, "כניסה") : none()));
    }))));
}

function statusMenu(btn, c) {
  document.querySelector(".menu")?.remove();
  const close = () => {
    m.remove();
    document.removeEventListener("pointerdown", out, true);
    window.removeEventListener("scroll", close, true);
    window.removeEventListener("resize", close);
  };
  const out = (e) => { if (!m.contains(e.target)) close(); };
  const m = h("div", { class: "menu", role: "menu", onkeydown: (e) => { if (e.key === "Escape") { close(); btn.focus(); } } },
    Object.keys(STATUS).map((s) => h("button", { type: "button", role: "menuitem", class: "st " + s, onclick: async () => {
      close();
      if (s === c.creative_status) return;
      const before = c.creative_status;
      c.creative_status = s; drawList();
      try {
        const rows = must(await sb.from("clients").update({ creative_status: s }).eq("id", c.id).select("id"));
        if (!rows.length) throw new Error("forbidden");
        toast(`${c.name}: ${STATUS[s]}`);
      } catch (e) { c.creative_status = before; drawList(); toast("הסימון לא נשמר. " + say(e)); }
    } }, STATUS[s])));
  document.body.append(m);
  const r = btn.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.left + scrollX, scrollX + innerWidth - m.offsetWidth - 8)) + "px";
  const below = r.bottom + 6 + m.offsetHeight < innerHeight;
  m.style.top = (below ? r.bottom + 6 : r.top - 6 - m.offsetHeight) + scrollY + "px";
  m.querySelector("button").focus({ preventScroll: true });
  document.addEventListener("pointerdown", out, true);
  window.addEventListener("scroll", close, true);
  window.addEventListener("resize", close);
}

/* ---------- כרטיס לקוח ---------- */

function clientPanel(c) {
  const isNew = !c;
  const id = c ? c.id : crypto.randomUUID();
  c = c || { name: "", occupation: "", joined_on: today(), creative_status: "pending" };
  const edit = isNew || canEdit();
  let status = c.creative_status;
  const files = {
    strategy: { path: c.strategy_file_path || null, name: c.strategy_file_name || null, add: null },
    creative: { path: c.creative_file_path || null, name: c.creative_file_name || null, add: null },
  };
  let dirty = false;
  const touch = () => { dirty = true; };

  const date = (key, label) => field(label, h("input", { type: "date", name: key, value: c[key] || "", disabled: !edit }));
  const url = (key, label) => {
    const inp = h("input", { type: "text", inputmode: "url", name: key, dir: "ltr", value: c[key] || "", placeholder: edit ? "https://" : "", disabled: !edit });
    return h("div", { class: "field wide" }, h("label", { for: "f-" + key }, label),
      h("div", { class: "copy" }, (inp.id = "f-" + key, inp), c[key] && link(c[key], "פתיחה")));
  };
  const file = (kind, label) => {
    const box = h("div", { class: "filebox" });
    const inp = h("input", { type: "file", hidden: true, onchange: () => {
      const f = inp.files[0];
      inp.value = "";
      if (!f) return;
      if (f.size > MAX_FILE) return toast("הקובץ גדול מ-50 מ\"ב. אפשר להעלות אותו לדרייב ולשים כאן קישור.");
      files[kind] = { path: files[kind].path, name: f.name, add: f };
      touch(); draw();
    } });
    const draw = () => {
      const f = files[kind];
      box.replaceChildren(...[
        f.name && h("span", { class: "fname" }, f.name + (f.add ? " (יעלה בשמירה)" : "")),
        f.name && !f.add && h("button", { type: "button", class: "btn small", onclick: () => openFile(f.path) }, "פתיחה"),
        edit && h("button", { type: "button", class: "btn small", onclick: () => inp.click() }, f.name ? "החלפה" : "בחירת קובץ"),
        edit && f.name && h("button", { type: "button", class: "btn small danger", onclick: () => { files[kind] = { path: null, name: null, add: null }; touch(); draw(); } }, "הסרה"),
        !edit && !f.name && none(), inp].filter(Boolean));
    };
    draw();
    return h("div", { class: "field wide" }, h("span", {}, label), box);
  };
  const pick = h("div", { class: "pick" });
  const drawPick = () => pick.replaceChildren(...Object.keys(STATUS).map((s) =>
    h("button", { type: "button", class: "st " + s, "aria-pressed": String(s === status), disabled: !edit,
      onclick: () => { status = s; touch(); drawPick(); } }, STATUS[s])));
  drawPick();

  const limited = isAdmin() ? S.members.filter((m) => m.role === "limited") : [];
  const had = new Set(S.access.filter((a) => a.client_id === id).map((a) => a.member_id));

  const save = submit(async (f) => {
    const row = {
      name: f.name.value.trim(), occupation: f.occupation.value.trim(), creative_status: status,
    };
    if (!row.name) throw show("חסר שם הלקוח.");
    for (const k of ["joined_on", "strategy_meeting_on", "creative_meeting_on", "shoot_on", "editing_deadline"]) row[k] = f[k].value || null;
    for (const k of ["strategy_url", "creative_url", "videos_url", "landing_url"]) {
      try { row[k] = cleanUrl(f[k].value); }
      catch { f[k].focus(); throw show("אחד הקישורים לא תקין. הסמן נמצא עליו."); }
    }
    const uploaded = [];
    try {
      for (const kind of ["strategy", "creative"]) {
        const x = files[kind];
        let path = x.path;
        if (x.add) {
          const ext = (x.add.name.match(/\.([a-z0-9]{1,8})$/i) || [, "bin"])[1].toLowerCase();
          path = `${id}/${crypto.randomUUID()}.${ext}`;
          must(await sb.storage.from(BUCKET).upload(path, x.add, { contentType: x.add.type || "application/octet-stream" }));
          uploaded.push(path);
        }
        row[kind + "_file_path"] = path;
        row[kind + "_file_name"] = path ? x.name : null;
      }
      // שומרים רק מה שהשתנה, כדי לא לדרוס עדכון של מישהו אחר
      if (!isNew) for (const k of Object.keys(row)) if ((row[k] ?? null) === (c[k] ?? null)) delete row[k];
      if (isNew) must(await sb.from("clients").insert({ id, ...row }));
      else if (Object.keys(row).length) {
        const done = must(await sb.from("clients").update(row).eq("id", id).select("id"));
        if (!done.length) throw new Error("forbidden");
      }
    } catch (e) {
      if (uploaded.length) await sb.storage.from(BUCKET).remove(uploaded);
      throw e;
    }
    const old = ["strategy", "creative"].map((k) => c[k + "_file_path"]).filter((p, i) => p && (["strategy", "creative"][i] + "_file_path") in row);
    if (old.length) await sb.storage.from(BUCKET).remove(old);

    let accessError = null;
    if (limited.length) {
      const want = new Set([...f.querySelectorAll("[data-member]:checked")].map((x) => x.dataset.member));
      const add = [...want].filter((m) => !had.has(m)).map((member_id) => ({ client_id: id, member_id }));
      const del = [...had].filter((m) => !want.has(m) && limited.some((x) => x.id === m));
      if (add.length) accessError = (await sb.from("client_access").insert(add)).error;
      if (del.length) accessError = (await sb.from("client_access").delete().eq("client_id", id).in("member_id", del)).error || accessError;
    }
    dirty = false;
    await load();
    d.close(); render();
    toast(accessError ? "הלקוח נשמר, אבל השיוך לאנשים לא. כדאי לנסות שוב." : "נשמר");
  });

  const tryClose = async () => {
    if (!dirty || await ask("לסגור בלי לשמור?", "השינויים בלקוח הזה יימחקו.", "סגירה בלי שמירה", true)) d.close();
  };
  const form = h("form", { onsubmit: save, oninput: touch, novalidate: true },
    h("header", {}, h("h2", {}, isNew ? "לקוח חדש" : c.name), h("button", { type: "button", class: "x", "aria-label": "סגירה", onclick: tryClose }, "×")),
    h("div", { class: "scroll" },
      h("section", { class: "sec" }, h("h3", {}, "פרטי הלקוח"),
        field("שם הלקוח", h("input", { type: "text", name: "name", value: c.name, maxlength: 200, disabled: !edit })),
        field("עיסוק", h("input", { type: "text", name: "occupation", value: c.occupation, maxlength: 200, disabled: !edit })),
        date("joined_on", "תאריך כניסה כלקוח")),
      h("section", { class: "sec" }, h("h3", {}, "אסטרטגיה"),
        date("strategy_meeting_on", "תאריך פגישת אסטרטגיה"), url("strategy_url", "קישור לאסטרטגיה מוכנה"), file("strategy", "קובץ אסטרטגיה")),
      h("section", { class: "sec" }, h("h3", {}, "קריאייטיב"),
        date("creative_meeting_on", "תאריך פגישת קריאייטיב"), url("creative_url", "קישור לקריאייטיב"), file("creative", "קובץ קריאייטיב"),
        h("div", { class: "field wide" }, h("span", {}, "האם הקריאייטיב אושר?"), pick)),
      h("section", { class: "sec" }, h("h3", {}, "צילום ועריכה"),
        date("shoot_on", "תאריך יום צילום"), date("editing_deadline", "דדליין לעריכת סרטונים"), url("videos_url", "קישור לסרטונים")),
      h("section", { class: "sec" }, h("h3", {}, "דף נחיתה או אתר"), url("landing_url", "קישור")),
      isAdmin() && h("section", { class: "sec" }, h("h3", {}, "מי רואה את הלקוח"),
        limited.length ? h("div", { class: "wide" }, limited.map((m) => h("label", { class: "check" },
          h("input", { type: "checkbox", "data-member": m.id, checked: had.has(m.id) }), m.name || m.email)))
          : h("p", { class: "wide sub" }, "כרגע רק מי שרואה את כל הלקוחות. אפשר להוסיף אנשים עם גישה ללקוחות נבחרים במסך ״אנשים והרשאות״."))),
    edit && h("footer", {}, h("p", { class: "err", role: "alert" }),
      h("button", { type: "submit", class: "btn main" }, isNew ? "הוספת לקוח" : "שמירה"),
      h("button", { type: "button", class: "btn", onclick: tryClose }, "ביטול"), h("span", { class: "sp" }),
      !isNew && isAdmin() && h("button", { type: "button", class: "btn danger", onclick: async () => {
        if (!await ask(`למחוק את ${c.name}?`, "כל הפרטים והקבצים של הלקוח יימחקו, ואי אפשר לשחזר אותם.", "מחיקת הלקוח", true)) return;
        try {
          const paths = [c.strategy_file_path, c.creative_file_path].filter(Boolean);
          must(await sb.from("clients").delete().eq("id", id));
          if (paths.length) await sb.storage.from(BUCKET).remove(paths);
          await load(); d.close(); render(); toast("הלקוח נמחק");
        } catch (e) { console.error(e); toast(say(e)); }
      } }, "מחיקה")));
  const d = dialog("panel", form);
  d.addEventListener("cancel", (e) => { e.preventDefault(); tryClose(); });
}

/* ---------- אנשים ---------- */

const manages = (m) => m.role !== "owner" && (m.role !== "admin" || S.me.role === "owner");

function peoplePage(main) {
  const names = (m) => {
    const n = S.access.filter((a) => a.member_id === m.id).length;
    return n === 0 ? "עוד לא שויכו לקוחות" : n === 1 ? "לקוח אחד" : `${n} לקוחות`;
  };
  main.append(h("div", { class: "narrow" },
    h("div", { class: "headrow" }, h("div", {}, h("h2", {}, "אנשים והרשאות"),
      h("p", { class: "sub" }, "מוסיפים מייל, בוחרים מה האדם רואה, ושולחים לו קישור כניסה בוואטסאפ או במייל.")),
      h("button", { class: "btn main", onclick: () => personDialog(null) }, "הוספת אדם")),
    h("div", { class: "list" }, S.members.map((m) => h("div", { class: "item" },
      h("div", { class: "id" }, h("b", {}, m.name || m.email), h("span", {}, m.name && m.email, !m.user_id && (m.name ? " · " : "") + "עוד לא נכנס לאתר")),
      h("div", { class: "r" }, ROLES[m.role], h("small", {}, m.role === "owner" ? "שליטה מלאה" : m.role === "admin" ? "מנהל לקוחות ואנשים"
        : (m.can_edit ? "צפייה ועריכה" : "צפייה בלבד") + (m.role === "limited" ? " · " + names(m) : ""))),
      h("div", { class: "row" },
        manages(m) && h("button", { class: "btn small", onclick: () => newLink(m) }, m.user_id ? "קישור לסיסמה חדשה" : "קישור כניסה"),
        manages(m) && h("button", { class: "btn small", onclick: () => personDialog(m) }, "עריכה")))))));
}

async function newLink(m) {
  try {
    const { token } = await api("member_link", { id: m.id });
    linkDialog(m.email, token);
  } catch (e) { toast(say(e)); }
}
const linkDialog = (email, token) => showSecret("קישור כניסה", `לשלוח רק אל ${email}. הקישור עובד פעם אחת, במשך 7 ימים, ומחליף קישור קודם.`, inviteUrl(token));

function personDialog(m) {
  const isNew = !m;
  m = m || { name: "", email: "", role: "limited", can_edit: true };
  const had = new Set(S.access.filter((a) => a.member_id === m.id).map((a) => a.client_id));
  const role = h("select", { name: "role", onchange: () => sync() },
    S.me.role === "owner" && h("option", { value: "admin" }, "מנהל: כל הלקוחות, אנשים וחיבור בוט"),
    h("option", { value: "all" }, "כל הלקוחות"), h("option", { value: "limited" }, "רק לקוחות נבחרים"));
  role.value = m.role;
  const canEditBox = h("label", { class: "check" }, h("input", { type: "checkbox", name: "can_edit", checked: m.can_edit }), "יכול למלא ולערוך פרטים, לא רק לצפות");
  const clients = [...S.clients].sort((a, b) => a.name.localeCompare(b.name, "he"));
  const pickBox = h("div", { class: "field" }, h("span", {}, "אילו לקוחות"),
    clients.length > 8 && h("input", { type: "search", placeholder: "חיפוש", "aria-label": "חיפוש לקוח", oninput: (e) => {
      const q = e.target.value.trim().toLowerCase();
      pickBox.querySelectorAll("[data-t]").forEach((l) => { l.hidden = !l.dataset.t.includes(q); });
    } }),
    clients.length ? h("div", { class: "pickclients" }, clients.map((c) => h("label", { class: "check", "data-t": (c.name + " " + c.occupation).toLowerCase() },
      h("input", { type: "checkbox", "data-client": c.id, checked: had.has(c.id) }), h("span", {}, c.name, " ", h("small", {}, c.occupation)))))
      : h("p", { class: "sub" }, "עוד אין לקוחות. אפשר לשייך אחר כך."));
  const sync = () => { canEditBox.hidden = role.value === "admin"; pickBox.hidden = role.value !== "limited"; };
  sync();

  const d = dialog("pop", h("form", { onsubmit: submit(async (f) => {
    const body = { name: f.name.value, role: role.value, can_edit: f.can_edit.checked };
    let id = m.id, token = null;
    if (isNew) ({ id, token } = await api("member_add", { ...body, email: f.email.value }));
    else await api("member_update", { ...body, id });
    let failed = null;
    const want = new Set(role.value === "limited" ? [...f.querySelectorAll("[data-client]:checked")].map((x) => x.dataset.client) : []);
    const add = [...want].filter((c) => !had.has(c)).map((client_id) => ({ client_id, member_id: id }));
    const del = [...had].filter((c) => !want.has(c));
    if (add.length) failed = (await sb.from("client_access").insert(add)).error;
    for (let i = 0; i < del.length; i += 100)
      failed = (await sb.from("client_access").delete().eq("member_id", id).in("client_id", del.slice(i, i + 100))).error || failed;
    await load(); d.close(); render();
    if (token) linkDialog(f.email.value.trim(), token);
    toast(failed ? "האדם נשמר, אבל שיוך הלקוחות לא. כדאי לנסות שוב." : "נשמר");
  }) },
    h("h2", {}, isNew ? "הוספת אדם" : m.name || m.email),
    field("מייל", h("input", { type: "email", name: "email", dir: "ltr", value: m.email, required: true, disabled: !isNew, autocomplete: "off" })),
    field("שם", h("input", { type: "text", name: "name", value: m.name, maxlength: 120, autocomplete: "off" })),
    field("מה האדם רואה", role), canEditBox, pickBox,
    h("p", { class: "err", role: "alert" }),
    h("div", { class: "row" }, h("button", { type: "submit", class: "btn main" }, isNew ? "הוספה ויצירת קישור" : "שמירה"),
      h("button", { type: "button", class: "btn", onclick: () => d.close() }, "ביטול")),
    !isNew && h("div", { class: "row" },
      S.me.role === "owner" && m.user_id && h("button", { type: "button", class: "btn", onclick: async () => {
        if (!await ask("להעביר את הבעלות?", `${m.name || m.email} יקבל שליטה מלאה באתר, כולל על המנהלים. החשבון שלך יהפוך למנהל, ורק הבעלים החדש יוכל להחזיר את הבעלות.`, "העברת הבעלות", true)) return;
        try { await api("transfer", { id: m.id }); d.close(); await start(); toast("הבעלות הועברה"); } catch (e) { toast(say(e)); }
      } }, "העברת הבעלות על האתר"),
      h("button", { type: "button", class: "btn danger", onclick: async () => {
        if (!await ask(`להסיר את ${m.name || m.email}?`, "הגישה לאתר תיחסם מיד. הלקוחות עצמם לא יימחקו.", "הסרה", true)) return;
        try { await api("member_remove", { id: m.id }); await load(); d.close(); render(); toast("הוסר"); } catch (e) { toast(say(e)); }
      } }, "הסרה מהאתר"))));
}

/* ---------- בוט ---------- */

function botPage(main) {
  const endpoint = cfg.url + "/functions/v1/api/clients";
  const when = (t) => new Date(t).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" });
  main.append(h("div", { class: "narrow" },
    h("div", { class: "headrow" }, h("div", {}, h("h2", {}, "חיבור בוט"),
      h("p", { class: "sub" }, "הבוט פונה לכתובת עם מפתח ומקבל את המידע המעודכן באותו רגע. הוא רואה את כל הלקוחות ולא יכול לשנות כלום.")),
      h("button", { class: "btn main", onclick: keyDialog }, "מפתח חדש")),
    h("div", { class: "list" }, S.keys.length ? S.keys.map((k) => h("div", { class: "item" },
      h("div", { class: "id" }, h("b", {}, k.name), h("span", {}, `מסתיים ב-${k.key_hint} · `, k.last_used_at ? "שימוש אחרון " + when(k.last_used_at) : "עוד לא היה בשימוש")),
      h("button", { class: "btn small danger", onclick: async () => {
        if (!await ask(`לבטל את המפתח ${k.name}?`, "הבוט שמשתמש בו יפסיק לקבל מידע מיד.", "ביטול המפתח", true)) return;
        try { await api("bot_key_remove", { id: k.id }); await load(); render(); toast("המפתח בוטל"); } catch (e) { toast(say(e)); }
      } }, "ביטול המפתח")))
      : h("div", { class: "empty" }, h("p", {}, "עוד אין מפתחות. יוצרים אחד ומעבירים אותו למי שמנהל את הבוט."))),
    h("div", {}, h("h3", {}, "הוראות למי שמחבר את הבוט"), h("p", { class: "sub" }, "מתאים לכל מערכת ששולחת בקשות HTTP. החיפוש הוא לפי שם או עיסוק. הקישורים לקבצים תקפים ל-24 שעות.")),
    h("pre", { tabindex: 0 }, `GET ${endpoint}\nGET ${endpoint}?search=TEXT\nGET ${endpoint}?id=CLIENT_ID\n\nHeader:  x-api-key: YOUR_KEY`)));
}

function keyDialog() {
  const d = dialog("pop", h("form", { onsubmit: submit(async (f) => {
    const { key } = await api("bot_key_add", { name: f.name.value });
    d.close(); await load(); render();
    showSecret("המפתח מוכן", "זו הפעם היחידה שהמפתח מוצג. מי שמחזיק בו יכול לקרוא את כל הלקוחות.", key);
  }) },
    h("h2", {}, "מפתח חדש לבוט"),
    field("שם, כדי לזהות אותו אחר כך", h("input", { type: "text", name: "name", maxlength: 80, required: true })),
    h("p", { class: "err", role: "alert" }),
    h("div", { class: "row" }, h("button", { type: "submit", class: "btn main" }, "יצירת מפתח"),
      h("button", { type: "button", class: "btn", onclick: () => d.close() }, "ביטול"))));
}

/* ---------- התחלה ---------- */

async function start() {
  const { data } = await sb.auth.getSession();
  if (!data.session) return loginView();
  try {
    S.me = must(await sb.from("members").select("*").eq("user_id", data.session.user.id).maybeSingle());
    if (!S.me) { await sb.auth.signOut({ scope: "local" }); return loginView(ERR.no_access); }
    await load();
    render();
  } catch (e) {
    console.error(e);
    app.replaceChildren(h("div", { class: "gate" }, h("div", { class: "box" }, h("h1", {}, "לא הצלחתי לטעון את הלקוחות"),
      h("p", {}, "כדאי לבדוק את החיבור לאינטרנט ולנסות שוב."), h("button", { class: "btn main", onclick: start }, "לנסות שוב"))));
  }
}

// חוזרים ללשונית: מרעננים, אם לא באמצע עריכה
let last = Date.now();
document.addEventListener("visibilitychange", async () => {
  const busy = () => document.querySelector("dialog[open], .menu") || document.activeElement?.matches("input");
  if (document.hidden || !S.me || busy() || Date.now() - last < 15000) return;
  last = Date.now();
  try { await load(); if (S.me && !busy()) render(); } catch (e) { console.error(e); }
});
sb.auth.onAuthStateChange((ev) => { if (ev === "SIGNED_OUT" && S.me) { S.me = null; loginView(); } });

const boot = () => {
  const inv = location.hash.match(/^#invite=([0-9a-f]{64})$/);
  return inv ? inviteView(inv[1]) : start();
};
window.addEventListener("hashchange", boot);
boot();
})();
