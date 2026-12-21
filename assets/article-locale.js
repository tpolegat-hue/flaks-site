// Keep old links with ?lang=ru working, while each article has a permanent language URL.
(() => {
  const url = new URL(location.href);
  const current = document.documentElement.lang;
  const query = url.searchParams.get("lang");
  if (["uk", "ua", "ru"].includes(query)) {
    url.searchParams.delete("lang");
    if ((current === "ru") !== (query === "ru")) {
      url.pathname = (query === "ru" ? "/ru" : "") + url.pathname.replace(/^\/ru\//, "/");
      location.replace(url.href);
      return;
    }
    history.replaceState(history.state, "", url);
  }
  try { localStorage.setItem("flaks-lang", current === "ru" ? "ru" : "uk"); } catch { /* Optional preference */ }
})();
