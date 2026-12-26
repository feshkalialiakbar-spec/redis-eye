import { inferPatterns, describeValue } from "./insights.mjs";
import { suggestCommands, planCommand } from "./commands.mjs";
import { labels, errors } from "./i18n.mjs";
import type {
  RedisEyeProfile,
  AuditEvent,
  Search,
  SearchResult,
  Inspection,
  Overview,
  KeySummary,
  RedisEyeRequest,
  Mutation,
  Cell,
} from "./contracts.mjs";

type Language = "fa" | "en" | "ar";
type Profile = Pick<
  RedisEyeProfile,
  "id" | "label" | "shortcuts" | "prefix" | "writePrefixes"
> & { writeOperations: Mutation["op"][] };
type Config = { profiles: Profile[]; backPath?: string; readable: boolean };
type Tab = "explorer" | "console" | "overview" | "history";
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);
const doc = document.documentElement;
const saved = localStorage.getItem("redis-eye.lang") || doc.lang;
const lang: Language = saved === "fa" || saved === "ar" ? saved : "en";
doc.lang = lang;
doc.dir = lang === "en" ? "ltr" : "rtl";
const t = (id: keyof typeof labels) => labels[id][lang];
const local = (s: Profile["label"]) =>
  typeof s === "string" ? s : s?.[lang] || s?.en || "";
const esc = (s: unknown) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const icons = {
  explorer: "M9 16a7 7 0 1 0-1-5l-6 6v5h5v-3h3v-3M16 7h.1",
  overview: "M2 12h5l3-9 4 18 3-9h5",
  console: "M4 5l7 7-7 7m9-1h7",
  history: "M3 4v6h6M3 10a9 9 0 1 1 1 7M12 7v5l3 2",
  db: "M3 6c0-5 18-5 18 0S3 11 3 6v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0",
  memory:
    "M5 5h14v14H5ZM9 9h6v6H9ZM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  hits: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
  latency: "M13 2 4 14h7l-1 8 10-12h-8Z",
  refresh:
    "M20 4v6h-6M4 20v-6h6M20 10a8.3 8.3 0 0 0-15-3M4 14a8.3 8.3 0 0 0 15 3",
  moon: "M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  search: "M17 10A7 7 0 1 1 3 10a7 7 0 0 1 14 0m-2 5 6 6",
  copy: "M8 8h12v13H8ZM4 16V3h12",
};
const svg = (id: keyof typeof icons) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[id]}"/></svg>`;
const eye = '<div class="eye" aria-hidden="true"><i></i><b></b></div>';
const tabs: Tab[] = ["explorer", "overview", "console", "history"];
let tab: Tab = "explorer",
  config: Config,
  profile: Profile,
  epoch = 0,
  searchSeq = 0,
  inspectSeq = 0,
  healthSeq = 0,
  detail: Inspection | undefined;
let query: Search = { action: "scan" },
  cursor = "0",
  partial = 0,
  busy = false,
  toastTimer: number;
const rows = new Map<string, KeySummary>();
const dialog = document.querySelector("dialog")!;
const label = (id: string, text: string) => {
  $(id).title = text;
  $(id).setAttribute("aria-label", text);
};
function message(e: unknown) {
  const code = e instanceof Error ? e.message : "offline";
  return Object.hasOwn(errors, code)
    ? errors[code as keyof typeof errors][lang]
    : code === "unknownOutcome"
      ? t("unknownOutcome")
      : errors.offline[lang];
}
function alertError(error?: unknown) {
  $("banner").hidden = !error;
  $("banner").textContent = error ? message(error) : "";
}
function toast(value: string) {
  $("toast").hidden = false;
  $("toast").textContent = value;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => ($("toast").hidden = true), 3000);
}
async function rpc<T>(body: RedisEyeRequest): Promise<T & { elapsed: number }> {
  let response: Response;
  try {
    response = await fetch(doc.dataset.root + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-redis-eye": "1" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error(body.action === "write" ? "unknownOutcome" : "offline");
  }
  if (
    response.status === 401 ||
    (response.status === 403 &&
      !response.headers.get("content-type")?.includes("application/json"))
  )
    throw new Error("unauthorized");
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw new Error(
      body.action === "write" && (!data || response.status >= 500)
        ? "unknownOutcome"
        : data?.error || "offline",
    );
  return data;
}
function bytes(n: unknown) {
  if (n == null) return "—";
  const value = Number(n),
    index = Math.min(
      4,
      Math.max(0, Math.floor(Math.log(value || 1) / Math.log(1024))),
    );
  return (
    Number((value / 1024 ** index).toFixed(1)) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][index]
  );
}
function duration(ms: number) {
  if (ms === -1) return t("persistent");
  if (ms < 1000) return ms + " ms";
  const units: [number, string][] = [
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
    [1, "s"],
  ];
  const [div, suffix] = units.find(([scale]) => ms >= scale * 1000)!;
  return Number((ms / 1000 / div).toFixed(1)) + " " + suffix;
}
function theme(light: boolean) {
  doc.classList.toggle("light", light);
  $("theme").innerHTML = svg(light ? "moon" : "sun");
  localStorage.setItem("redis-eye.theme", light ? "light" : "dark");
}
function options(id: string, names: string[], first?: string) {
  $(id).innerHTML = names
    .map(
      (n) =>
        `<option value="${n}">${n ? (Object.hasOwn(labels, n) ? t(n as keyof typeof labels) : n) : first}</option>`,
    )
    .join("");
}
function setup() {
  document
    .querySelectorAll<HTMLElement>("[data-label]")
    .forEach(
      (node) =>
        (node.textContent = t(node.dataset.label as keyof typeof labels)),
    );
  for (const id of [
    "back",
    "theme",
    "refresh",
    "mode",
    "term",
    "type",
    "ttl",
    "sort",
    "clear",
    "profile",
    "lang",
    "cmd",
  ]) {
    label(
      id,
      t(
        (
          {
            lang: "language",
            term: "search",
            mode: "search",
            cmd: "console",
          } as Record<string, keyof typeof labels>
        )[id] ?? (id as keyof typeof labels),
      ),
    );
  }
  theme(localStorage.getItem("redis-eye.theme") === "light");
  $("theme").onclick = () => theme(!doc.classList.contains("light"));
  select("lang").value = lang;
  $("lang").onchange = () => {
    localStorage.setItem("redis-eye.lang", select("lang").value);
    location.reload();
  };
  const nav = document.querySelector("nav")!;
  nav.innerHTML = tabs
    .map((name) => `<button id="tab-${name}">${svg(name)} ${t(name)}</button>`)
    .join("");
  tabs.forEach((name) => ($("tab-" + name).onclick = () => show(name)));
  $("refresh").innerHTML = svg("refresh");
  $("refresh").onclick = () => {
    if (!profile) {
      location.reload();
      return;
    }
    alertError();
    void health();
    if (tab === "explorer") void scan();
    if (tab === "history") void historyLog();
  };
  $("search").innerHTML = svg("search") + t("search");
  $("keys").textContent = t("keys");
  $("more").textContent = t("more");
  $("more").onclick = () => void scan(true);
  $("create").textContent = "+ " + t("create");
  $("create").onclick = () => edit("create");
  options("mode", ["name", "exact", "glob", "value"]);
  options(
    "type",
    ["", "string", "hash", "list", "set", "zset", "stream"],
    t("type") + " · " + t("all"),
  );
  options(
    "ttl",
    ["", "expiring", "persistent", "soon"],
    t("ttl") + " · " + t("all"),
  );
  options("sort", ["defaultSort", "largest", "earliest"]);
  $("sort").onchange = display;
  $("mode").onchange = help;
  $("find").onsubmit = (e) => {
    e.preventDefault();
    void scan();
  };
  $("clear").onclick = () => filter("");
  $("profile").onchange = connect;
  $("cmd").oninput = suggest;
  $("cmd").onkeydown = (e) => {
    if (e.key === "Tab" && !e.shiftKey) {
      const match = suggestCommands(input("cmd").value)[0];
      if (match) {
        e.preventDefault();
        complete(match.example);
      }
    }
  };
  $("run").onsubmit = (e) => {
    e.preventDefault();
    void command();
  };
  window.setInterval(() => {
    if (
      profile &&
      tab === "overview" &&
      input("auto").checked &&
      !document.hidden
    )
      void health();
  }, 10000);
}
function show(name: Tab) {
  if (!config.readable && name !== "explorer") return;
  tab = name;
  tabs.forEach((item) => {
    $(item).hidden = item !== tab;
    $("tab-" + item).setAttribute("aria-current", String(item === tab));
  });
  if (name === "console") {
    suggest();
    input("cmd").focus();
  }
  if (name === "history") void historyLog();
}
function connect() {
  epoch++;
  profile = config.profiles.find((p) => p.id === select("profile").value)!;
  alertError();
  $("scope").textContent = profile.prefix || "";
  const canCreate = profile.writeOperations.includes("create");
  const accessLabel = profile.writeOperations.length ? "writeEnabled" : "readOnly";
  $("access").textContent = t(config.readable ? accessLabel : "readDenied");
  $("create").hidden = !canCreate;
  $("cmd").textContent = input("cmd").value = "";
  $("output").textContent =
    $("events").textContent =
    $("stats").textContent =
    $("metrics").textContent =
      "";
  $("status").className = "";
  $("status").textContent = t("loading");
  $("access").title = (profile.writePrefixes ?? []).join(" · ");
  if (!config.readable) {
    show("explorer");
    $("status").textContent = "";
    $("hint").textContent = canCreate ? t("createOnly") : "";
    return;
  }
  const chips = profile.shortcuts ?? [];
  $("chips").innerHTML = chips.length
    ? `<small>${t("shortcuts")}</small>` +
      chips
        .map(
          (s) =>
            `<button dir="auto" title="${esc(s.pattern)}">${esc(local(s.label))}</button>`,
        )
        .join("")
    : "";
  $("chips")
    .querySelectorAll("button")
    .forEach((b, i) => (b.onclick = () => filter(chips[i].pattern)));
  show(tab);
  void health();
  filter("");
}
async function health() {
  const id = ++healthSeq;
  try {
    const m = await rpc<Overview>({ action: "overview", profile: profile.id });
    if (id !== healthSeq) return;
    $("status").textContent = t("connected");
    $("status").className = "online";
    $("scope").textContent =
      "DB " + m.database + "  /  " + (profile.prefix || "*");
    const total = Number(m.keyspace_hits) + Number(m.keyspace_misses);
    const stat = (
      icon: keyof typeof icons,
      name: keyof typeof labels,
      value: unknown,
    ) =>
      `<div class="stat">${svg(icon)}<div><small>${t(name)}</small><b dir="ltr">${esc(value ?? "—")}</b></div></div>`;
    $("stats").innerHTML =
      stat("db", "dbKeys", m.count) +
      stat("memory", "memory", bytes(m.used_memory)) +
      stat(
        "hits",
        "hits",
        total
          ? ((Number(m.keyspace_hits) * 100) / total).toFixed(1) + "%"
          : "—",
      ) +
      stat("overview", "ops", m.instantaneous_ops_per_sec) +
      stat("latency", "latency", m.latency + " ms");
    $("metrics").innerHTML = Object.entries(m)
      .map(
        ([k, v]) =>
          `<div dir="ltr"><code>${esc(k)}</code><b>${esc(v ?? "—")}</b></div>`,
      )
      .join("");
  } catch (e) {
    if (id === healthSeq) {
      $("status").textContent = t("unavailable");
      $("status").className = "";
      $("stats").textContent = $("metrics").textContent = "";
      alertError(e);
    }
  }
}
function help() {
  const value = select("mode").value === "value";
  if (value) select("type").value = "";
  select("type").disabled = value;
  $("hint").textContent = value ? t("valueHint") : t("protectedKeys");
  input("term").placeholder =
    select("mode").value === "glob" ? "catalog:*" : t("search") + " …";
}
function filter(pattern: string) {
  select("mode").value = pattern ? "glob" : "name";
  input("term").value = pattern;
  select("type").value = select("ttl").value = "";
  help();
  void scan();
}
function empty(text: string) {
  return `<div class="empty">${esc(text)}</div>`;
}
async function scan(more = false) {
  if (!profile || (more && busy)) return;
  if (
    more &&
    (input("term").value !== query.text ||
      select("mode").value !== query.mode ||
      select("type").value !== query.type ||
      select("ttl").value !== query.ttl)
  )
    more = false;
  const seq = ++searchSeq;
  busy = true;
  if (!more) {
    query = {
      action: "scan",
      mode: select("mode").value as Search["mode"],
      text: input("term").value,
      type: select("type").value as Search["type"],
      ttl: select("ttl").value as Search["ttl"],
    };
    cursor = "0";
    partial = 0;
    rows.clear();
    detail = undefined;
    inspectSeq++;
    display();
    $("results").innerHTML = empty(t("loading"));
    $("detail").innerHTML = "";
    alertError();
  }
  $("more").hidden = true;
  let elapsed = 0;
  const previous = rows.size;
  try {
    for (let i = 0; i < 5; i++) {
      const page = await rpc<SearchResult>({
        ...query,
        profile: profile.id,
        cursor,
      });
      if (seq !== searchSeq) return;
      elapsed += page.elapsed;
      cursor = page.cursor;
      partial += page.partial;
      page.rows.forEach((r) => rows.set(r.key, r));
      if (cursor === "0" || rows.size > previous) break;
    }
    $("summary").textContent =
      elapsed + " ms" + (partial ? " · " + t("partial") + " " + partial : "");
  } catch (e) {
    if (seq === searchSeq) alertError(e);
  } finally {
    if (seq === searchSeq) {
      busy = false;
      display();
    }
  }
}
function badge(type: string) {
  return `<span dir="ltr" class="badge ${esc(type)}">${esc(type)}</span>`;
}
function display() {
  const data = [...rows.values()];
  const sort = select("sort").value;
  if (sort === "largest")
    data.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  if (sort === "earliest")
    data.sort(
      (a, b) => (a.ttl < 0 ? Infinity : a.ttl) - (b.ttl < 0 ? Infinity : b.ttl),
    );
  $("count").textContent = String(rows.size) + (cursor !== "0" ? "+" : "");
  $("results").innerHTML =
    data
      .map(
        (r) =>
          `<button aria-pressed="${detail?.key === r.key}" title="${esc(r.key)} · ${bytes(r.bytes)}">${badge(r.type)}<code dir="ltr">${esc(r.key)}</code><small dir="auto" class="${r.ttl >= 0 && r.ttl < 3600000 ? "warning" : ""}">${sort === "largest" ? bytes(r.bytes) : duration(r.ttl)}</small></button>`,
      )
      .join("") || empty(t("empty"));
  $("results")
    .querySelectorAll("button")
    .forEach((b, i) => (b.onclick = () => void inspect(data[i].key)));
  $("more").hidden = busy || cursor === "0";
  if (!detail && !busy) {
    const groups = inferPatterns([...rows.keys()]).slice(0, 12);
    $("detail").innerHTML =
      `<div class="title row"><h2>${t("inspect")}</h2></div><div class="empty">${eye}${t("selectKey")}</div>` +
      (groups.length
        ? `<div class="patterns"><h3>${t("patterns")} · ${t("sample")} ${rows.size}</h3>${groups.map((g) => `<button><code dir="ltr">${esc(g.pattern)}</code><small>${g.count}</small></button>`).join("")}</div>`
        : "");
    $("detail")
      .querySelectorAll("button")
      .forEach((b, i) => (b.onclick = () => filter(groups[i].pattern)));
  }
}

function format(value: unknown): string {
  return typeof value === "string"
    ? value
    : (JSON.stringify(value, null, 2) ?? "");
}
function highlight(raw: string) {
  if (raw.length > 65536) return esc(raw);
  const tokens = raw.split(
    /("(?:[^"\\]|\\.)*"\s*:?|\b(?:true|false|null|-?\d+(?:\.\d+)?)\b)/g,
  );
  return tokens
    .map((token, i) =>
      i % 2
        ? `<span class="${token.endsWith(":") ? "prop" : token.startsWith('"') ? "str" : "lit"}">${esc(token)}</span>`
        : esc(token),
    )
    .join("");
}
async function inspect(key: string, position = "0") {
  const seq = ++inspectSeq;
  alertError();
  $("detail").innerHTML = empty(t("loading"));
  try {
    const data = await rpc<Inspection>({
      action: "inspect",
      key,
      profile: profile.id,
      cursor: position,
    });
    if (seq !== inspectSeq) return;
    detail = data;
    if (rows.has(key))
      rows.set(key, { key, type: data.type, ttl: data.ttl, bytes: data.bytes });
    display();
    render(data);
    if (matchMedia("(max-width:880px)").matches)
      $("detail").scrollIntoView({ block: "start" });
  } catch (e) {
    if (seq === inspectSeq) {
      detail = undefined;
      display();
      alertError(e);
    }
  }
}
function canWrite(op: Mutation["op"], key: string) {
  return (
    profile.writeOperations.includes(op) &&
    (!profile.writePrefixes ||
      profile.writePrefixes.some((p) => key.startsWith(p)))
  );
}
function render(data: Inspection) {
  const canEdit = (op: Mutation["op"]) =>
    !!data.version && canWrite(op, data.key);
  const raw = format(data.value);
  const meta = typeof data.value === "string" ? describeValue(raw) : null;
  const value = meta?.pretty ?? raw;
  const props = [
    ["ttl", duration(data.ttl)],
    ["memory", bytes(data.bytes)],
    ["size", data.size],
    ["encoding", data.encoding],
    ["idle", data.idle == null ? null : duration(data.idle * 1000)],
  ] as const;
  const act = (op: Mutation["op"]) =>
    canEdit(op)
      ? `<button data-op="${op}" class="${op === "delete" ? "danger" : ""}">${t(op)}</button>`
      : "";
  let valueAction = "";
  if (data.type === "string" && !raw.includes("\r")) valueAction = act("update");
  if (data.type !== "string" && data.type !== "list") valueAction = act("put");
  const actions = [
    valueAction,
    act("expire"),
    data.ttl >= 0 ? act("persist") : "",
    act("delete"),
  ].join("");
  let contents = "";
  if (data.rows) {
    contents = data.rows
      .map(
        (
          [field, val],
          i,
        ) => `<div class="pair"><code dir="ltr">${esc(format(field))}</code><code dir="ltr">${esc(format(val))}</code>
 ${canEdit("put") && data.type !== "set" ? `<button class="mini" data-put="${i}">${t("update")}</button>` : ""}
 ${canEdit("remove") && data.type !== "list" && data.rows!.length > 1 ? `<button class="mini danger" data-remove="${i}">${t("remove")}</button>` : ""}</div>`,
      )
      .join("");
    if (data.next !== "0")
      contents += `<div class="foot"><button id="page">${t("more")}</button></div>`;
  } else if (data.value !== undefined) {
    contents = `<div class="row meta"><code>${meta?.format.toUpperCase() || "Base64"}</code>
 ${meta?.pretty ? `<button id="raw">${t("raw")}</button>` : ""}
 ${meta?.shape ? `<button id="shape">${t("shape")}</button>` : ""}
 <button id="copyValue">${svg("copy")} ${t("copy")}</button></div>
 <pre dir="ltr" id="preview">${meta?.format === "json" ? highlight(value) : esc(value)}</pre>`;
  }
  $("detail").innerHTML =
    `<div class="title row">${badge(data.type)}<code dir="ltr">${esc(data.key)}</code>
 <button title="${t("copy")}" id="copyKey">${svg("copy")}</button><button title="${t("refresh")}" id="reload">${svg("refresh")}</button><button title="${t("close")}" id="close">×</button></div>
 <div class="row meta">${props
   .filter(([, v]) => v != null)
   .map(([k, v]) => `<span>${t(k)} <bdi>${esc(v)}</bdi></span>`)
   .join("")}</div>
 ${data.truncated ? `<p class="warning">${t("truncated")}</p>` : ""}${contents}
 ${
   actions
     ? `<div class="row actions">${actions}</div>`
     : `<p class="muted">${!data.version ? t("denied") : t("readOnly")}</p>`
 }`;
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("copied"));
    } catch {
      toast(t("unavailable"));
    }
  };
  $("copyKey").onclick = () => void copy(data.key);
  $("reload").onclick = () => void inspect(data.key);
  $("close").onclick = () => {
    inspectSeq++;
    detail = undefined;
    display();
    if (matchMedia("(max-width:880px)").matches) $("keys").scrollIntoView();
  };
  if ($("page")) $("page").onclick = () => void inspect(data.key, data.next);
  if ($("copyValue")) $("copyValue").onclick = () => void copy(raw);
  let pretty = true;
  if ($("raw"))
    $("raw").onclick = () => {
      pretty = !pretty;
      $("preview").innerHTML = pretty ? highlight(value) : esc(raw);
      $("raw").textContent = t(pretty ? "raw" : "pretty");
    };
  if ($("shape"))
    $("shape").onclick = () => {
      const active = $("shape").classList.toggle("accent");
      $("preview").textContent = active
        ? meta?.shape || ""
        : pretty
          ? value
          : raw;
    };
  $("detail")
    .querySelectorAll<HTMLButtonElement>("[data-op]")
    .forEach(
      (b) => (b.onclick = () => edit(b.dataset.op as Mutation["op"], data)),
    );
  for (const op of ["put", "remove"] as const)
    $("detail")
      .querySelectorAll<HTMLButtonElement>("[data-" + op + "]")
      .forEach(
        (b) =>
          (b.onclick = () => edit(op, data, data.rows![Number(b.dataset[op])])),
      );
}
function edit(op: Mutation["op"], data?: Inspection, pair?: Cell[]) {
  if (!profile?.writeOperations.includes(op)) return;
  const form = $<HTMLFormElement>("edit");
  const fieldName =
    data?.type === "list"
      ? "index"
      : data?.type === "hash"
        ? "field"
        : "member";
  const isDelete = op === "delete" || op === "remove";
  const needsValue =
    op === "update" ||
    op === "create" ||
    (op === "put" && data?.type !== "set");
  const initial = op === "update" ? data?.value : pair?.[1];
  form.innerHTML = `<h2>${t(op)} · ${esc(local(profile.label))}</h2><code dir="ltr">${esc(profile.prefix)}<b class="accent">${esc(data?.key)}</b></code>
 ${op === "create" ? `<label>${t("key")}<input dir="ltr" id="newKey" required></label>` : ""}
 ${op === "put" || op === "remove" ? `<label>${t(fieldName)}<input dir="ltr" value="${esc(pair?.[0])}" id="field" ${pair ? "readonly" : "required"}></label>` : ""}
 ${needsValue ? `<label>${t(data?.type === "zset" ? "score" : "value")}<textarea dir="ltr" id="val" spellcheck="false"></textarea></label>` : ""}
 ${op === "expire" ? `<label>${t("seconds")}<input type="number" min="1" max="315360000" step="1" id="seconds" required></label>` : ""}
 ${isDelete ? `<p class="warning">${t("danger")}</p>` : ""}
 <label>${t("confirmKey")}<input id="confirm" dir="ltr" spellcheck="false" required></label>
 <p class="warning" role="alert" id="issue"></p><div class="row"><button type="button" id="cancel">${t("cancel")}</button><button id="save" class="spacer ${isDelete ? "danger" : "primary"}">${t(isDelete ? op : "save")}</button></div>`;
  if (needsValue) input("val").value = format(initial);
  dialog.showModal();
  let pending = false;
  dialog.oncancel = (e) => {
    if (pending) e.preventDefault();
  };
  $("cancel").onclick = () => dialog.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (pending) return;
    const currentEpoch = epoch;
    const key = data?.key ?? input("newKey").value;
    const confirm = input("confirm").value;
    if (key !== confirm) {
      $("issue").textContent = errors.confirm[lang];
      return;
    }
    if (!canWrite(op, key)) {
      $("issue").textContent = errors.readonly[lang];
      return;
    }
    const base = { action: "write" as const, key, confirm };
    const version = data?.version || "";
    const value = needsValue ? input("val").value : "";
    if (
      op === "update" &&
      typeof initial === "string" &&
      initial.includes("\r")
    ) {
      $("issue").textContent = t("denied");
      return;
    }
    let mutation: Mutation;
    switch (op) {
      case "create":
        mutation = { ...base, op, value };
        break;
      case "update":
        mutation = { ...base, op, version, value };
        break;
      case "expire":
        mutation = {
          ...base,
          op,
          version,
          seconds: input("seconds").valueAsNumber,
        };
        break;
      case "put":
        mutation = { ...base, op, version, field: input("field").value, value };
        break;
      case "remove":
        mutation = { ...base, op, version, field: input("field").value };
        break;
      default:
        mutation = { ...base, op, version };
        break;
    }
    pending = true;
    input("save").disabled = input("cancel").disabled = true;
    try {
      await rpc({ profile: profile.id, ...mutation });
      dialog.close();
      toast(t("changed"));
      if (!config.readable || currentEpoch !== epoch) return;
      void health();
      if (op === "delete") {
        rows.delete(key);
        detail = undefined;
        display();
      } else {
        if (op === "create") {
          select("mode").value = "exact";
          input("term").value = key;
          select("ttl").value = select("type").value = "";
          help();
          await scan();
        }
        if (currentEpoch === epoch) await inspect(key);
      }
    } catch (err) {
      $("issue").textContent = message(err);
      input("save").disabled =
        err instanceof Error &&
        ["unknownOutcome", "conflict", "missing"].includes(err.message);
    } finally {
      pending = false;
      input("cancel").disabled = false;
    }
  };
}
function complete(example: string) {
  input("cmd").value = example;
  input("cmd").focus();
  suggest();
}
function suggest() {
  const list = suggestCommands(input("cmd").value);
  $("suggest").innerHTML =
    list
      .map(
        (c) =>
          `<button><code dir="ltr">${esc(c.usage)}</code><small>${esc(c.description[lang])}</small></button>`,
      )
      .join("") || empty(errors.unsafe[lang]);
  $("suggest")
    .querySelectorAll("button")
    .forEach((b, i) => (b.onclick = () => complete(list[i].example)));
}
let cmdSeq = 0;
async function command() {
  const id = ++cmdSeq,
    scope = epoch;
  const command = input("cmd").value;
  try {
    planCommand(command);
    $("output").textContent = t("loading");
    const reply = await rpc<{ value: unknown }>({
      action: "query",
      profile: profile.id,
      command,
    });
    if (id === cmdSeq && scope === epoch)
      $("output").textContent = reply.elapsed + " ms\n\n" + format(reply.value);
  } catch (e) {
    if (scope === epoch && id === cmdSeq)
      $("output").textContent = message(
        e instanceof Error && "code" in e ? new Error(String(e.code)) : e,
      );
  }
}
async function historyLog() {
  const scope = epoch;
  try {
    const { actions } = await rpc<{ actions: AuditEvent[] }>({
      action: "history",
      profile: profile.id,
    });
    if (scope !== epoch) return;
    $("events").innerHTML = actions.length
      ? `<table><thead><tr>${(["time", "actor", "operation", "keyHash", "outcome"] as const).map((k) => `<th>${t(k)}</th>`).join("")}</tr></thead><tbody>${actions.map((a) => `<tr><td>${new Date(a.time).toLocaleString(lang)}</td><td>${esc(a.subject)}</td><td>${t(a.operation as Mutation["op"])}</td><td><code>${esc(a.keyHash)}</code></td><td>${t(a.outcome)}</td></tr>`).join("")}</tbody></table>`
      : empty(t("empty"));
  } catch (e) {
    if (scope === epoch) alertError(e);
  }
}
setup();
$("more").hidden = $("create").hidden = true;
try {
  config = await rpc<Config>({ action: "config" });
  if (!config.profiles.length) throw new Error("config");
  if (config.backPath) {
    $("back").hidden = false;
    $<HTMLAnchorElement>("back").href = config.backPath;
  }
  if (!config.readable) {
    for (const id of [
      "find", "chips", "keys", "count", "sort", "results", "more", "detail",
      "refresh", ...tabs.map((tab) => "tab-" + tab),
    ]) {
      $(id).hidden = true;
    }
  }
  $("profile").innerHTML = config.profiles
    .map(
      (p) =>
        `<option value="${esc(p.id)}">${esc(local(p.label) || p.id)}</option>`,
    )
    .join("");
  connect();
} catch (e) {
  $("status").textContent = t("unavailable");
  alertError(e);
}
