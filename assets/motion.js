(() => {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function initReveal() {
    const nodes = document.querySelectorAll(
      ".stats, .company-intro, .category-index, .popular-searches, .catalog-shell, .faq-section, .content-section, .article-card, .seo-hero, .seo-table-wrap, .cart-page-panel",
    );

    if (reduceMotion || !("IntersectionObserver" in window)) {
      nodes.forEach((node) => node.classList.add("is-visible"));
      return;
    }

    nodes.forEach((node) => node.classList.add("reveal-on-scroll"));
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.12 },
    );

    nodes.forEach((node) => observer.observe(node));
    window.requestAnimationFrame(() => {
      nodes.forEach((node) => {
        if (node.classList.contains("is-visible")) return;
        const rect = node.getBoundingClientRect();
        if (rect.top < window.innerHeight * 0.92 && rect.bottom > 0) {
          node.classList.add("is-visible");
          observer.unobserve(node);
        }
      });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initReveal);
  } else {
    initReveal();
  }
})();

(() => {
  const root = document.documentElement;
  try { root.dataset.theme = localStorage.getItem("flaks-theme") === "dark" ? "dark" : "light"; } catch {}
  const bar = document.createElement("div");
  bar.className = "rfq-bar";
  const dialog = document.createElement("dialog");
  dialog.className = "rfq-dialog";
  dialog.setAttribute("aria-labelledby", "rfq-title");
  document.body.append(dialog);

  let renderedLanguage;
  function render() {
    const lang = root.lang === "ru" ? "ru" : "uk";
    if (lang === renderedLanguage) return;
    renderedLanguage = lang;
    const tr = (uk, ru) => lang === "ru" ? ru : uk;
    bar.innerHTML = `
      <button type="button" class="rfq-open">${tr("Завантажити заявку", "Загрузить заявку")}</button>
      <a download href="/price-${lang}-20261220.pdf">${tr("Завантажити прайс", "Скачать прайс")} ↓ PDF</a>
      <button type="button" class="rfq-theme"></button>`;
    const toggle = bar.querySelector(".rfq-theme");
    function label() {
      toggle.textContent = root.dataset.theme === "dark" ? tr("☀ Світла тема","☀ Светлая тема") : tr("☾ Темна тема","☾ Тёмная тема");
    }
    label();
    toggle.onclick = () => {
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("flaks-theme", root.dataset.theme); } catch {}
      label();
    };
    dialog.innerHTML = `
      <button class="rfq-close" aria-label="${tr("Закрити","Закрыть")}">×</button>
      <h2 id="rfq-title">${tr("Запит ціни та наявності","Запрос цены и наличия")}</h2>
      <form>
        <label>${tr("Ваше ім’я","Ваше имя")}<input name="name" autocomplete="name" required maxlength="80"></label>
        <label>Телефон<input name="phone" type="tel" autocomplete="tel" required maxlength="25" placeholder="+380…"></label>
        <label>${tr("Перелік інструментів","Список инструментов")} · Excel, PDF, JPG, PNG · до 3 МБ
          <input required type="file" name="file" accept=".xlsx,.xls,.pdf,.jpg,.jpeg,.png"></label>
        <label>${tr("Коментар (необов’язково)","Комментарий (необязательно)")}<textarea rows="3" name="note" maxlength="2000"></textarea></label>
        <input name="company" hidden tabindex="-1" autocomplete="off">
        <button type="submit">${tr("Надіслати заявку","Отправить заявку")}</button>
      </form>
      <p role="status"></p>
      <small>${tr("Або надішліть файл на","Или отправьте файл на")} <a href="mailto:tpolegat@gmail.com">tpolegat@gmail.com</a></small>`;
    const form = dialog.querySelector("form");
    const status = dialog.querySelector("[role=status]");
    const submit = form.querySelector("button");
    let id;
    form.oninput = () => { id = null; status.textContent = ""; };
    dialog.querySelector(".rfq-close").onclick = () => dialog.close();
    bar.querySelector(".rfq-open").onclick = () => {
      if (form.hidden) { form.hidden = false; status.textContent = ""; }
      dialog.showModal();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const {file, ...fields} = Object.fromEntries(new FormData(form));
      const ext = file.name.split(".").pop().toLowerCase();
      if (!/^[+]?[0-9 ()-]+$/.test(fields.phone) || !/^\d{9,15}$/.test(fields.phone.replace(/\D/g,"")) || !fields.name.trim()) {
        status.textContent = tr("Перевірте ім’я та телефон.","Проверьте имя и телефон."); return;
      }
      const invalid = tr("Перевірте формат і розмір файлу (до 3 МБ).","Проверьте формат и размер файла (до 3 МБ).");
      if (!file.size || file.size > 3145728 || !["xls","xlsx","pdf","jpg","jpeg","png"].includes(ext)) {
        status.textContent = invalid; return;
      }
      submit.disabled = true;
      status.textContent = tr("Надсилаємо…","Отправляем…");
      form.querySelectorAll("input,textarea").forEach(el => el.disabled = true);
      try {
        id ||= crypto.randomUUID();
        const content = await new Promise((resolve,reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(",")[1]);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const response = await fetch("/api/request", {method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({...fields,lang,id,ext,content})});
        if ([400,413].includes(response.status)) { status.textContent = invalid; return; }
        if (!response.ok || !(await response.json()).ok) throw Error();
        form.reset();
        form.hidden = true;
        id = null;
        status.textContent = tr("Заявку надіслано. Менеджер зв’яжеться з вами.","Заявка отправлена. Менеджер свяжется с вами.");
        window.gtag?.("event","generate_lead",{method:"file_request"});
      } catch {
        status.textContent = tr("Не вдалося підтвердити відправлення. Спробуйте пізніше або напишіть нам.","Не удалось подтвердить отправку. Попробуйте позже или напишите нам.");
      } finally {
        submit.disabled = false;
        form.querySelectorAll("input,textarea").forEach(el => el.disabled = false);
      }
    };
  }
  document.querySelector('[data-i18n="sendRequest"]')?.addEventListener("click", event => {
    event.preventDefault();
    bar.querySelector(".rfq-open").click();
  });
  render();
  new MutationObserver(render).observe(root,{attributes:true,attributeFilter:["lang"]});
  const mount = () => {
    const host = document.querySelector("[data-rfq-host]");
    if (host) host.append(bar);
    else if (!document.querySelector("#root")) (document.querySelector("main") || document.body).prepend(bar);
    else return false;
    return true;
  };
  if (!mount()) {
    const observer = new MutationObserver(() => { if (mount()) observer.disconnect(); });
    observer.observe(document.body,{childList:true,subtree:true});
  }
})();
