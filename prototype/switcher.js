// PROTOTYPE — throwaway. Floating variant switcher, injected into every variant page.
// Cycles ?variant=console|rfc|atlas with arrows + arrow keys. Deliberately styled
// outside every variant's world so it can never be mistaken for the design.
(function () {
  var VARIANTS = [
    ["console", "A — The Console"],
    ["rfc", "B — The Memorandum"],
    ["atlas", "C — The Atlas"],
  ];
  var current = new URLSearchParams(location.search).get("variant") || "console";
  var idx = Math.max(0, VARIANTS.findIndex(function (v) { return v[0] === current; }));

  function go(n) {
    var next = VARIANTS[(idx + n + VARIANTS.length) % VARIANTS.length][0];
    var u = new URL(location.href);
    u.searchParams.set("variant", next);
    location.href = u.toString();
  }

  var bar = document.createElement("div");
  bar.innerHTML =
    '<button type="button" data-p aria-label="Previous variant" style="all:unset;cursor:pointer;padding:6px 12px;color:#fff;font:14px/1 system-ui">←</button>' +
    '<span style="color:#fff;font:12px/1 system-ui;letter-spacing:.02em;min-width:130px;text-align:center;user-select:none"></span>' +
    '<button type="button" data-n aria-label="Next variant" style="all:unset;cursor:pointer;padding:6px 12px;color:#fff;font:14px/1 system-ui">→</button>';
  bar.style.cssText =
    "position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
    "display:flex;align-items:center;gap:4px;background:#111;border-radius:999px;" +
    "box-shadow:0 4px 18px rgba(0,0,0,.45), 0 0 0 1px rgba(255,255,255,.18) inset;padding:4px 6px;";
  bar.querySelector("span").textContent = VARIANTS[idx][1] + " · prototype";
  bar.querySelector("[data-p]").addEventListener("click", function () { go(-1); });
  bar.querySelector("[data-n]").addEventListener("click", function () { go(1); });
  document.body.appendChild(bar);

  document.addEventListener("keydown", function (e) {
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.key === "ArrowLeft") go(-1);
    if (e.key === "ArrowRight") go(1);
  });
})();
