// Runs before first paint, blocking, so the page never flashes the wrong theme.
(function () {
  var t = localStorage.getItem("rhizo-theme");
  if (t === "dark" || (!t && !matchMedia("(prefers-color-scheme: light)").matches)) {
    document.documentElement.classList.add("dark");
  }
})();
