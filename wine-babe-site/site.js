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

  function cleanPath(pathname) {
    let path = pathname || "/";
    if (path === "/index.html") path = "/";
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return path;
  }

  function send(path, section) {
    section = (section || "").replace(/^#/, "");
    if (section === "top") section = "";
    const mark = `${path}#${section}`;
    if (sent.has(mark)) return;
    sent.add(mark);
    const payload = JSON.stringify({
      path,
      section,
      ref: (document.referrer || "").slice(0, 300),
      vid,
    });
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

  const path = cleanPath(location.pathname);
  const opening = location.hash.replace(/^#/, "");
  send(path, "");
  if (opening && opening !== "top") send(path, opening);

  window.addEventListener("hashchange", () => {
    const next = location.hash.replace(/^#/, "");
    if (next && next !== "top") send(cleanPath(location.pathname), next);
  });

  const sections = document.querySelectorAll("main section[id]");
  if (sections.length) {
    function sectionInView(section) {
      const rect = section.getBoundingClientRect();
      const view = window.innerHeight || 800;
      const visible = Math.min(rect.bottom, view) - Math.max(rect.top, 0);
      if (visible <= 0) return false;
      return visible >= 240 || visible >= Math.min(rect.height, view) * 0.35;
    }

    function scanSections() {
      const path = cleanPath(location.pathname);
      sections.forEach((section) => {
        if (!section.id || section.id === "top") return;
        if (sectionInView(section)) send(path, section.id);
      });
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
