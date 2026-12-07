/* Themed dropdowns: progressively enhances every <select> on the page.
 * The native <select> stays in the DOM (hidden) so forms, FormData and
 * existing code that reads/sets .value keep working unchanged. */
(() => {
  "use strict";
  const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  const nativeIndex = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");
  const CHEVRON = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2 5 8.5 9.5 3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  let open = null; // { sel, list, btn, active }
  let uid = 0;

  function enhance(sel) {
    if (sel.dataset.csel || sel.multiple) return;
    sel.dataset.csel = "1";
    const wrap = document.createElement("span");
    wrap.className = "csel";
    sel.parentNode.insertBefore(wrap, sel);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "csel-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = `<span class="csel-val"></span>${CHEVRON}`;
    if (sel.id) btn.id = sel.id + "__btn";
    wrap.append(btn, sel); // button first so a wrapping <label> activates it
    sel.tabIndex = -1;
    sel.setAttribute("aria-hidden", "true");
    sel._cselBtn = btn;

    // keep the button in sync when code sets .value / .selectedIndex
    Object.defineProperty(sel, "value", {
      configurable: true,
      get() { return nativeValue.get.call(this); },
      set(v) { nativeValue.set.call(this, v); sync(this); },
    });
    Object.defineProperty(sel, "selectedIndex", {
      configurable: true,
      get() { return nativeIndex.get.call(this); },
      set(v) { nativeIndex.set.call(this, v); sync(this); },
    });
    new MutationObserver(() => sync(sel)).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "disabled"] });
    sel.addEventListener("change", () => sync(sel));

    btn.addEventListener("click", (e) => { e.preventDefault(); open && open.sel === sel ? close() : show(sel); });
    btn.addEventListener("keydown", (e) => {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); if (!open) show(sel); }
    });
    sync(sel);
  }

  function sync(sel) {
    const btn = sel._cselBtn; if (!btn) return;
    const opt = sel.options[nativeIndex.get.call(sel)];
    btn.querySelector(".csel-val").textContent = opt ? opt.textContent : "";
    btn.className = "csel-btn " + [...sel.classList].join(" ");
    btn.disabled = sel.disabled;
    if (open && open.sel === sel) renderList();
  }

  function show(sel) {
    close();
    const list = document.createElement("ul");
    list.className = "csel-list";
    list.setAttribute("role", "listbox");
    list.id = "csel-list-" + ++uid;
    document.body.appendChild(list);
    open = { sel, list, btn: sel._cselBtn, active: Math.max(0, nativeIndex.get.call(sel)) };
    open.btn.setAttribute("aria-expanded", "true");
    open.btn.setAttribute("aria-controls", list.id);
    open.btn.classList.add("open");
    renderList();
    position();
    list.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus on button
    list.addEventListener("click", (e) => {
      const li = e.target.closest("li[data-i]"); if (li && !li.classList.contains("disabled")) choose(+li.dataset.i);
    });
    list.addEventListener("mousemove", (e) => {
      const li = e.target.closest("li[data-i]"); if (li && +li.dataset.i !== open.active) { open.active = +li.dataset.i; highlight(false); }
    });
    const cur = list.querySelector(".sel"); if (cur) cur.scrollIntoView({ block: "nearest" });
  }

  function renderList() {
    const { sel, list } = open;
    const selIdx = nativeIndex.get.call(sel);
    list.innerHTML = [...sel.options].map((o, i) =>
      `<li role="option" data-i="${i}" class="${i === selIdx ? "sel" : ""} ${o.disabled ? "disabled" : ""} ${i === open.active ? "active" : ""}" aria-selected="${i === selIdx}">${CHECK}<span></span></li>`).join("");
    list.querySelectorAll("li span").forEach((s, i) => (s.textContent = sel.options[i].textContent));
  }

  function position() {
    if (!open) return;
    const r = open.btn.getBoundingClientRect(), list = open.list;
    list.style.minWidth = r.width + "px";
    list.style.left = Math.min(r.left, window.innerWidth - Math.max(r.width, list.offsetWidth) - 8) + "px";
    const below = window.innerHeight - r.bottom - 12, above = r.top - 12;
    const h = Math.min(list.scrollHeight, 300);
    if (below >= Math.min(h, 200) || below >= above) {
      list.style.top = r.bottom + 6 + "px"; list.style.bottom = ""; list.style.maxHeight = Math.min(300, below) + "px";
      list.classList.remove("up");
    } else {
      list.style.top = ""; list.style.bottom = window.innerHeight - r.top + 6 + "px"; list.style.maxHeight = Math.min(300, above) + "px";
      list.classList.add("up");
    }
  }

  function highlight(scroll = true) {
    open.list.querySelectorAll("li").forEach((li) => li.classList.toggle("active", +li.dataset.i === open.active));
    const a = open.list.querySelector("li.active"); if (a && scroll) a.scrollIntoView({ block: "nearest" });
  }

  function choose(i) {
    const { sel, btn } = open;
    const changed = nativeIndex.get.call(sel) !== i;
    nativeIndex.set.call(sel, i);
    close();
    btn.focus();
    sync(sel);
    if (changed) {
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function close() {
    if (!open) return;
    open.list.remove();
    open.btn.setAttribute("aria-expanded", "false");
    open.btn.classList.remove("open");
    open = null;
  }

  let typed = "", typedAt = 0;
  document.addEventListener("keydown", (e) => {
    if (!open) return;
    const n = open.sel.options.length;
    const step = (d) => { let i = open.active; do { i = Math.min(n - 1, Math.max(0, i + d)); } while (open.sel.options[i].disabled && i > 0 && i < n - 1); open.active = i; highlight(); };
    if (e.key === "ArrowDown") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); step(-1); }
    else if (e.key === "Home") { e.preventDefault(); open.active = 0; highlight(); }
    else if (e.key === "End") { e.preventDefault(); open.active = n - 1; highlight(); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); choose(open.active); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); const b = open.btn; close(); b.focus(); }
    else if (e.key === "Tab") close();
    else if (e.key.length === 1) {
      const now = Date.now(); typed = now - typedAt > 700 ? e.key.toLowerCase() : typed + e.key.toLowerCase(); typedAt = now;
      const idx = [...open.sel.options].findIndex((o) => o.textContent.toLowerCase().startsWith(typed));
      if (idx >= 0) { open.active = idx; highlight(); }
    }
  }, true);
  document.addEventListener("mousedown", (e) => {
    if (open && !open.list.contains(e.target) && !open.btn.contains(e.target)) close();
  });
  window.addEventListener("resize", close);
  document.addEventListener("scroll", (e) => { if (open && !open.list.contains(e.target)) close(); }, true);

  // enhance existing and future selects
  const scan = (root) => root.querySelectorAll && root.querySelectorAll("select").forEach(enhance);
  const start = () => {
    scan(document);
    new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "SELECT") enhance(n); else scan(n);
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start) : start();
})();
