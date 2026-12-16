// Shared tab bar for the demo pages.
//
// The pages are hand-edited and self-contained, so the nav lives here rather
// than eight times over: it injects the markup at the top of `.wrap` and marks
// the current page from the URL. The look of `.tabs` is in design-system.css
// with the rest of the system, so this file is markup only.
//
// It also owns the theme switch. The stylesheet follows the reader's system
// setting on its own; choosing Dark or Light here pins one by setting
// data-theme on <html>, and the choice is remembered across pages.
(() => {
  "use strict";

  const THEME_KEY = "rpr-theme";
  const systemLight = window.matchMedia("(prefers-color-scheme: light)");

  function storedTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  }
  function applyTheme(theme) {
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }
  function shownTheme() {
    return document.documentElement.dataset.theme || (systemLight.matches ? "light" : "dark");
  }
  // Before first paint, so a pinned theme never flashes the other one.
  applyTheme(storedTheme());

  const PAGES = [
    { href: "demo.html", label: "RPR1", note: "compression lab" },
    { href: "demo-ylk1.html", label: "YLK1", note: "link chase" },
    { href: "demo-ylk2.html", label: "YLK2", note: "links in ROM pages" },
    { href: "demo-verse.html", label: "Verse", note: "one verse, address by address" },
    { href: "demo-search.html", label: "Search", note: "one query, both codecs" },
    { href: "demo-reader.html", label: "Reader", note: "the curved LCD font" },
    { href: "demo-device.html", label: "Device", note: "the whole machine" },
    { href: "design-system.html", label: "System", note: "tokens and parts" },
  ];

  function currentPage() {
    const file = location.pathname.split("/").pop();
    if (!file || file === "index.html") return "demo.html";
    return file.endsWith(".html") ? file : file + ".html";
  }

  function build() {
    const wrap = document.querySelector(".wrap");
    if (!wrap || wrap.querySelector(".tabs")) return;

    const here = currentPage();
    const nav = document.createElement("nav");
    nav.className = "tabs";
    nav.setAttribute("aria-label", "demos");
    for (const page of PAGES) {
      const link = document.createElement("a");
      link.href = page.href;
      if (page.href === here) link.setAttribute("aria-current", "page");
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = page.label;
      const note = document.createElement("span");
      note.className = "note";
      note.textContent = page.note;
      link.append(label, note);
      nav.appendChild(link);
    }
    nav.appendChild(themeSwitch());
    wrap.insertBefore(nav, wrap.firstChild);
  }

  function themeSwitch() {
    const group = document.createElement("div");
    group.className = "theme-switch";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "colour theme");
    const buttons = ["dark", "light"].map((theme) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = theme;
      b.addEventListener("click", () => {
        applyTheme(theme);
        try { localStorage.setItem(THEME_KEY, theme); } catch {}
        sync();
        document.dispatchEvent(new CustomEvent("themechange", { detail: { theme } }));
      });
      group.appendChild(b);
      return b;
    });
    function sync() {
      const shown = shownTheme();
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === shown)));
    }
    systemLight.addEventListener("change", () => {
      sync();
      document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: shownTheme() } }));
    });
    sync();
    return group;
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
