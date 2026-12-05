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
  if (sections.length && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const visible = entry.intersectionRect.height;
          const targetHeight = entry.boundingClientRect.height;
          const enough =
            visible >= 240 || visible >= Math.min(targetHeight, window.innerHeight) * 0.35;
          if (!enough) return;
          const id = entry.target.id;
          if (!id || id === "top") return;
          send(cleanPath(location.pathname), id);
        });
      },
      { threshold: [0, 0.15, 0.35, 0.6] }
    );
    sections.forEach((section) => observer.observe(section));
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
