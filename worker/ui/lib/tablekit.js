// One header kit for every table on the dashboard. A click on a column name sorts it (first click, second click, third click puts
// the order back), and the funnel beside it filters it. A column the screen already sorts or filters through the Worker keeps that
// control, and only the missing half is added here, so every header ends up with both. Sort and filter act on the rows on the page.
// watchTables() runs once for the whole page. The state lives in memory only, because the dashboard stores nothing but the theme.
import { norm, placeMenu, placeMenus, trigger, menu } from "./grid.js";
import { html } from "./html.js";

const NUMBER = /^[-+]?\d[\d,]*(\.\d+)?\s*(%|percent|ms|s|min|days?|chars?)?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/;
const MISSING = new Set(["", "none", "never", "not reported", "-"]);
const CHOICES = 12; // a column with this many different words or fewer filters from a list, anything else from a typed word

/** The words of a cell as they are shown. */
export const norm1 = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** "number", "date" or "text", from the sort keys of a column. Missing values do not vote. */
export function kindOf(keys) {
  const real = keys.filter((k) => !MISSING.has(String(k).toLowerCase()));
  if (real.length && real.every((k) => NUMBER.test(k))) return "number";
  if (real.length && real.every((k) => DATE.test(k))) return "date";
  return "text";
}

const num = (k) => parseFloat(String(k).replace(/,/g, ""));

/** Orders two sort keys. A missing value goes last whichever way the column runs. */
export function compare(a, b, kind, dir) {
  const miss = (k) => MISSING.has(String(k).toLowerCase());
  if (miss(a) || miss(b)) return miss(a) && miss(b) ? 0 : miss(a) ? 1 : -1;
  const d = kind === "number" ? num(a) - num(b) : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  return dir === "descending" ? -d : d;
}

/** The direction a first click picks. Words run A to Z, numbers and dates start with the most. */
export const firstDir = (kind) => (kind === "text" ? "ascending" : "descending");

/** Does a cell pass a filter? A list choice is the exact words. Typed text is "contains", and on a number column it may be >5, <=9, =3 or 2-9. */
export function passes(shown, key, filter, kind, exact) {
  const f = norm1(filter).toLowerCase();
  if (!f) return true;
  if (exact) return norm1(shown).toLowerCase() === f;
  if (kind === "number") {
    const n = num(key);
    const cmp = /^(>=|<=|>|<|=)\s*(-?[\d.,]+)$/.exec(f);
    if (cmp) {
      const v = num(cmp[2]);
      return Number.isFinite(n) && { ">": n > v, ">=": n >= v, "<": n < v, "<=": n <= v, "=": n === v }[cmp[1]];
    }
    const range = /^(-?[\d.,]+)\s*-\s*(-?[\d.,]+)$/.exec(f);
    if (range) return Number.isFinite(n) && n >= num(range[1]) && n <= num(range[2]);
  }
  return norm1(shown).toLowerCase().includes(f);
}

// ---- the page part ---------------------------------------------------------------------------------------------------------

const stores = new WeakMap(); // screen element -> Map(table name -> { sort, filters }), so a redraw of the rows keeps what you set
let uid = 0;

/** A view as DOM nodes, made the way the dashboard makes all markup, through String(view). */
const nodes = (view) => {
  const box = document.createElement("template");
  box.innerHTML = String(view);
  return box.content;
};

const visible = (el) => {
  const copy = el.cloneNode(true);
  copy.querySelectorAll(".sr, svg, datalist, [popover]").forEach((n) => n.remove());
  return norm1(copy.textContent);
};
/** What a cell says. A cell that only holds an icon and a hidden word says the word. */
const shown = (td) => td.dataset.v ?? (visible(td) || norm1(td.textContent));
/** What a cell sorts by. data-sort is explicit, a time cell carries its date in the title, anything else sorts by its words. */
const keyOf = (td) => td.dataset.sort ?? (DATE.test(td.title ?? td.querySelector("[title]")?.title ?? "") ? (td.title || td.querySelector("[title]").title) : shown(td));

function dataRows(table) {
  const out = [];
  for (const tr of table.tBodies[0]?.rows ?? []) {
    if (tr.classList.contains("why-row") && out.length) out.at(-1).extra.push(tr); // a row of reasons travels with its hit
    else if (tr.cells.length > 1 && !tr.classList.contains("is-empty")) out.push({ tr, extra: [], i: out.length });
  }
  return out;
}

function enhance(table) {
  const head = table.tHead?.rows[table.tHead.rows.length - 1];
  const rows = dataRows(table);
  if (!head || !rows.length) return;
  const cols = [...head.cells];
  const region = table.closest(".scroll") ?? table;
  const name = region.getAttribute("aria-label") || table.caption?.textContent.trim() || "table";
  const screen = table.closest(".screen");
  let state;
  if (screen && !table.closest('[role="dialog"]')) {
    if (!stores.has(screen)) stores.set(screen, new Map());
    const bag = stores.get(screen);
    if (!bag.has(name)) bag.set(name, { sort: null, filters: {} });
    state = bag.get(name);
  } else state = { sort: null, filters: {} };
  const id = `tk${++uid}`;
  table.dataset.tk = id;
  region.before(nodes(html`<ul class="applied" data-tk="${id}" hidden aria-label="Filters on this table"></ul><p class="sr" role="status" data-tk-status></p>`));
  const chips = region.previousElementSibling.previousElementSibling;
  const status = region.previousElementSibling;

  const info = cols.map((th, i) => {
    const label = visible(th) || "";
    const cells = rows.map((r) => r.tr.cells[i]).filter(Boolean);
    const keys = cells.map(keyOf);
    const words = cells.map(shown);
    const kind = kindOf(keys);
    const rowHead = cells.some((c) => c.localName === "th");
    const distinct = [...new Set(words.filter((w) => !MISSING.has(w.toLowerCase())))];
    const list = kind === "text" && !rowHead && distinct.length && distinct.length <= CHOICES && distinct.every((w) => w.length <= 40);
    return { th, i, label, kind, distinct: distinct.sort((a, b) => a.localeCompare(b)), list, cells, keys, words, server: { sort: th.querySelector(".th__sort"), filter: th.querySelector(".th__filter") } };
  });

  for (const c of info) {
    if (!c.label) continue; // an Actions column has no name to sort or filter by
    const menuId = `${id}-${c.i}`;
    let row = c.th.querySelector(".th__row"); // one row for the name and the funnel, so every header lines up the same
    if (!row) {
      row = document.createElement("span");
      row.className = "th__row";
      row.append(...c.th.childNodes);
      c.th.append(row);
    }
    if (!c.server.sort) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "th__sort";
      button.dataset.tkSort = String(c.i);
      const stop = (n) => n.nodeType === 1 && (n.matches(".th__filter, [popover], datalist"));
      const label = [...row.childNodes].filter((n) => !stop(n));
      row.prepend(button);
      button.append(...label);
    }
    if (!c.server.filter) {
      const body = c.list
        ? html`<fieldset class="menu__opts"><legend class="sr">${c.label}</legend>${[["", "Any"], ...c.distinct.map(norm)].map(([v, l]) => html`<label class="menu__opt"><input type="radio" name="${menuId}" value="${v}" data-tk-pick="${c.i}" ${v === (state.filters[c.i] ?? "") ? "checked" : ""}><span>${l}</span></label>`)}</fieldset>`
        : html`<label class="menu__text">${c.label}<input type="search" name="${menuId}" value="${state.filters[c.i] ?? ""}" maxlength="80" autocomplete="off" data-tk-text="${c.i}"></label>${c.kind === "number" ? html`<p class="menu__hint">Try &gt;5, &lt;=9 or 2-9.</p>` : ""}`;
      row.append(nodes(html`${trigger(menuId, `Filter by ${c.label}`, "")}${menu(menuId, `Filter by ${c.label}`, body)}`));
    }
  }

  const first = (c) => info.find((x) => x.i === c);
  function apply() {
    const sort = state.sort && first(state.sort.i);
    const order = [...rows];
    if (sort) order.sort((a, b) => compare(sort.keys[a.i], sort.keys[b.i], sort.kind, state.sort.dir) || a.i - b.i);
    else order.sort((a, b) => a.i - b.i);
    const body = table.tBodies[0];
    const pinned = [...body.rows].filter((tr) => !rows.some((r) => r.tr === tr || r.extra.includes(tr)));
    for (const r of order) body.append(r.tr, ...r.extra);
    body.append(...pinned);
    const active = Object.entries(state.filters).filter(([, v]) => v);
    let left = 0;
    for (const r of rows) {
      const off = active.some(([i, v]) => {
        const c = first(Number(i));
        return c && !passes(c.words[r.i], c.keys[r.i], v, c.kind, c.list);
      });
      for (const tr of [r.tr, ...r.extra]) tr.toggleAttribute("data-tk-off", off);
      if (!off) left++;
    }
    for (const c of info) {
      if (!c.label) continue;
      if (c.th.dataset.tkWas === undefined) c.th.dataset.tkWas = c.th.getAttribute("aria-sort") ?? ""; // the order the Worker gave, shown again when the sort is taken off
      const dir = state.sort ? (state.sort.i === c.i ? state.sort.dir : "") : c.th.dataset.tkWas;
      dir ? c.th.setAttribute("aria-sort", dir) : c.th.removeAttribute("aria-sort");
      const f = c.th.querySelector(".th__filter[popovertarget^=tk]");
      if (f) {
        const v = state.filters[c.i] ?? "";
        f.classList.toggle("is-set", Boolean(v));
        f.setAttribute("aria-label", `Filter by ${c.label}${v ? `, now ${v}` : ""}`);
      }
    }
    chips.hidden = !active.length;
    chips.innerHTML = String(html`${active.map(([i, v]) => html`<li><button type="button" class="applied__chip" data-tk-clear="${i}">${first(Number(i)).label} <strong>${v}</strong><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-close"></use></svg><span class="sr"> Remove this filter</span></button></li>`)}${active.length ? html`<li class="muted small applied__count">Showing ${left} of ${rows.length}</li>` : ""}`);
    status.textContent = active.length ? `Showing ${left} of ${rows.length} rows.` : "";
    for (const m of table.querySelectorAll("[popover]:popover-open")) placeMenu(m, table); // the chips moved the header, so an open menu follows it
  }

  const controls = {
    sort(i) {
      const c = first(i);
      const open = state.sort?.i === i ? state.sort.dir : "";
      const was = c.th.dataset.tkWas; // a column the Worker already ordered (Time, newest first) must not start with the order it is already in
      const flip = (d) => (d === "ascending" ? "descending" : "ascending");
      const start = was ? flip(was) : firstDir(c.kind);
      state.sort = !open ? { i, dir: start } : open === start ? { i, dir: flip(start) } : null;
      apply();
    },
    filter(i, value) {
      if (value) state.filters[i] = value;
      else delete state.filters[i];
      apply();
    },
    unsort() {
      state.sort = null;
      apply();
    },
  };
  tables.set(id, controls);
  apply();
}

const tables = new Map(); // table id -> its controls, pruned when the table leaves the page
const ui = (el) => tables.get(el.closest("[data-tk]")?.dataset.tk);

/** One set of listeners for the whole page, and a watcher that gives every table that appears the same headers. */
export function watchTables(root = document.body) {
  if (typeof MutationObserver === "undefined") return; // the test DOM has no observer, and tables there are tested as plain markup
  placeMenus(document);
  const scan = () => {
    seen.disconnect();
    for (const [id] of tables) if (!root.querySelector(`table[data-tk="${id}"]`)) tables.delete(id);
    root.querySelectorAll("table.data:not([data-tk]), table.grid-table:not([data-tk])").forEach(enhance);
    seen.observe(root, { childList: true, subtree: true });
  };
  let queued = false;
  const seen = new MutationObserver(() => queued || ((queued = true), queueMicrotask(() => ((queued = false), scan()))));
  root.addEventListener("click", (e) => {
    const sort = e.target.closest?.("[data-tk-sort]");
    if (sort) return ui(sort)?.sort(Number(sort.dataset.tkSort));
    const clear = e.target.closest?.("[data-tk-clear]");
    if (clear) return ui(clear)?.filter(Number(clear.dataset.tkClear), "");
    const own = e.target.closest?.(".th__sort[data-action]"); // the Worker is about to sort, so a sort made here would hide its order
    if (own) ui(own)?.unsort();
  }, true);
  root.addEventListener("change", (e) => {
    const pick = e.target.closest?.("[data-tk-pick]");
    if (!pick) return;
    ui(pick)?.filter(Number(pick.dataset.tkPick), pick.value);
    pick.closest("[popover]")?.hidePopover?.();
  });
  root.addEventListener("input", (e) => {
    const text = e.target.closest?.("[data-tk-text]");
    if (text) ui(text)?.filter(Number(text.dataset.tkText), text.value);
  });
  root.addEventListener("keydown", (e) => {
    const text = e.target.closest?.("[data-tk-text]");
    if (text && e.key === "Enter") (e.preventDefault(), text.closest("[popover]")?.hidePopover?.()); // Enter must not submit the page's own filter form
  });
  scan();
}
