const form = document.getElementById("club-form");
const email = document.getElementById("email");
const note = document.querySelector(".club__note");

try {
  const key = "wb_vid";
  let vid = localStorage.getItem(key);
  if (!vid) {
    vid = crypto.randomUUID();
    localStorage.setItem(key, vid);
  }
  const sent = new Set();
  const totals = {};
  let active = null;
  const automated = navigator.webdriver === true;

  function cleanPath(pathname) {
    let path = pathname || "/";
    if (path === "/index.html") path = "/";
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return path;
  }

  function cleanSection(section) {
    section = (section || "").replace(/^#/, "");
    return section === "top" ? "" : section;
  }

  function post(body) {
    const payload = JSON.stringify(body);
    const blob = new Blob([payload], { type: "application/json" });
    if (!navigator.sendBeacon?.("/collect", blob)) {
      fetch("/collect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  }

  function sendOpen(path, section) {
    const mark = `${path}#${section}`;
    if (sent.has(mark)) return;
    sent.add(mark);
    post({
      path,
      section,
      ref: (document.referrer || "").slice(0, 300),
      vid,
      auto: automated,
    });
  }

  function flush() {
    if (!active?.start) return;
    const extra = Math.round((Date.now() - active.start) / 1000);
    active.start = Date.now();
    if (extra < 1) return;
    const mark = `${active.path}#${active.section}`;
    totals[mark] = Math.min(1800, (totals[mark] || 0) + extra);
    post({
      type: "dwell",
      path: active.path,
      section: active.section,
      seconds: totals[mark],
      vid,
    });
  }

  function focus(path, section) {
    section = cleanSection(section);
    if (active && active.path === path && active.section === section) return;
    flush();
    sendOpen(path, section);
    active = { path, section, start: document.visibilityState === "hidden" ? 0 : Date.now() };
  }

  function visiblePx(section) {
    const rect = section.getBoundingClientRect();
    const view = window.innerHeight || 800;
    return Math.min(rect.bottom, view) - Math.max(rect.top, 0);
  }

  const path = cleanPath(location.pathname);
  const opening = cleanSection(location.hash);
  if (opening) sendOpen(path, "");
  focus(path, opening);

  window.addEventListener("hashchange", () => {
    const next = cleanSection(location.hash);
    if (next) focus(cleanPath(location.pathname), next);
  });

  const sections = [...document.querySelectorAll("main section[id]")].filter(
    (section) => section.id && section.id !== "top"
  );
  if (sections.length) {
    function scanSections() {
      let best = null;
      let bestVisible = 0;
      sections.forEach((section) => {
        const visible = visiblePx(section);
        if (visible > bestVisible) {
          bestVisible = visible;
          best = section;
        }
      });
      if (!best || bestVisible < 240) return;
      const currentVisible = active?.section
        ? visiblePx(document.getElementById(active.section) || best)
        : 0;
      if (active?.section && bestVisible < currentVisible + 120) return;
      focus(cleanPath(location.pathname), best.id);
    }

    let ticking = false;
    window.addEventListener(
      "scroll",
      () => {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(() => {
          ticking = false;
          scanSections();
        });
      },
      { passive: true }
    );
    scanSections();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flush();
      if (active) active.start = 0;
    } else if (active) {
      active.start = Date.now();
    }
  });
  window.addEventListener("pagehide", () => flush());

  function scannerLink(event) {
    if (event.type === "click" && event.button !== 0) return;
    if (event.type === "auxclick" && event.button !== 1) return;
    const link = event.target.closest?.("a[href]");
    if (!link) return;
    let url;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return;
    }
    if (url.origin !== location.origin || cleanPath(url.pathname) !== "/scanner") return;
    post({
      path: "/scanner",
      section: "click",
      ref: (document.referrer || "").slice(0, 300),
      vid,
      auto: automated,
    });
  }

  document.addEventListener("click", scannerLink, true);
  document.addEventListener("auxclick", scannerLink, true);
} catch {
  // Counting should never affect the page.
}

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  const address = email.value.trim();
  if (!address) return;
  const subject = encodeURIComponent("Wine Babe Club");
  const body = encodeURIComponent(`Please add ${address} to the Wine Babe Club.`);
  window.location.href = `mailto:hello@winebabewine.com?subject=${subject}&body=${body}`;
  if (note) note.hidden = false;
});
