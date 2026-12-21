import { buildSelections, selections, selectionPath } from "./selections.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { displayPrice, parseSpecs, buildSpecRows, buildDescription, buildMetaDescription, TOOL_KINDS } from "./seo-spec.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const siteUrl = (globalThis.process?.env?.SITE_URL || "https://www.flaks.com.ua").replace(/\/$/, "");
const dataText = await fs.readFile(path.join(root, "data.js"), "utf8");
const data = JSON.parse(dataText.replace(/^\uFEFF?window\.FLAKS_DATA\s*=\s*/, "").replace(/;\s*$/, ""));
const dataHash = crypto.createHash("sha256").update(dataText).digest("hex").slice(0, 12);
const versionedDataFile = `data.${dataHash}.js`;
// A statically required JSON file is bundled with the order function by Vercel.
// It contains only public product information, never customer or supplier data.
const orderCatalog = Object.fromEntries(data.products.map((p) => [p.sku, {
  nameUa: p.nameUa, nameRu: p.nameRu, price: p.price, stock: p.qty,
}]));

const productDir = path.join(root, "products");
const categoryDir = path.join(root, "catalog");
const categoryPageSize = 120;
const contentLastmod = String(data.priceUpdatedAt || data.generatedAt || "2026-05-26").slice(0, 10);
await fs.mkdir(productDir, { recursive: true });
await fs.mkdir(categoryDir, { recursive: true });
await fs.mkdir(path.join(root, "ru", "products"), { recursive: true });
await fs.mkdir(path.join(root, "ru", "catalog"), { recursive: true });

// Sync clients (Dropbox/OneDrive) and antivirus scanners briefly lock freshly
// written files, which surfaces as EBUSY/EPERM/UNKNOWN on the next batch.
// Retrying a few times is enough; failing the whole build over it is not.
const TRANSIENT_WRITE_ERRORS = new Set(["EBUSY", "EPERM", "UNKNOWN", "EMFILE", "ENFILE"]);

async function withWriteRetry(operation, attempts = 8) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT_WRITE_ERRORS.has(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt * attempt));
    }
  }
}

// Most pages are byte-identical between runs. Skipping those writes keeps the
// build fast on slow/synced drives and makes a no-op rebuild produce no diff.
let writtenCount = 0;
const updatedPaths = new Set();
async function writeIfChanged(filePath, content) {
  try {
    if ((await fs.readFile(filePath, "utf8")) === content) return false;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await withWriteRetry(() => fs.writeFile(filePath, content, "utf8"));
  if (filePath.endsWith(".html")) {
    const rel = path.relative(root, filePath).split(path.sep).join("/");
    updatedPaths.add(siteUrl + "/" + rel.replace(/(?:^|\/)index\.html$/, ""));
  }
  writtenCount++;
  return true;
}

async function writeBatched(items, writer, batchSize = 150) {
  for (let index = 0; index < items.length; index += batchSize) {
    await Promise.all(items.slice(index, index + batchSize).map((item) => withWriteRetry(() => writer(item))));
  }
}

await fs.mkdir(path.join(root, "lib"), { recursive: true });
await writeIfChanged(path.join(root, "lib", "order-catalog.json"), JSON.stringify(orderCatalog) + "\n");

async function refreshVersionedDataFile() {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && /^data\.[a-f0-9]{12}\.js$/.test(entry.name) && entry.name !== versionedDataFile) {
      await fs.unlink(path.join(root, entry.name));
    }
  }
  await writeIfChanged(path.join(root, versionedDataFile), dataText);
  const indexPath = path.join(root, "index.html");
  const indexHtml = await fs.readFile(indexPath, "utf8");
  const nextHtml = indexHtml.replace(/"data(?:\.[a-f0-9]{12})?\.js"/, `"${versionedDataFile}"`);
  await writeIfChanged(indexPath, nextHtml);
}

await refreshVersionedDataFile();
async function readJsonIfExists(relativePath) {
  try {
    return JSON.parse((await fs.readFile(path.join(root, relativePath), "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

const merchantImages = await readJsonIfExists("assets/merchant-images/manifest.json");

function absoluteAssetUrl(assetPath) {
  if (/^https?:\/\//i.test(assetPath)) return assetPath;
  const normalizedPath = String(assetPath || "").startsWith("/") ? assetPath : `/${assetPath}`;
  return `${siteUrl}${normalizedPath}`;
}

function merchantImagePath(product) {
  return (
    merchantImages.products?.[product.sku] ||
    merchantImages.categoryFallbacks?.[product.categorySlug] ||
    "/assets/flaks-og.jpg"
  );
}

// Root-absolute: images live only under /assets/, while product pages sit at
// two different depths (/products/ and /ru/products/). A "../" prefix resolved
// to /ru/assets/ and broke the photo on every Russian card.
function merchantImageRelPath(product) {
  const rel = merchantImagePath(product);
  if (/^https?:\/\//i.test(rel)) return rel;
  return rel.startsWith("/") ? rel : `/${rel}`;
}

function merchantImageUrl(product) {
  return absoluteAssetUrl(merchantImagePath(product));
}

// A year from the date the price data carries, not from "today" — otherwise the
// build is date-dependent and rewrites all 12k product pages every single day.
// Falls back to a year from today only if the price file is over a year stale,
// which would otherwise publish a priceValidUntil in the past.
const priceValidUntil = (() => {
  const year = 365 * 24 * 60 * 60 * 1000;
  const fromData = new Date(`${contentLastmod}T00:00:00Z`).getTime() + year;
  return new Date(Math.max(fromData, Date.now() + 30 * 24 * 60 * 60 * 1000)).toISOString().slice(0, 10);
})();

// Parse specs once per product; reused by category stats, product pages and the merchant feed.
const specsBySku = new Map(data.products.map((product) => [product.sku, parseSpecs(product)]));

// 12032 -> "12 032" (non-breaking thin space keeps the number on one line).
function groupDigits(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function ukPlural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

// Google shows roughly 60-65 characters of a title. Tool names and section
// headings are long, so take the most commercial phrasing that still fits
// rather than always appending the same clause and having it cut off mid-word.
// The last candidate is used as is when nothing fits — the name itself is what
// identifies the page and is never dropped.
function fittingTitle(candidates) {
  return candidates.find((title) => title.length <= 65) ?? candidates[candidates.length - 1];
}

function categoryStats(products) {
  let minPrice = Infinity;
  const diameters = [];
  const threads = [];
  const materials = new Map();
  const brands = new Set();
  const kinds = new Map();
  for (const product of products) {
    const specs = specsBySku.get(product.sku);
    const priceValue = Number(product.price);
    if (priceValue > 0 && priceValue < minPrice) minPrice = priceValue;
    if (specs.diameter) diameters.push(Number(specs.diameter));
    if (specs.threadKind === "metric") threads.push(Number(specs.thread.slice(1).split("×")[0]));
    for (const m of specs.materials) materials.set(m.code, (materials.get(m.code) || 0) + 1);
    if (specs.brand) brands.add(specs.brand);
    kinds.set(specs.kindId, (kinds.get(specs.kindId) || 0) + 1);
  }
  const byCount = [...kinds.entries()].sort((a, b) => b[1] - a[1]);
  return {
    minPrice: minPrice === Infinity ? 0 : minPrice,
    diaMin: diameters.length ? Math.min(...diameters) : 0,
    diaMax: diameters.length ? Math.max(...diameters) : 0,
    threadMin: threads.length ? Math.min(...threads) : 0,
    threadMax: threads.length ? Math.max(...threads) : 0,
    materials: [...materials.entries()].sort((a, b) => b[1] - a[1]).map(([code]) => code).slice(0, 4),
    brands: [...brands].slice(0, 4),
    kindId: byCount[0]?.[0] || "tool",
  };
}

// Cross-links between categories that buyers shop together (taps with dies, drills with reamers).
const RELATED_CATEGORIES = {
  "metchiki-mr-metricheskie-pravye": ["plashki", "metchiki-gaechnye", "metchiki-ruchnye"],
  "metchiki-levye": ["metchiki-mr-metricheskie-pravye", "sverla-tskh-levye"],
  "metchiki-mr-cherez-shag": ["metchiki-mr-metricheskie-pravye", "plashki"],
  "metchiki-g-tr-k-rc-ktr": ["metchiki-mr-metricheskie-pravye", "plashki"],
  "metchiki-ruchnye": ["metchiki-mr-metricheskie-pravye", "plashki"],
  "metchiki-trapetsiya-i-dr": ["metchiki-mr-metricheskie-pravye", "metchiki-g-tr-k-rc-ktr"],
  "metchiki-gaechnye": ["metchiki-mr-metricheskie-pravye", "plashki"],
  "plashki": ["metchiki-mr-metricheskie-pravye", "metchiki-ruchnye"],
  "kalibry": ["metchiki-mr-metricheskie-pravye", "plashki"],
  "sverla-kkh": ["sverla-tskh-srednie", "sverla-kkh-tverdosplavnye", "razvertki-zenkera-zenkovki"],
  "sverla-kkh-tverdosplavnye": ["sverla-kkh", "sverla-tverdosplavnye"],
  "sverla-kkh-kitay": ["sverla-kkh", "sverla-tskh-srednie"],
  "sverla-tskh-srednie": ["sverla-tskh-dlinnye", "sverla-kkh", "sverla-tsentrovochnye"],
  "sverla-tskh-dlinnye": ["sverla-tskh-srednie", "sverla-kkh"],
  "sverla-tskh-levye": ["sverla-tskh-srednie", "metchiki-levye"],
  "sverla-tsentrovochnye": ["sverla-tskh-srednie", "sverla-kkh"],
  "sverla-tverdosplavnye": ["sverla-kkh-tverdosplavnye", "sverla-tskh-srednie"],
  "razvertki-zenkera-zenkovki": ["sverla-kkh", "sverla-tskh-srednie"],
  "frezy-kontsevye": ["frezy-diskovye", "frezy-tortsevye-i-drugoe"],
  "frezy-diskovye": ["frezy-kontsevye", "frezy-chervyachnye-dolbyaki-t-obr"],
  "frezy-chervyachnye-dolbyaki-t-obr": ["frezy-diskovye", "frezy-kontsevye"],
  "frezy-tortsevye-i-drugoe": ["frezy-kontsevye", "frezy-diskovye"],
};

const ARTICLE_LINKS = {
  drillForThread: { href: "/articles/diametr-sverdla-pid-rizbu.html", ua: "Діаметр свердла під різьбу: таблиця М2–М30", ru: "Диаметр сверла под резьбу: таблица М2–М30" },
  morse: { href: "/articles/konus-morze-rozmiry.html", ua: "Конус Морзе: таблиця розмірів КМ0–КМ6", ru: "Конус Морзе: таблица размеров КМ0–КМ6" },
  tapping: { href: "/articles/narizannya-rizby-mitchykom.html", ua: "Як нарізати різьбу мітчиком", ru: "Как нарезать резьбу метчиком" },
  steel: { href: "/articles/stal-r6m5-ta-r6m5k5.html", ua: "Р6М5 чи Р6М5К5: яку сталь вибрати", ru: "Р6М5 или Р6М5К5: какую сталь выбрать" },
  pick: { href: "/articles/yak-pidibraty-metalorizalnyi-instrument.html", ua: "Як підібрати металорізальний інструмент", ru: "Как подобрать металлорежущий инструмент" },
};

function categoryArticleLinks(slug) {
  if (slug.startsWith("metchiki") || slug === "plashki" || slug === "kalibry")
    return [ARTICLE_LINKS.drillForThread, ARTICLE_LINKS.tapping];
  if (slug.startsWith("sverla-kkh")) return [ARTICLE_LINKS.morse, ARTICLE_LINKS.steel];
  if (slug.startsWith("sverla")) return [ARTICLE_LINKS.drillForThread, ARTICLE_LINKS.steel];
  if (slug === "razvertki-zenkera-zenkovki") return [ARTICLE_LINKS.morse, ARTICLE_LINKS.pick];
  if (slug.startsWith("frezy")) return [ARTICLE_LINKS.steel, ARTICLE_LINKS.pick];
  return [ARTICLE_LINKS.pick];
}

function categorySeoTextHtml(category, stats, count, categoriesBySlug) {
  const kind = TOOL_KINDS[stats.kindId];
  const sizeUa = [];
  const sizeRu = [];
  if (stats.threadMin && stats.threadMax && stats.threadMin !== stats.threadMax) {
    sizeUa.push(`різьби від М${stats.threadMin} до М${stats.threadMax}`);
    sizeRu.push(`резьбы от М${stats.threadMin} до М${stats.threadMax}`);
  }
  if (stats.diaMin && stats.diaMax && stats.diaMin !== stats.diaMax) {
    sizeUa.push(`діаметри від ${stats.diaMin} до ${stats.diaMax} мм`);
    sizeRu.push(`диаметры от ${stats.diaMin} до ${stats.diaMax} мм`);
  }
  const posUa = ukPlural(count, "позиція", "позиції", "позицій");
  const posRu = ukPlural(count, "позиция", "позиции", "позиций");

  const partsUa = [`${category.ua} зі складу FLAKS у Харкові: ${count} ${posUa} для ${kind.purposeUa}.`];
  const partsRu = [`${category.ru} со склада FLAKS в Харькове: ${count} ${posRu} для ${kind.purposeRu}.`];
  if (sizeUa.length) {
    partsUa.push(`В асортименті ${sizeUa.join(", ")}.`);
    partsRu.push(`В ассортименте ${sizeRu.join(", ")}.`);
  }
  if (stats.materials.length) {
    partsUa.push(`Матеріали: ${stats.materials.join(", ")}.`);
    partsRu.push(`Материалы: ${stats.materials.join(", ")}.`);
  }
  if (stats.brands.length) {
    partsUa.push(`Серед виробників: ${stats.brands.join(", ")}.`);
    partsRu.push(`Среди производителей: ${stats.brands.join(", ")}.`);
  }
  partsUa.push(`Ціни від ${displayPrice(stats.minPrice)} грн без ПДВ, відправлення по всій Україні, опт і роздріб, замовлення від 2 000 грн.`);
  partsRu.push(`Цены от ${displayPrice(stats.minPrice)} грн без НДС, отправка по всей Украине, опт и розница, заказ от 2 000 грн.`);

  const related = (RELATED_CATEGORIES[category.slug] || [])
    .map((slug) => categoriesBySlug.get(slug))
    .filter(Boolean)
    .map((c) => `<a href="../catalog/${esc(c.slug)}.html" data-keep-lang>${bilingual(c.ua, c.ru)}</a>`);
  const articles = categoryArticleLinks(category.slug)
    .map((a) => `<a href="${esc(a.href)}" data-keep-lang>${bilingual(a.ua, a.ru)}</a>`);

  return `<section class="content-section seo-prose">
        <h2>${bilingual(`${category.ua} — асортимент і ціни`, `${category.ru} — ассортимент и цены`)}</h2>
        <p>${bilingual(partsUa.join(" "), partsRu.join(" "))}</p>
        <p class="seo-note">${bilingual("Дивіться також:", "Смотрите также:")} ${[...related, ...articles].join(" · ")}</p>
      </section>`;
}

function categoryFaq(category, stats, count) {
  const items = [
    {
      qUa: `Як купити: ${category.ua.toLowerCase()} зі складу FLAKS?`,
      qRu: `Как купить: ${category.ru.toLowerCase()} со склада FLAKS?`,
      aUa: `Додайте потрібні позиції в кошик на цій сторінці або надішліть список на tpolegat@gmail.com чи за телефоном +380 67 545 31 15. Підтвердимо наявність, ціну без ПДВ і строки відправлення. Мінімальне замовлення — 2 000 грн.`,
      aRu: `Добавьте нужные позиции в корзину на этой странице или отправьте список на tpolegat@gmail.com либо по телефону +380 67 545 31 15. Подтвердим наличие, цену без НДС и сроки отправки. Минимальный заказ — 2 000 грн.`,
    },
    {
      qUa: `Скільки коштує ${category.ua.toLowerCase()} в Україні?`,
      qRu: `Сколько стоит ${category.ru.toLowerCase()} в Украине?`,
      aUa: `У каталозі FLAKS ${count} ${ukPlural(count, "позиція", "позиції", "позицій")} цієї категорії, ціни від ${displayPrice(stats.minPrice)} грн без ПДВ. Вартість залежить від розміру, матеріалу та виробника — актуальні ціни в таблиці на цій сторінці (станом на ${contentLastmod}).`,
      aRu: `В каталоге FLAKS ${count} ${ukPlural(count, "позиция", "позиции", "позиций")} этой категории, цены от ${displayPrice(stats.minPrice)} грн без НДС. Стоимость зависит от размера, материала и производителя — актуальные цены в таблице на этой странице (на ${contentLastmod}).`,
    },
    {
      qUa: `Чи відправляєте інструмент по Україні?`,
      qRu: `Отправляете ли инструмент по Украине?`,
      aUa: `Так, FLAKS базується у Харкові та відправляє металорізальний інструмент по всій Україні. Надішліть заявку — уточнимо наявність, ціну і строки відправлення.`,
      aRu: `Да, FLAKS базируется в Харькове и отправляет металлорежущий инструмент по всей Украине. Отправьте заявку — уточним наличие, цену и сроки отправки.`,
    },
  ];
  const html = `<section class="content-section seo-faq">
        <h2>${bilingual("Часті питання", "Частые вопросы")}</h2>
        ${items
          .map(
            (item) => `<details><summary>${bilingual(item.qUa, item.qRu)}</summary><p>${bilingual(item.aUa, item.aRu)}</p></details>`,
          )
          .join("\n        ")}
      </section>`;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: inLang(item.qUa, item.qRu),
      acceptedAnswer: { "@type": "Answer", text: inLang(item.aUa, item.aRu) },
    })),
  };
  return { html, jsonLd };
}

// catalog/ used to be wiped here. It is pruned after generation instead, so
// unchanged pages keep their bytes and are not rewritten on every build.

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escText(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// ---------------------------------------------------------------------------
// Two language trees out of one build. Ukrainian keeps the existing URLs so
// nothing already indexed moves; Russian is served from the same paths under
// /ru/. Page bodies are assembled bilingually — every string is a pair of
// data-lang-content spans — so a single-language document is produced by
// keeping one span of each pair and unwrapping it. Span contents are escaped,
// hence never contain "<", which keeps these patterns simple and linear.
// ---------------------------------------------------------------------------
const LANGUAGES = ["uk", "ru"];
const langPrefix = (lang) => (lang === "ru" ? "/ru" : "");
const langDir = (lang) => (lang === "ru" ? path.join(root, "ru") : root);

// Set for the duration of one page's JSON-LD assembly, so structured data names
// its own language tree rather than always pointing at the Ukrainian one.
let jsonLdLang = "uk";
const absUrl = (pathname) => `${siteUrl}${langPrefix(jsonLdLang)}${pathname}`;
const inLang = (uk, ru) => (jsonLdLang === "ru" ? ru || uk : uk || ru);

function singleLanguage(html, lang) {
  const other = lang === "uk" ? "ru" : "uk";
  return html
    .replace(new RegExp(`<span data-lang-content="${other}"(?: hidden)?>[^<]*</span>`, "g"), "")
    .replace(new RegExp(`<span data-lang-content="${lang}"(?: hidden)?>([^<]*)</span>`, "g"), "$1");
}

function slugProduct(product) {
  return `${product.sku.toLowerCase()}.html`;
}

function price(value) {
  return Number(value).toFixed(2);
}

function cartAttrs(product) {
  return [
    "data-cart-add",
    `data-cart-sku="${esc(product.sku)}"`,
    `data-cart-name-ua="${esc(product.nameUa)}"`,
    `data-cart-name-ru="${esc(product.nameRu)}"`,
    `data-cart-price="${esc(product.price)}"`,
    `data-cart-stock="${esc(product.qty)}"`,
  ].join(" ");
}

function lastmod(value) {
  return String(value || contentLastmod).slice(0, 10);
}

function categoryPageHref(category, pageNumber) {
  return pageNumber === 1 ? `/catalog/${category.slug}.html` : `/catalog/${category.slug}-page-${pageNumber}.html`;
}

function pagination(category, currentPage, totalPages) {
  if (totalPages <= 1) return "";
  const links = [];
  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
    const href = `..${categoryPageHref(category, pageNumber)}`;
    const label = `${pageNumber}`;
    links.push(
      pageNumber === currentPage
        ? `<span aria-current="page">${label}</span>`
        : `<a href="${href}" data-keep-lang>${label}</a>`,
    );
  }
  return `<nav class="seo-pagination" aria-label="@@PAGINATION@@">
    <span><span data-lang-content="uk">Сторінка ${currentPage} з ${totalPages}</span><span data-lang-content="ru" hidden>Страница ${currentPage} из ${totalPages}</span></span>
    ${links.join("")}
  </nav>`;
}

// `pathname` is the language-independent path, e.g. "/catalog/plashki.html".
// Ukrainian keeps it as is; Russian is served from the same path under /ru.
function page(titleUk, descriptionUk, body, jsonLd, pathname, titleRu = titleUk, descriptionRu = descriptionUk, lang = "uk", og = {}) {
  // No blunt truncation here: fittingTitle picks a phrasing that fits, and when
  // a tool name alone is longer than that, cutting it mid-word would throw the
  // steel grade and the size out of the title while Google would have trimmed
  // the display anyway. audit-site.mjs reports what runs long.
  const title = lang === "ru" ? titleRu : titleUk;
  const description = lang === "ru" ? descriptionRu : descriptionUk;
  // vercel.json sets trailingSlash:false, so the Russian root is /ru, not /ru/.
  const pathFor = (target) => (target === "ru" ? `/ru${pathname === "/" ? "" : pathname}` : pathname);
  const canonicalUrl = `${siteUrl}${pathFor(lang)}`;
  // "/" sits at the tree root, "/catalog/x.html" one directory below it.
  const depth = pathname === "/" ? 0 : 1;
  const up = (levels) => (levels === 0 ? "./" : "../".repeat(levels));
  // Shared files (styles, assets, the hand-written pages) live at the site root,
  // so the Russian tree needs one extra level to climb out of /ru/.
  const shared = up(depth + (lang === "ru" ? 1 : 0));
  // Catalog, products and the home page exist in both trees. Root-absolute URLs
  // are used because "/ru" and "/ru/catalog" are directory indexes served
  // without a trailing slash: "../catalog" there resolved to the Ukrainian tree.
  const homeHref = lang === "ru" ? "/ru" : "/";
  const catalogHref = lang === "ru" ? "/ru/catalog" : "/catalog";
  const html = `<!doctype html>
<html lang="${lang}">
  <head>
    <!-- Google tag (gtag.js) — one cached file for every page. -->
    <script src="${shared}assets/ga.js" async></script>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="google-site-verification" content="ktStUU9o0Pp1VxKn6AknzUox_oK7NCcKQa6A4uee4-I" />
    <title>${escText(title)}</title>
    <meta name="description" content="${esc(description)}">
    <meta name="robots" content="index,follow,max-image-preview:large">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:type" content="${esc(og.type || "website")}">
    <meta property="og:site_name" content="FLAKS">
    <meta property="og:locale" content="${lang === "ru" ? "ru_UA" : "uk_UA"}">
    <meta property="og:url" content="${esc(canonicalUrl)}">
    <meta property="og:image" content="${esc(og.image || `${siteUrl}/assets/flaks-og.jpg`)}">
    ${og.image ? "" : `<meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    `}<meta property="og:image:alt" content="${esc(title)}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(title)}">
    <meta name="twitter:description" content="${esc(description)}">
    <meta name="twitter:image" content="${esc(og.image || `${siteUrl}/assets/flaks-og.jpg`)}">
    <link rel="canonical" href="${esc(canonicalUrl)}">
    <link rel="alternate" hreflang="uk" href="${esc(`${siteUrl}${pathFor("uk")}`)}">
    <link rel="alternate" hreflang="ru" href="${esc(`${siteUrl}${pathFor("ru")}`)}">
    <link rel="alternate" hreflang="x-default" href="${esc(`${siteUrl}${pathFor("uk")}`)}">
    <link rel="icon" type="image/png" href="${shared}assets/favicon-32.png">
    <link rel="stylesheet" href="${shared}styles.css">
    ${(Array.isArray(jsonLd) ? jsonLd : [jsonLd])
      .map((entry) => `<script type="application/ld+json">${JSON.stringify(entry).replaceAll("<", "\\u003c")}</script>`)
      .join("\n    ")}
  </head>
  <body data-title-uk="${esc(titleUk)}" data-title-ru="${esc(titleRu)}" data-description-uk="${esc(descriptionUk)}" data-description-ru="${esc(descriptionRu)}">
    <header class="topbar">
      <a class="brand" href="${homeHref}">
        <span class="brand-mark"><img src="${shared}assets/icon-192.png" alt=""></span>
        <span><strong>FLAKS</strong><small><span data-lang-content="uk">Металообробний інструмент</span><span data-lang-content="ru" hidden>Металлообрабатывающий инструмент</span></small></span>
      </a>
      <nav class="top-actions">
        <a class="contact-link" href="${catalogHref}"><span data-lang-content="uk">Каталог</span><span data-lang-content="ru" hidden>Каталог</span></a>
        <a class="contact-link" href="${shared}about.html" data-keep-lang><span data-lang-content="uk">Про компанію</span><span data-lang-content="ru" hidden>О компании</span></a>
        <a class="contact-link" href="${shared}delivery.html" data-keep-lang><span data-lang-content="uk">Доставка</span><span data-lang-content="ru" hidden>Доставка</span></a>
        <a class="contact-link" href="${shared}payment.html" data-keep-lang><span data-lang-content="uk">Оплата</span><span data-lang-content="ru" hidden>Оплата</span></a>
        <a class="contact-link" href="${shared}contacts.html" data-keep-lang><span data-lang-content="uk">Контакти</span><span data-lang-content="ru" hidden>Контакты</span></a>
        <a class="contact-link" href="${lang === "ru" ? "/ru" : ""}/articles" data-keep-lang><span data-lang-content="uk">Статті</span><span data-lang-content="ru" hidden>Статьи</span></a>
        <a class="contact-link" href="tel:+380675453115">+380 67 545 31 15</a>
        <a class="contact-link" href="mailto:tpolegat@gmail.com">tpolegat@gmail.com</a>
        <button class="cart-nav-button" type="button" data-cart-open><span data-lang-content="uk">Кошик</span><span data-lang-content="ru" hidden>Корзина</span><strong data-cart-count>0</strong></button>
        <div class="lang-switch" role="group" aria-label="${lang === "ru" ? "Язык" : "Мова"}">
          <a class="${lang === "uk" ? "active" : ""}" href="${esc(pathFor("uk"))}" hreflang="uk">UA</a>
          <a class="${lang === "ru" ? "active" : ""}" href="${esc(pathFor("ru"))}" hreflang="ru">RU</a>
        </div>
      </nav>
    </header>
    <main class="seo-page">
      ${body}
    </main>
    <footer class="footer">
      <strong>FLAKS</strong>
      <span><span data-lang-content="uk">Ціни в гривні без ПДВ</span><span data-lang-content="ru" hidden>Цены в гривне без НДС</span></span>
      <a href="${catalogHref}"><span data-lang-content="uk">Усі категорії</span><span data-lang-content="ru" hidden>Все категории</span></a>
      <a href="${shared}index.html${lang === "ru" ? "?lang=ru" : ""}#catalog"><span data-lang-content="uk">Пошук по каталогу</span><span data-lang-content="ru" hidden>Поиск по каталогу</span></a>
      <a href="${shared}delivery.html" data-keep-lang><span data-lang-content="uk">Доставка</span><span data-lang-content="ru" hidden>Доставка</span></a>
      <a href="${shared}payment.html" data-keep-lang><span data-lang-content="uk">Оплата</span><span data-lang-content="ru" hidden>Оплата</span></a>
      <a href="${shared}returns.html" data-keep-lang><span data-lang-content="uk">Повернення</span><span data-lang-content="ru" hidden>Возврат</span></a>
      <a href="${shared}contacts.html" data-keep-lang><span data-lang-content="uk">Контакти</span><span data-lang-content="ru" hidden>Контакты</span></a>
      <a href="${shared}privacy.html" data-keep-lang><span data-lang-content="uk">Конфіденційність</span><span data-lang-content="ru" hidden>Конфиденциальность</span></a>
      <span>+380 67 545 31 15 · tpolegat@gmail.com</span>
    </footer>
    <script src="${shared}assets/lang-boot.js"></script>
    <script src="${shared}assets/cart.js"></script>
    <script src="${shared}assets/motion.js"></script>
  </body>
</html>`;
  // Landmark names are built into bodies that are assembled once for both
  // languages, so they are resolved here, where the page language is known.
  const localized = html
    .replaceAll("@@BREADCRUMB@@", lang === "ru" ? "Навигационная цепочка" : "Навігаційний ланцюжок")
    .replaceAll("@@PAGINATION@@", lang === "ru" ? "Страницы каталога" : "Сторінки каталогу");
  const links = lang === "ru"
    ? localized.replaceAll('href="/articles/', 'href="/ru/articles/')
    : localized;
  return singleLanguage(links, lang);
}

function productJsonLd(product, specs) {
  // Reuse the localized table. Brand, material, category and stock have dedicated fields.
  const properties = buildSpecRows(product, specs)
    .filter(row => !["Категорія", "Виробник", "Матеріал", "Стан", "Код товару", "Наявність"].includes(row.labelUa))
    .map(row => ({
      "@type": "PropertyValue",
      name: inLang(row.labelUa, row.labelRu),
      value: inLang(row.valueUa, row.valueRu),
    }));
  const material = specs.materials.map((m) => m.code).join(" / ");
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: inLang(product.nameUa, product.nameRu),
    alternateName: inLang(product.nameRu, product.nameUa),
    sku: product.sku,
    ...(specs.brand ? { brand: { "@type": "Brand", name: specs.brand } } : {}),
    additionalProperty: properties,
    ...(material ? { material } : {}),
    category: inLang(product.categoryUa, product.categoryRu),
    image: merchantImageUrl(product),
    description: buildDescription(product, specs, jsonLdLang === "ru" ? "ru" : "ua"),
    url: absUrl(`/products/${slugProduct(product)}`),
    offers: {
      "@type": "Offer",
      priceCurrency: "UAH",
      inventoryLevel: { "@type": "QuantitativeValue", value: Number(product.qty), unitCode: "H87" },
      price: price(product.price),
      priceValidUntil,
      itemCondition: specs.condition === "used" ? "https://schema.org/UsedCondition" : "https://schema.org/NewCondition",
      availability: product.qty > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
      url: absUrl(`/products/${slugProduct(product)}`),
      seller: { "@type": "Organization", name: "FLAKS", telephone: "+380675453115", email: "tpolegat@gmail.com" },
    },
  };
}

function breadcrumbJsonLd(product) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "FLAKS", item: absUrl("/") },
      { "@type": "ListItem", position: 2, name: "Каталог", item: absUrl("/catalog") },
      {
        "@type": "ListItem",
        position: 3,
        name: inLang(product.categoryUa, product.categoryRu),
        item: absUrl(`/catalog/${product.categorySlug}.html`),
      },
      ...(sectionBySku.get(product.sku)
        ? [
            {
              "@type": "ListItem",
              position: 4,
              name: inLang(sectionBySku.get(product.sku).ua, sectionBySku.get(product.sku).ru),
              item: absUrl(`/catalog/${sectionBySku.get(product.sku).slug}.html`),
            },
          ]
        : []),
      {
        "@type": "ListItem",
        position: sectionBySku.has(product.sku) ? 5 : 4,
        name: inLang(product.nameUa, product.nameRu),
        item: absUrl(`/products/${slugProduct(product)}`),
      },
    ],
  };
}

function categoryJsonLd(category, products) {
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: `${inLang(category.ua, category.ru)} | FLAKS`,
    description: inLang(
      `Категорія FLAKS: ${category.ua}. Ціни в гривні без ПДВ, наявність зі складу.`,
      `Категория FLAKS: ${category.ru}. Цены в гривне без НДС, наличие со склада.`,
    ),
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: products.length,
      itemListElement: products.slice(0, 100).map((product, index) => ({
        "@type": "ListItem",
        position: index + 1,
        url: absUrl(`/products/${slugProduct(product)}`),
        name: inLang(product.nameUa, product.nameRu),
      })),
    },
  };
}

const pageUrls = [
  { loc: `${siteUrl}/`, priority: "1.0" },
  { loc: `${siteUrl}/catalog`, priority: "0.95" },
  { loc: `${siteUrl}/ru`, priority: "0.9" },
  { loc: `${siteUrl}/ru/catalog`, priority: "0.9" },
  { loc: `${siteUrl}/about.html`, priority: "0.9" },
  { loc: `${siteUrl}/delivery.html`, priority: "0.7" },
  { loc: `${siteUrl}/payment.html`, priority: "0.6" },
  { loc: `${siteUrl}/returns.html`, priority: "0.5" },
  { loc: `${siteUrl}/contacts.html`, priority: "0.7" },
  { loc: `${siteUrl}/privacy.html`, priority: "0.3" },
  { loc: `${siteUrl}/articles`, priority: "0.8" },
  { loc: `${siteUrl}/articles/yak-pidibraty-metalorizalnyi-instrument.html`, priority: "0.7" },
  { loc: `${siteUrl}/articles/narizannya-rizby-mitchykom.html`, priority: "0.7" },
  { loc: `${siteUrl}/articles/stal-r6m5-ta-r6m5k5.html`, priority: "0.7" },
  { loc: `${siteUrl}/articles/diametr-sverdla-pid-rizbu.html`, priority: "0.7" },
  { loc: `${siteUrl}/articles/konus-morze-rozmiry.html`, priority: "0.7" },
  { loc: `${siteUrl}/articles/zenkivka-90-pid-potainyi-hvynt.html`, priority: "0.7", lastmod: "2026-12-10" },
  { loc: `${siteUrl}/articles/yak-narizaty-zovnishniu-rizbu-plashkoiu.html`, priority: "0.7", lastmod: "2026-12-10" },
  { loc: `${siteUrl}/articles/rozghortka-otvir-pid-dopusk.html`, priority: "0.7", lastmod: "2026-12-20" },
  { loc: `${siteUrl}/articles/diskova-freza-shyryna-paza.html`, priority: "0.7", lastmod: "2026-12-20" },
];
for (const url of buildSelections(root, siteUrl, data.products)) {
  pageUrls.push({ loc: url, priority: "0.8", lastmod: [data.generatedAt?.slice(0,10), "2026-12-21"].filter(Boolean).sort().at(-1) });
}
for (const page of pageUrls.filter(p => p.loc.startsWith(siteUrl + "/articles"))) {
  page.lastmod = "2026-12-21";
  pageUrls.push({ ...page, loc: page.loc.replace(siteUrl, siteUrl + "/ru") });
}
const categoryUrls = [];
const productUrls = [];
const categoryPageWrites = [];
// Summary rows for the /catalog hub page, filled while category pages are generated.
const categorySummaries = [];

const categoriesBySlug = new Map(data.categories.map((item) => [item.slug, item]));

// ---------------------------------------------------------------------------
// Sections — the layer between a category and a product. They come from the
// price list itself (sectionRu / sectionUa), so nothing is invented here: the
// 21 categories are too coarse to land on for a query like "мітчики гайкові".
// ---------------------------------------------------------------------------

// Same scheme as Slugify in build-site.ps1, so a section slug reads like the
// category slug it hangs under.
const SLUG_TRANSLITERATION = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", ё: "e", є: "ye",
  ж: "zh", з: "z", и: "i", і: "i", ї: "yi", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh",
  ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

function slugify(text) {
  let out = "";
  for (const char of String(text ?? "").toLowerCase()) {
    if (char in SLUG_TRANSLITERATION) out += SLUG_TRANSLITERATION[char];
    else if (/[a-z0-9]/.test(char)) out += char;
    else out += "-";
  }
  return out.replace(/-+/g, "-").replace(/^-|-$/g, "");
}

// Section headings run to whole sentences in the price list; past this the slug
// stops carrying meaning, so cut it back to a word boundary.
const SECTION_SLUG_MAX = 60;
function trimSlug(slug) {
  if (slug.length <= SECTION_SLUG_MAX) return slug;
  const cut = slug.slice(0, SECTION_SLUG_MAX);
  const boundary = cut.lastIndexOf("-");
  return (boundary > 20 ? cut.slice(0, boundary) : cut).replace(/-+$/, "");
}

// A section earns a page only when it is worth landing on...
const SECTION_MIN_PRODUCTS = 20;
// ...and when it is not the category under another name. A section holding
// nearly the whole category would publish a near-copy of the category page and
// split the signal between the two.
const SECTION_MAX_SHARE = 0.85;

// One heading in the price list is a note rather than a name ("полированные").
// The replacement says what the products under it actually are — all 53 are
// polished taper-shank end mills.
const SECTION_LABEL_OVERRIDES = {
  "поліровані": { ua: "Фрези кінцеві к/х поліровані", ru: "Фрезы концевые к/х полированные" },
};

function capitalizeFirst(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Catalog file names already spoken for. Section and facet pages share the
// catalog/ directory with category pages, so a generated slug has to be checked
// against it: "sverla-kkh" plus a section slugged "kitay" would land on the
// existing "sverla-kkh-kitay" category.
const reservedCatalogNames = new Set(["index.html"]);

const sectionsByCategory = new Map();
{
  const reserved = reservedCatalogNames;
  for (const category of data.categories) {
    const count = data.products.filter((product) => product.categorySlug === category.slug).length;
    reserved.add(`${category.slug}.html`);
    for (let n = 2; n <= Math.ceil(count / categoryPageSize); n++) reserved.add(`${category.slug}-page-${n}.html`);
  }

  for (const category of data.categories) {
    const products = data.products.filter((product) => product.categorySlug === category.slug);
    const groups = new Map();
    for (const product of products) {
      const key = product.sectionUa || "";
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(product);
    }

    const sections = [];
    for (const [name, items] of groups) {
      if (items.length < SECTION_MIN_PRODUCTS) continue;
      if (items.length / products.length >= SECTION_MAX_SHARE) continue;
      const override = SECTION_LABEL_OVERRIDES[name];
      const nameRu = items[0].sectionRu || name;
      const base = `${category.slug}-${trimSlug(slugify(nameRu))}`;
      let slug = base;
      for (let n = 2; reserved.has(`${slug}.html`); n++) slug = `${base}-${n}`;
      reserved.add(`${slug}.html`);
      for (let n = 2; n <= Math.ceil(items.length / categoryPageSize); n++) reserved.add(`${slug}-page-${n}.html`);
      sections.push({
        slug,
        ua: override ? override.ua : capitalizeFirst(name),
        ru: override ? override.ru : capitalizeFirst(nameRu),
        category,
        products: items,
      });
    }
    // Biggest first: the list is a menu, and the deepest shelf is the likeliest
    // destination. Map insertion order would follow the price list instead.
    sections.sort((a, b) => b.products.length - a.products.length);
    if (sections.length) sectionsByCategory.set(category.slug, sections);
  }
}

// Reverse index, so a product page can link up to the section it belongs to.
const sectionBySku = new Map();
for (const sections of sectionsByCategory.values()) {
  for (const section of sections) {
    for (const product of section.products) sectionBySku.set(product.sku, section);
  }
}

// ---------------------------------------------------------------------------
// Thread facets — a cut across a category by one spec instead of by the price
// list's own grouping. Someone at a machine searches "мітчик М27", and the
// category page holding 1566 taps from М1 to М52 is not an answer to that.
//
// Only threading tools reach this point with a metric thread: seo-spec.mjs no
// longer reads the "М" of a gear cutter's module as one.
// ---------------------------------------------------------------------------
const FACET_MIN_PRODUCTS = 20;
// The gear-cutting category is a tenth the size of the tap categories, so the
// same absolute cut-off would leave it with next to nothing. Ten hobbing
// cutters of one module is still a real answer to "фреза червячная модуль 3",
// which is a precise query and not a browsing one.
const MODULE_FACET_MIN_PRODUCTS = 10;

const FACET_KINDS = {
  thread: {
    eyebrowUa: "Розмір різьби", eyebrowRu: "Размер резьбы",
    listUa: "Розміри різьби", listRu: "Размеры резьбы",
    withUa: "з різьбою", withRu: "с резьбой",
  },
  module: {
    eyebrowUa: "Модуль зачеплення", eyebrowRu: "Модуль зацепления",
    listUa: "Модулі", listRu: "Модули",
    withUa: "з модулем", withRu: "с модулем",
  },
};

const facetsByCategory = new Map();
{
  for (const category of data.categories) {
    const threads = new Map();
    const modules = new Map();
    for (const product of data.products) {
      if (product.categorySlug !== category.slug) continue;
      const specs = specsBySku.get(product.sku);
      if (specs.threadKind === "metric" && specs.thread) {
        // М24, М24×1.5 and М24×2 are one shelf. The buyer looks for the diameter
        // first and picks the pitch out of the table once he is on the page;
        // splitting by pitch would scatter this into dozens of thin pages.
        const nominal = `М${specs.thread.slice(1).split("×")[0]}`;
        if (!threads.has(nominal)) threads.set(nominal, []);
        threads.get(nominal).push(product);
      } else if (specs.gearModule) {
        if (!modules.has(specs.gearModule)) modules.set(specs.gearModule, []);
        modules.get(specs.gearModule).push(product);
      }
    }

    const facets = [];
    const add = (kind, value, items, minProducts) => {
      if (items.length < minProducts) return;
      const isThread = kind === "thread";
      const suffix = isThread ? value : `модуль ${value}`;
      const base = `${category.slug}-${isThread ? slugify(value) : `modul-${slugify(value)}`}`;
      let slug = base;
      for (let n = 2; reservedCatalogNames.has(`${slug}.html`); n++) slug = `${base}-${n}`;
      reservedCatalogNames.add(`${slug}.html`);
      for (let n = 2; n <= Math.ceil(items.length / categoryPageSize); n++) {
        reservedCatalogNames.add(`${slug}-page-${n}.html`);
      }
      facets.push({
        kind,
        slug,
        suffix,
        // Short form for the size list and the breadcrumb leaf.
        short: isThread ? value : `m ${value}`,
        sortKey: parseFloat(isThread ? value.slice(1) : value),
        // The category name stays in the heading: seven tap categories carry an
        // М27, and "Мітчики М27" seven times over would have them compete with
        // each other for the same query.
        ua: `${category.ua} ${suffix}`,
        ru: `${category.ru} ${suffix}`,
        category,
        products: items,
      });
    };
    for (const [value, items] of threads) add("thread", value, items, FACET_MIN_PRODUCTS);
    for (const [value, items] of modules) add("module", value, items, MODULE_FACET_MIN_PRODUCTS);
    // Ascending reads like a size chart, which is what it is.
    facets.sort((a, b) => a.sortKey - b.sortKey);
    if (facets.length) facetsByCategory.set(category.slug, facets);
  }
}

const facetBySku = new Map();
for (const facets of facetsByCategory.values()) {
  for (const facet of facets) {
    for (const product of facet.products) facetBySku.set(product.sku, facet);
  }
}

// Links from a category page down to its thread sizes, and across from one
// facet page to its neighbours. `current` is left unlinked when given.
function facetLinksHtml(categorySlug, current = null) {
  const facets = facetsByCategory.get(categorySlug) || [];
  if (!facets.length) return "";
  // A category carries one kind of facet or the other: taps have threads, gear
  // cutters have modules.
  const kind = FACET_KINDS[facets[0].kind];
  const items = facets
    .map((facet) => {
      const label = esc(facet.short);
      const count = `<small>${facet.products.length}</small>`;
      return facet.slug === current
        ? `<li><span aria-current="page">${label}</span> ${count}</li>`
        : `<li><a href="../catalog/${esc(facet.slug)}.html" data-keep-lang>${label}</a> ${count}</li>`;
    })
    .join("");
  return `<section class="content-section seo-facets">
        <h2>${bilingual(kind.listUa, kind.listRu)}</h2>
        <ul class="facet-links">${items}</ul>
      </section>`;
}

function productRowsHtml(products) {
  return products
    .map((product) => `<tr>
        <td><a href="../products/${slugProduct(product)}"><span data-lang-content="uk">${esc(product.nameUa)}</span><span data-lang-content="ru" hidden>${esc(product.nameRu)}</span></a><small>${esc(product.sku)}</small></td>
        <td>${esc(product.sku)}</td>
        <td>${esc(product.qty)}</td>
        <td>${esc(product.price)} UAH</td>
        <td><button class="cart-add-button" type="button" ${cartAttrs(product)}></button></td>
      </tr>`)
    .join("");
}

// The table header is identical on category and section pages.
function productTableHeadHtml() {
  return `<thead><tr><th><span data-lang-content="uk">Найменування</span><span data-lang-content="ru" hidden>Наименование</span></th><th>Код</th><th><span data-lang-content="uk">К-сть</span><span data-lang-content="ru" hidden>Кол-во</span></th><th><span data-lang-content="uk">Ціна без ПДВ</span><span data-lang-content="ru" hidden>Цена без НДС</span></th><th><span data-lang-content="uk">Кошик</span><span data-lang-content="ru" hidden>Корзина</span></th></tr></thead>`;
}

// Links from a category page down to its sections, and from a section page
// across to its siblings. `current` is left unlinked when given.
function sectionLinksHtml(categorySlug, current = null) {
  const sections = sectionsByCategory.get(categorySlug) || [];
  if (sections.length < 1) return "";
  const items = sections
    .map((section) => {
      const label = bilingual(section.ua, section.ru);
      const count = `<small>${section.products.length}</small>`;
      return section.slug === current
        ? `<li><span aria-current="page">${label}</span> ${count}</li>`
        : `<li><a href="../catalog/${esc(section.slug)}.html" data-keep-lang>${label}</a> ${count}</li>`;
    })
    .join("");
  return `<section class="content-section seo-sections">
        <h2>${bilingual("Розділи категорії", "Разделы категории")}</h2>
        <ul class="section-links">${items}</ul>
      </section>`;
}

for (const category of data.categories.filter((item) => item.count > 0)) {
  const products = data.products.filter((product) => product.categorySlug === category.slug);
  const totalPages = Math.max(1, Math.ceil(products.length / categoryPageSize));
  const stats = categoryStats(products);
  const categoryLastmod = products.reduce((date, product) => {
    const productDate = lastmod(product.updatedAt);
    return productDate > date ? productDate : date;
  }, contentLastmod);
  categorySummaries.push({ category, count: products.length, minPrice: stats.minPrice, lastmod: categoryLastmod });

  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
    const pageProducts = products.slice((pageNumber - 1) * categoryPageSize, pageNumber * categoryPageSize);
    const rows = productRowsHtml(pageProducts);
    const rangeStart = (pageNumber - 1) * categoryPageSize + 1;
    const rangeEnd = Math.min(pageNumber * categoryPageSize, products.length);
    const pageSuffixUk = pageNumber > 1 ? `, сторінка ${pageNumber}` : "";
    const pageSuffixRu = pageNumber > 1 ? `, страница ${pageNumber}` : "";

    const isFirstPage = pageNumber === 1;
    // Page 2 and beyond are not landing targets, so they drop the commercial
    // wording and stay inside the length a search result actually shows.
    const title = isFirstPage
      ? fittingTitle([
          `${category.ua} — купити в Україні, ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
          `${category.ua} — ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
          `${category.ua} — купити | FLAKS`,
          `${category.ua} | FLAKS`,
        ])
      : `${category.ua}${pageSuffixUk} | FLAKS`;
    const titleRu = isFirstPage
      ? fittingTitle([
          `${category.ru} купить в Украине, цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
          `${category.ru} — цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
          `${category.ru} — купить | FLAKS`,
          `${category.ru} | FLAKS`,
        ])
      : `${category.ru}${pageSuffixRu} | FLAKS`;
    const description = isFirstPage
      ? `${category.ua}: ${products.length} ${ukPlural(products.length, "позиція", "позиції", "позицій")} зі складу у Харкові, ціна від ${displayPrice(stats.minPrice)} грн без ПДВ. Відправлення по всій Україні, опт і роздріб.`
      : `${category.ua}: позиції ${rangeStart}-${rangeEnd} із ${products.length} зі складу. Ціни в гривні без ПДВ, заявки через email або телефон.`;
    const descriptionRu = isFirstPage
      ? `${category.ru}: ${products.length} ${ukPlural(products.length, "позиция", "позиции", "позиций")} со склада в Харькове, цена от ${displayPrice(stats.minPrice)} грн без НДС. Отправка по всей Украине, опт и розница.`
      : `${category.ru}: позиции ${rangeStart}-${rangeEnd} из ${products.length} со склада. Цены в гривне без НДС, заявки через email или телефон.`;
    const faq = isFirstPage ? categoryFaq(category, stats, products.length) : null;
    const body = `${categoryBreadcrumbHtml(category, pageNumber)}
      <section class="seo-hero">
        <p class="eyebrow"><span data-lang-content="uk">Категорія інструменту</span><span data-lang-content="ru" hidden>Категория инструмента</span></p>
        <h1><span data-lang-content="uk">${esc(category.ua)}</span><span data-lang-content="ru" hidden>${esc(category.ru)}</span></h1>
        <p><span data-lang-content="uk">${esc(description)}</span><span data-lang-content="ru" hidden>${esc(descriptionRu)}</span></p>
      </section>
      ${pagination(category, pageNumber, totalPages)}
      <section class="seo-table-wrap">
        <p class="seo-note"><span data-lang-content="uk">Показано позиції ${rangeStart}-${rangeEnd} із ${products.length}. Для точного підбору використовуйте пошук за назвою, кодом, діаметром ф / Ø та розміром.</span><span data-lang-content="ru" hidden>Показаны позиции ${rangeStart}-${rangeEnd} из ${products.length}. Для точного подбора используйте поиск по названию, коду, диаметру ф / Ø и размеру.</span></p>
        <table>
          ${productTableHeadHtml()}
          <tbody>${rows}</tbody>
        </table>
      </section>
      ${pagination(category, pageNumber, totalPages)}
      ${isFirstPage ? sectionLinksHtml(category.slug) : ""}
      ${isFirstPage ? facetLinksHtml(category.slug) : ""}
      ${isFirstPage ? categorySeoTextHtml(category, stats, products.length, categoriesBySlug) : ""}
      ${faq ? faq.html : ""}`;

    const href = categoryPageHref(category, pageNumber);
    const fileName = pageNumber === 1 ? `${category.slug}.html` : `${category.slug}-page-${pageNumber}.html`;

    // The body is assembled once, bilingually; page() keeps the active language.
    for (const lang of LANGUAGES) {
      jsonLdLang = lang;
      const structured = [categoryJsonLd(category, pageProducts), categoryBreadcrumbJsonLd(category, pageNumber)];
      if (faq) structured.push(categoryFaq(category, stats, products.length).jsonLd);
      categoryPageWrites.push({
        lang,
        fileName,
        html: page(title, description, body, structured, href, titleRu, descriptionRu, lang),
      });
      categoryUrls.push({
        loc: `${siteUrl}${langPrefix(lang)}${href}`,
        priority: pageNumber === 1 ? "0.8" : "0.55",
        lastmod: categoryLastmod,
      });
    }
  }
}
jsonLdLang = "uk";

await writeBatched(
  categoryPageWrites,
  ({ lang, fileName, html }) => writeIfChanged(path.join(langDir(lang), "catalog", fileName), html),
  50,
);

// ---------------------------------------------------------------------------
// Section pages — one level below a category, flat inside catalog/ because
// page() assumes a depth of one directory throughout.
// ---------------------------------------------------------------------------
const sectionPageWrites = [];

function sectionBreadcrumbHtml(section, pageNumber) {
  const self =
    pageNumber > 1
      ? `<a href="../catalog/${esc(section.slug)}.html" data-keep-lang>${bilingual(section.ua, section.ru)}</a>
      <span aria-hidden="true">›</span>
      <span aria-current="page">${bilingual(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`)}</span>`
      : `<span aria-current="page">${bilingual(section.ua, section.ru)}</span>`;
  return `<nav class="seo-breadcrumb" aria-label="@@BREADCRUMB@@">
      <a href="../index.html" data-keep-lang>${bilingual("Головна", "Главная")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog" data-keep-lang>${bilingual("Каталог", "Каталог")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog/${esc(section.category.slug)}.html" data-keep-lang>${bilingual(section.category.ua, section.category.ru)}</a>
      <span aria-hidden="true">›</span>
      ${self}
    </nav>`;
}

function sectionBreadcrumbJsonLd(section, pageNumber) {
  const items = [
    { "@type": "ListItem", position: 1, name: "FLAKS", item: absUrl("/") },
    { "@type": "ListItem", position: 2, name: "Каталог", item: absUrl("/catalog") },
    {
      "@type": "ListItem",
      position: 3,
      name: inLang(section.category.ua, section.category.ru),
      item: absUrl(`/catalog/${section.category.slug}.html`),
    },
    { "@type": "ListItem", position: 4, name: inLang(section.ua, section.ru), item: absUrl(`/catalog/${section.slug}.html`) },
  ];
  if (pageNumber > 1) {
    items.push({
      "@type": "ListItem",
      position: 5,
      name: inLang(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`),
      item: absUrl(categoryPageHref(section, pageNumber)),
    });
  }
  return { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items };
}

function sectionSeoTextHtml(section, stats, count) {
  const kind = TOOL_KINDS[stats.kindId];
  const sizeUa = [];
  const sizeRu = [];
  if (stats.threadMin && stats.threadMax && stats.threadMin !== stats.threadMax) {
    sizeUa.push(`різьби від М${stats.threadMin} до М${stats.threadMax}`);
    sizeRu.push(`резьбы от М${stats.threadMin} до М${stats.threadMax}`);
  }
  if (stats.diaMin && stats.diaMax && stats.diaMin !== stats.diaMax) {
    sizeUa.push(`діаметри від ${stats.diaMin} до ${stats.diaMax} мм`);
    sizeRu.push(`диаметры от ${stats.diaMin} до ${stats.diaMax} мм`);
  }
  const partsUa = [`${section.ua} зі складу FLAKS у Харкові: ${count} ${ukPlural(count, "позиція", "позиції", "позицій")} для ${kind.purposeUa}.`];
  const partsRu = [`${section.ru} со склада FLAKS в Харькове: ${count} ${ukPlural(count, "позиция", "позиции", "позиций")} для ${kind.purposeRu}.`];
  if (sizeUa.length) {
    partsUa.push(`В асортименті ${sizeUa.join(", ")}.`);
    partsRu.push(`В ассортименте ${sizeRu.join(", ")}.`);
  }
  if (stats.materials.length) {
    partsUa.push(`Матеріали: ${stats.materials.join(", ")}.`);
    partsRu.push(`Материалы: ${stats.materials.join(", ")}.`);
  }
  if (stats.brands.length) {
    partsUa.push(`Серед виробників: ${stats.brands.join(", ")}.`);
    partsRu.push(`Среди производителей: ${stats.brands.join(", ")}.`);
  }
  partsUa.push(`Ціни від ${displayPrice(stats.minPrice)} грн без ПДВ, відправлення по всій Україні, опт і роздріб, замовлення від 2 000 грн.`);
  partsRu.push(`Цены от ${displayPrice(stats.minPrice)} грн без НДС, отправка по всей Украине, опт и розница, заказ от 2 000 грн.`);

  const links = [
    `<a href="../catalog/${esc(section.category.slug)}.html" data-keep-lang>${bilingual(
      `Уся категорія «${section.category.ua}»`,
      `Вся категория «${section.category.ru}»`,
    )}</a>`,
    ...categoryArticleLinks(section.category.slug).map(
      (article) => `<a href="${esc(article.href)}" data-keep-lang>${bilingual(article.ua, article.ru)}</a>`,
    ),
  ];

  return `<section class="content-section seo-prose">
        <h2>${bilingual(`${section.ua} — асортимент і ціни`, `${section.ru} — ассортимент и цены`)}</h2>
        <p>${bilingual(partsUa.join(" "), partsRu.join(" "))}</p>
        <p class="seo-note">${bilingual("Дивіться також:", "Смотрите также:")} ${links.join(" · ")}</p>
      </section>`;
}

for (const sections of sectionsByCategory.values()) {
  for (const section of sections) {
    const products = section.products;
    const totalPages = Math.max(1, Math.ceil(products.length / categoryPageSize));
    const stats = categoryStats(products);
    const sectionLastmod = products.reduce((date, product) => {
      const productDate = lastmod(product.updatedAt);
      return productDate > date ? productDate : date;
    }, contentLastmod);

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const pageProducts = products.slice((pageNumber - 1) * categoryPageSize, pageNumber * categoryPageSize);
      const rangeStart = (pageNumber - 1) * categoryPageSize + 1;
      const rangeEnd = Math.min(pageNumber * categoryPageSize, products.length);
      const isFirstPage = pageNumber === 1;

      const title = isFirstPage
        ? fittingTitle([
            `${section.ua} — купити в Україні, ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${section.ua} — ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${section.ua} — купити | FLAKS`,
            `${section.ua} | FLAKS`,
          ])
        : `${section.ua}, сторінка ${pageNumber} | FLAKS`;
      const titleRu = isFirstPage
        ? fittingTitle([
            `${section.ru} купить в Украине, цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${section.ru} — цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${section.ru} — купить | FLAKS`,
            `${section.ru} | FLAKS`,
          ])
        : `${section.ru}, страница ${pageNumber} | FLAKS`;
      const description = isFirstPage
        ? `${section.ua}: ${products.length} ${ukPlural(products.length, "позиція", "позиції", "позицій")} зі складу у Харкові, ціна від ${displayPrice(stats.minPrice)} грн без ПДВ. Розділ категорії «${section.category.ua}», відправлення по всій Україні.`
        : `${section.ua}: позиції ${rangeStart}-${rangeEnd} із ${products.length} зі складу. Ціни в гривні без ПДВ, заявки через email або телефон.`;
      const descriptionRu = isFirstPage
        ? `${section.ru}: ${products.length} ${ukPlural(products.length, "позиция", "позиции", "позиций")} со склада в Харькове, цена от ${displayPrice(stats.minPrice)} грн без НДС. Раздел категории «${section.category.ru}», отправка по всей Украине.`
        : `${section.ru}: позиции ${rangeStart}-${rangeEnd} из ${products.length} со склада. Цены в гривне без НДС, заявки через email или телефон.`;

      const body = `${sectionBreadcrumbHtml(section, pageNumber)}
      <section class="seo-hero">
        <p class="eyebrow">${bilingual("Розділ каталогу", "Раздел каталога")}</p>
        <h1>${bilingual(section.ua, section.ru)}</h1>
        <p>${bilingual(description, descriptionRu)}</p>
      </section>
      ${pagination(section, pageNumber, totalPages)}
      <section class="seo-table-wrap">
        <p class="seo-note">${bilingual(
          `Показано позиції ${rangeStart}-${rangeEnd} із ${products.length}. Для точного підбору використовуйте пошук за назвою, кодом, діаметром ф / Ø та розміром.`,
          `Показаны позиции ${rangeStart}-${rangeEnd} из ${products.length}. Для точного подбора используйте поиск по названию, коду, диаметру ф / Ø и размеру.`,
        )}</p>
        <table>
          ${productTableHeadHtml()}
          <tbody>${productRowsHtml(pageProducts)}</tbody>
        </table>
      </section>
      ${pagination(section, pageNumber, totalPages)}
      ${isFirstPage ? sectionLinksHtml(section.category.slug, section.slug) : ""}
      ${isFirstPage ? sectionSeoTextHtml(section, stats, products.length) : ""}`;

      const href = categoryPageHref(section, pageNumber);
      const fileName = pageNumber === 1 ? `${section.slug}.html` : `${section.slug}-page-${pageNumber}.html`;

      for (const lang of LANGUAGES) {
        jsonLdLang = lang;
        const structured = [
          {
            "@context": "https://schema.org",
            "@type": "CollectionPage",
            name: `${inLang(section.ua, section.ru)} | FLAKS`,
            description: inLang(
              `Розділ каталогу FLAKS: ${section.ua}. Ціни в гривні без ПДВ, наявність зі складу.`,
              `Раздел каталога FLAKS: ${section.ru}. Цены в гривне без НДС, наличие со склада.`,
            ),
            url: absUrl(href),
            isPartOf: absUrl(`/catalog/${section.category.slug}.html`),
            mainEntity: {
              "@type": "ItemList",
              numberOfItems: pageProducts.length,
              itemListElement: pageProducts.slice(0, 100).map((product, index) => ({
                "@type": "ListItem",
                position: index + 1,
                url: absUrl(`/products/${slugProduct(product)}`),
                name: inLang(product.nameUa, product.nameRu),
              })),
            },
          },
          sectionBreadcrumbJsonLd(section, pageNumber),
        ];
        sectionPageWrites.push({
          lang,
          fileName,
          html: page(title, description, body, structured, href, titleRu, descriptionRu, lang),
        });
        categoryUrls.push({
          loc: `${siteUrl}${langPrefix(lang)}${href}`,
          priority: pageNumber === 1 ? "0.7" : "0.5",
          lastmod: sectionLastmod,
        });
      }
    }
  }
}
jsonLdLang = "uk";

await writeBatched(
  sectionPageWrites,
  ({ lang, fileName, html }) => writeIfChanged(path.join(langDir(lang), "catalog", fileName), html),
  50,
);

// ---------------------------------------------------------------------------
// Thread facet pages.
// ---------------------------------------------------------------------------
const facetPageWrites = [];

function facetBreadcrumbHtml(facet, pageNumber) {
  const self =
    pageNumber > 1
      ? `<a href="../catalog/${esc(facet.slug)}.html" data-keep-lang>${esc(facet.short)}</a>
      <span aria-hidden="true">›</span>
      <span aria-current="page">${bilingual(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`)}</span>`
      : `<span aria-current="page">${esc(facet.short)}</span>`;
  return `<nav class="seo-breadcrumb" aria-label="@@BREADCRUMB@@">
      <a href="../index.html" data-keep-lang>${bilingual("Головна", "Главная")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog" data-keep-lang>${bilingual("Каталог", "Каталог")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog/${esc(facet.category.slug)}.html" data-keep-lang>${bilingual(facet.category.ua, facet.category.ru)}</a>
      <span aria-hidden="true">›</span>
      ${self}
    </nav>`;
}

function facetBreadcrumbJsonLd(facet, pageNumber) {
  const items = [
    { "@type": "ListItem", position: 1, name: "FLAKS", item: absUrl("/") },
    { "@type": "ListItem", position: 2, name: "Каталог", item: absUrl("/catalog") },
    {
      "@type": "ListItem",
      position: 3,
      name: inLang(facet.category.ua, facet.category.ru),
      item: absUrl(`/catalog/${facet.category.slug}.html`),
    },
    { "@type": "ListItem", position: 4, name: facet.short, item: absUrl(`/catalog/${facet.slug}.html`) },
  ];
  if (pageNumber > 1) {
    items.push({
      "@type": "ListItem",
      position: 5,
      name: inLang(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`),
      item: absUrl(categoryPageHref(facet, pageNumber)),
    });
  }
  return { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items };
}

// The pitches actually stocked under this nominal diameter — the one thing a
// size page can say that its category page cannot.
function facetPitches(facet) {
  const pitches = new Set();
  for (const product of facet.products) {
    const specs = specsBySku.get(product.sku);
    if (specs.pitch) pitches.add(Number(specs.pitch));
  }
  return [...pitches].sort((a, b) => a - b);
}

function facetSeoTextHtml(facet, stats, count) {
  const kind = TOOL_KINDS[stats.kindId];
  const facetKind = FACET_KINDS[facet.kind];
  const value = facet.kind === "thread" ? facet.suffix : facet.suffix.replace("модуль ", "");
  const partsUa = [
    `${facet.category.ua} ${facetKind.withUa} ${value} зі складу FLAKS у Харкові: ${count} ${ukPlural(count, "позиція", "позиції", "позицій")} для ${kind.purposeUa}.`,
  ];
  const partsRu = [
    `${facet.category.ru} ${facetKind.withRu} ${value} со склада FLAKS в Харькове: ${count} ${ukPlural(count, "позиция", "позиции", "позиций")} для ${kind.purposeRu}.`,
  ];
  // The one thing a size page can say that its category page cannot: what is
  // actually stocked at this size.
  const pitches = facet.kind === "thread" ? facetPitches(facet) : [];
  if (pitches.length) {
    partsUa.push(`Кроки різьби в наявності: ${pitches.join(", ")} мм.`);
    partsRu.push(`Шаги резьбы в наличии: ${pitches.join(", ")} мм.`);
  }
  if (facet.kind === "module" && stats.diaMin && stats.diaMax && stats.diaMin !== stats.diaMax) {
    partsUa.push(`Зовнішні діаметри: від ${stats.diaMin} до ${stats.diaMax} мм.`);
    partsRu.push(`Наружные диаметры: от ${stats.diaMin} до ${stats.diaMax} мм.`);
  }
  if (stats.materials.length) {
    partsUa.push(`Матеріали: ${stats.materials.join(", ")}.`);
    partsRu.push(`Материалы: ${stats.materials.join(", ")}.`);
  }
  if (stats.brands.length) {
    partsUa.push(`Серед виробників: ${stats.brands.join(", ")}.`);
    partsRu.push(`Среди производителей: ${stats.brands.join(", ")}.`);
  }
  partsUa.push(`Ціни від ${displayPrice(stats.minPrice)} грн без ПДВ, відправлення по всій Україні, опт і роздріб.`);
  partsRu.push(`Цены от ${displayPrice(stats.minPrice)} грн без НДС, отправка по всей Украине, опт и розница.`);

  const links = [
    `<a href="../catalog/${esc(facet.category.slug)}.html" data-keep-lang>${bilingual(
      `Уся категорія «${facet.category.ua}»`,
      `Вся категория «${facet.category.ru}»`,
    )}</a>`,
    ...categoryArticleLinks(facet.category.slug).map(
      (article) => `<a href="${esc(article.href)}" data-keep-lang>${bilingual(article.ua, article.ru)}</a>`,
    ),
  ];

  return `<section class="content-section seo-prose">
        <h2>${bilingual(`${facet.ua} — асортимент і ціни`, `${facet.ru} — ассортимент и цены`)}</h2>
        <p>${bilingual(partsUa.join(" "), partsRu.join(" "))}</p>
        <p class="seo-note">${bilingual("Дивіться також:", "Смотрите также:")} ${links.join(" · ")}</p>
      </section>`;
}

for (const facets of facetsByCategory.values()) {
  for (const facet of facets) {
    const products = facet.products;
    const totalPages = Math.max(1, Math.ceil(products.length / categoryPageSize));
    const stats = categoryStats(products);
    const facetLastmod = products.reduce((date, product) => {
      const productDate = lastmod(product.updatedAt);
      return productDate > date ? productDate : date;
    }, contentLastmod);

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const pageProducts = products.slice((pageNumber - 1) * categoryPageSize, pageNumber * categoryPageSize);
      const rangeStart = (pageNumber - 1) * categoryPageSize + 1;
      const rangeEnd = Math.min(pageNumber * categoryPageSize, products.length);
      const isFirstPage = pageNumber === 1;

      const title = isFirstPage
        ? fittingTitle([
            `${facet.ua} — купити в Україні, ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${facet.ua} — ціна від ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${facet.ua} — купити | FLAKS`,
            `${facet.ua} | FLAKS`,
          ])
        : `${facet.ua}, сторінка ${pageNumber} | FLAKS`;
      const titleRu = isFirstPage
        ? fittingTitle([
            `${facet.ru} купить в Украине, цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${facet.ru} — цена от ${displayPrice(stats.minPrice)} грн | FLAKS`,
            `${facet.ru} — купить | FLAKS`,
            `${facet.ru} | FLAKS`,
          ])
        : `${facet.ru}, страница ${pageNumber} | FLAKS`;
      const facetKind = FACET_KINDS[facet.kind];
      const facetValue = facet.kind === "thread" ? facet.suffix : facet.suffix.replace("модуль ", "");
      const description = isFirstPage
        ? `${facet.category.ua} ${facetKind.withUa} ${facetValue}: ${products.length} ${ukPlural(products.length, "позиція", "позиції", "позицій")} зі складу у Харкові, ціна від ${displayPrice(stats.minPrice)} грн без ПДВ. Відправлення по всій Україні, опт і роздріб.`
        : `${facet.ua}: позиції ${rangeStart}-${rangeEnd} із ${products.length} зі складу. Ціни в гривні без ПДВ.`;
      const descriptionRu = isFirstPage
        ? `${facet.category.ru} ${facetKind.withRu} ${facetValue}: ${products.length} ${ukPlural(products.length, "позиция", "позиции", "позиций")} со склада в Харькове, цена от ${displayPrice(stats.minPrice)} грн без НДС. Отправка по всей Украине, опт и розница.`
        : `${facet.ru}: позиции ${rangeStart}-${rangeEnd} из ${products.length} со склада. Цены в гривне без НДС.`;

      const body = `${facetBreadcrumbHtml(facet, pageNumber)}
      <section class="seo-hero">
        <p class="eyebrow">${bilingual(facetKind.eyebrowUa, facetKind.eyebrowRu)}</p>
        <h1>${bilingual(facet.ua, facet.ru)}</h1>
        <p>${bilingual(description, descriptionRu)}</p>
      </section>
      ${pagination(facet, pageNumber, totalPages)}
      <section class="seo-table-wrap">
        <p class="seo-note">${bilingual(
          `Показано позиції ${rangeStart}-${rangeEnd} із ${products.length}. ${facet.kind === "thread" ? "Крок різьби, виконання" : "Клас точності, кут"} та виробник — у назві позиції.`,
          `Показаны позиции ${rangeStart}-${rangeEnd} из ${products.length}. ${facet.kind === "thread" ? "Шаг резьбы, исполнение" : "Класс точности, угол"} и производитель — в названии позиции.`,
        )}</p>
        <table>
          ${productTableHeadHtml()}
          <tbody>${productRowsHtml(pageProducts)}</tbody>
        </table>
      </section>
      ${pagination(facet, pageNumber, totalPages)}
      ${isFirstPage ? facetLinksHtml(facet.category.slug, facet.slug) : ""}
      ${isFirstPage ? facetSeoTextHtml(facet, stats, products.length) : ""}`;

      const href = categoryPageHref(facet, pageNumber);
      const fileName = pageNumber === 1 ? `${facet.slug}.html` : `${facet.slug}-page-${pageNumber}.html`;

      for (const lang of LANGUAGES) {
        jsonLdLang = lang;
        const structured = [
          {
            "@context": "https://schema.org",
            "@type": "CollectionPage",
            name: `${inLang(facet.ua, facet.ru)} | FLAKS`,
            description: inLang(
              `${facet.category.ua} ${facetKind.withUa} ${facetValue} зі складу FLAKS. Ціни в гривні без ПДВ.`,
              `${facet.category.ru} ${facetKind.withRu} ${facetValue} со склада FLAKS. Цены в гривне без НДС.`,
            ),
            url: absUrl(href),
            isPartOf: absUrl(`/catalog/${facet.category.slug}.html`),
            mainEntity: {
              "@type": "ItemList",
              numberOfItems: pageProducts.length,
              itemListElement: pageProducts.slice(0, 100).map((product, index) => ({
                "@type": "ListItem",
                position: index + 1,
                url: absUrl(`/products/${slugProduct(product)}`),
                name: inLang(product.nameUa, product.nameRu),
              })),
            },
          },
          facetBreadcrumbJsonLd(facet, pageNumber),
        ];
        facetPageWrites.push({
          lang,
          fileName,
          html: page(title, description, body, structured, href, titleRu, descriptionRu, lang),
        });
        categoryUrls.push({
          loc: `${siteUrl}${langPrefix(lang)}${href}`,
          priority: pageNumber === 1 ? "0.65" : "0.5",
          lastmod: facetLastmod,
        });
      }
    }
  }
}
jsonLdLang = "uk";

await writeBatched(
  facetPageWrites,
  ({ lang, fileName, html }) => writeIfChanged(path.join(langDir(lang), "catalog", fileName), html),
  50,
);

// ---------------------------------------------------------------------------
// Catalog hub (/catalog) — the crawlable entry point into every category page.
// Without it the whole catalog is only reachable through sitemap.xml.
// ---------------------------------------------------------------------------
const catalogHubUrl = `${siteUrl}/catalog`;
const catalogTotalCount = categorySummaries.reduce((sum, item) => sum + item.count, 0);
const catalogMinPriceRaw = categorySummaries.reduce(
  (min, item) => (item.minPrice > 0 && item.minPrice < min ? item.minPrice : min),
  Infinity,
);
const catalogMinPrice = catalogMinPriceRaw === Infinity ? 0 : catalogMinPriceRaw;
const catalogLastmod = categorySummaries.reduce((date, item) => (item.lastmod > date ? item.lastmod : date), contentLastmod);

// prefix is "../catalog/" for pages inside catalog/, "catalog/" for the homepage.
function categoryCardsHtml(prefix) {
  return categorySummaries
    .map(
      ({ category, count, minPrice }) => `<a href="${prefix}${esc(category.slug)}.html" data-keep-lang>
        <strong>${bilingual(`${category.ua} — від ${displayPrice(minPrice)} грн`, `${category.ru} — от ${displayPrice(minPrice)} грн`)}</strong>
        <span>${groupDigits(count)}</span>
      </a>`,
    )
    .join("\n        ");
}

{
  const posUa = ukPlural(catalogTotalCount, "позиція", "позиції", "позицій");
  const posRu = ukPlural(catalogTotalCount, "позиция", "позиции", "позиций");
  const catUa = ukPlural(categorySummaries.length, "категорія", "категорії", "категорій");
  const catRu = ukPlural(categorySummaries.length, "категория", "категории", "категорий");

  const title = fittingTitle([
    `Каталог металорізального інструменту — ${categorySummaries.length} ${catUa}, ціна від ${displayPrice(catalogMinPrice)} грн | FLAKS`,
    `Каталог металорізального інструменту — ${categorySummaries.length} ${catUa} | FLAKS`,
    `Каталог металорізального інструменту | FLAKS`,
  ]);
  const titleRu = fittingTitle([
    `Каталог металлорежущего инструмента — ${categorySummaries.length} ${catRu}, цена от ${displayPrice(catalogMinPrice)} грн | FLAKS`,
    `Каталог металлорежущего инструмента — ${categorySummaries.length} ${catRu} | FLAKS`,
    `Каталог металлорежущего инструмента | FLAKS`,
  ]);
  const description = `Каталог FLAKS: ${categorySummaries.length} ${catUa} та ${groupDigits(catalogTotalCount)} ${posUa} металорізального інструменту зі складу у Харкові. Мітчики, плашки, свердла, фрези, розгортки та зенкери. Ціни в гривні без ПДВ, від ${displayPrice(catalogMinPrice)} грн.`;
  const descriptionRu = `Каталог FLAKS: ${categorySummaries.length} ${catRu} и ${groupDigits(catalogTotalCount)} ${posRu} металлорежущего инструмента со склада в Харькове. Метчики, плашки, сверла, фрезы, развертки и зенкеры. Цены в гривне без НДС, от ${displayPrice(catalogMinPrice)} грн.`;

  const articles = Object.values(ARTICLE_LINKS)
    .map((article) => `<a href="${esc(article.href)}" data-keep-lang>${bilingual(article.ua, article.ru)}</a>`)
    .join(" · ");

  const bodyFor = (lang) => `<nav class="seo-breadcrumb" aria-label="${lang === "ru" ? "Навигационная цепочка" : "Навігаційний ланцюжок"}">
      <a href="${lang === "ru" ? "/ru" : "/"}" data-keep-lang>${bilingual("Головна", "Главная")}</a>
      <span aria-hidden="true">›</span>
      <span aria-current="page">${bilingual("Каталог", "Каталог")}</span>
    </nav>
      <section class="seo-hero">
        <p class="eyebrow">${bilingual("Каталог інструменту", "Каталог инструмента")}</p>
        <h1>${bilingual("Каталог металорізального інструменту FLAKS", "Каталог металлорежущего инструмента FLAKS")}</h1>
        <p>${bilingual(description, descriptionRu)}</p>
      </section>
      <section class="content-section">
        <h2>${bilingual("Категорії інструменту", "Категории инструмента")}</h2>
        <nav class="pick-links">${selections.map(([slug,titles]) => `<a href="${selectionPath(slug,lang === "ru")}">${escText(titles[Number(lang === "ru")])}</a>`).join(" · ")}</nav>
        <div class="category-links">
        ${categoryCardsHtml(lang === "ru" ? "/ru/catalog/" : "/catalog/")}
        </div>
      </section>
      <section class="content-section seo-prose">
        <h2>${bilingual("Як користуватися каталогом", "Как пользоваться каталогом")}</h2>
        <p>${bilingual(
          `Кожна категорія — це повний перелік позицій зі складу з кодом, залишком і ціною без ПДВ. Усередині категорії позиції розбиті посторінково, а з картки товару можна перейти до схожих розмірів. Для точного підбору за діаметром, різьбою чи маркою сталі скористайтеся пошуком на головній сторінці.`,
          `Каждая категория — это полный перечень позиций со склада с кодом, остатком и ценой без НДС. Внутри категории позиции разбиты постранично, а из карточки товара можно перейти к похожим размерам. Для точного подбора по диаметру, резьбе или марке стали воспользуйтесь поиском на главной странице.`,
        )}</p>
        <p class="seo-note">${bilingual("Корисні статті:", "Полезные статьи:")} ${articles}</p>
      </section>`;

  for (const lang of LANGUAGES) {
    jsonLdLang = lang;
    const body = bodyFor(lang);
    const hubJsonLd = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: inLang(title, titleRu),
      description: inLang(description, descriptionRu),
      url: absUrl("/catalog"),
      mainEntity: {
        "@type": "ItemList",
        numberOfItems: categorySummaries.length,
        itemListElement: categorySummaries.map(({ category }, index) => ({
          "@type": "ListItem",
          position: index + 1,
          url: absUrl(`/catalog/${category.slug}.html`),
          name: inLang(category.ua, category.ru),
        })),
      },
    };
    const hubBreadcrumbJsonLd = {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "FLAKS", item: absUrl("/") },
        { "@type": "ListItem", position: 2, name: "Каталог", item: absUrl("/catalog") },
      ],
    };
    await writeIfChanged(
      path.join(langDir(lang), "catalog", "index.html"),
      page(title, description, body, [hubJsonLd, hubBreadcrumbJsonLd], "/catalog", titleRu, descriptionRu, lang),
    );
  }
  jsonLdLang = "uk";

  // Prune category pages that no longer exist (renamed slug, removed category).
  const expected = new Set([
    ...categoryPageWrites.map((entry) => entry.fileName),
    ...sectionPageWrites.map((entry) => entry.fileName),
    ...facetPageWrites.map((entry) => entry.fileName),
    "index.html",
  ]);
  for (const lang of LANGUAGES) {
    const dir = path.join(langDir(lang), "catalog");
    const stale = (await fs.readdir(dir)).filter((name) => name.endsWith(".html") && !expected.has(name));
    for (const name of stale) await fs.unlink(path.join(dir, name));
    if (stale.length) console.log(`Removed ${stale.length} orphaned category pages (${lang}): ${stale.join(", ")}`);
  }

  const hubSitemapEntry = pageUrls.find((entry) => entry.loc === catalogHubUrl);
  if (hubSitemapEntry) hubSitemapEntry.lastmod = catalogLastmod;
}

// Server-render the homepage category grid between the markers in index.html,
// so crawlers (and no-JS visitors) reach every category from the front page.
{
  const indexPath = path.join(root, "index.html");
  const indexHtml = await fs.readFile(indexPath, "utf8");
  const markers = /(<!-- category-links:start -->)[\s\S]*?(<!-- category-links:end -->)/;
  if (!markers.test(indexHtml)) {
    throw new Error("index.html: markers <!-- category-links:start/end --> not found; homepage category grid not generated.");
  }
  const cards = categoryCardsHtml("catalog/");
  const nextHtml = indexHtml
    .replace(markers, (match, start, end) => `${start}\n        ${cards}\n        ${end}`)
    // Keep the hero counters honest without JS — app.js overwrites them once it loads.
    .replace(/(<strong id="statProducts">)[^<]*(<\/strong>)/, `$1${groupDigits(catalogTotalCount)}$2`)
    .replace(/(<strong id="statCategories">)[^<]*(<\/strong>)/, `$1${categorySummaries.length}$2`);
  await writeIfChanged(indexPath, nextHtml);
}

// Russian home page. index.html cannot simply be copied: its wording is filled in
// by app.js at runtime, so a crawler would find Ukrainian text under a Russian
// URL. This is a real Russian page instead — hero, the category grid and the
// links — with the interactive search left on the main page.
{
  const posRu = ukPlural(catalogTotalCount, "позиция", "позиции", "позиций");
  const posUa = ukPlural(catalogTotalCount, "позиція", "позиції", "позицій");
  const title = "Металообробний інструмент FLAKS — каталог зі складу";
  const titleRu = "Металлорежущий инструмент FLAKS — каталог со склада в Харькове";
  const description = `FLAKS: ${groupDigits(catalogTotalCount)} ${posUa} металорізального інструменту зі складу у Харкові. Мітчики, плашки, свердла, фрези, розгортки. Ціни в гривні без ПДВ.`;
  const descriptionRu = `FLAKS: ${groupDigits(catalogTotalCount)} ${posRu} металлорежущего инструмента со склада в Харькове. Метчики, плашки, свёрла, фрезы, развёртки. Цены в гривне без НДС, отправка по всей Украине.`;

  const body = `<section class="seo-hero">
        <p class="eyebrow">${bilingual("Прайс із наявності", "Прайс из наличия")}</p>
        <h1>${bilingual("Металообробний інструмент FLAKS", "Металлорежущий инструмент FLAKS")}</h1>
        <p>${bilingual(description, descriptionRu)}</p>
        <div class="hero-actions">
          <a class="primary-button" href="/ru/catalog">${bilingual("Відкрити каталог", "Открыть каталог")}</a>
          <a class="secondary-button" href="../index.html?lang=ru#catalog">${bilingual("Пошук по каталогу", "Поиск по каталогу")}</a>
        </div>
      </section>
      <section class="content-section">
        <h2>${bilingual("Категорії інструменту", "Категории инструмента")}</h2>
        <nav class="pick-links">${selections.map(([slug,titles]) => `<a href="${selectionPath(slug,true)}">${escText(titles[1])}</a>`).join(" · ")}</nav>
        <div class="category-links">
        ${categoryCardsHtml("/ru/catalog/")}
        </div>
      </section>
      <section class="content-section seo-prose">
        <h2>${bilingual("Про FLAKS", "О компании FLAKS")}</h2>
        <p>${bilingual(
          "FLAKS працює з 1991 року, головний офіс у Харкові. Постачаємо мітчики, плашки, свердла, фрези, розгортки, зенкери та інший металорізальний інструмент по всій Україні — опт і роздріб, замовлення від 2 000 грн.",
          "FLAKS работает с 1991 года, головной офис в Харькове. Поставляем метчики, плашки, свёрла, фрезы, развёртки, зенкеры и другой металлорежущий инструмент по всей Украине — опт и розница, заказ от 2 000 грн.",
        )}</p>
        <p class="seo-note">${bilingual("Корисні статті:", "Полезные статьи:")} ${Object.values(ARTICLE_LINKS)
          .map((article) => `<a href="${esc(article.href)}" data-keep-lang>${bilingual(article.ua, article.ru)}</a>`)
          .join(" · ")}</p>
      </section>`;

  jsonLdLang = "ru";
  const homeJsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: titleRu,
    description: descriptionRu,
    url: absUrl("/"),
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: categorySummaries.length,
      itemListElement: categorySummaries.map(({ category }, index) => ({
        "@type": "ListItem",
        position: index + 1,
        url: absUrl(`/catalog/${category.slug}.html`),
        name: category.ru || category.ua,
      })),
    },
  };
  await writeIfChanged(
    path.join(root, "ru", "index.html"),
    page(title, description, body, homeJsonLd, "/", titleRu, descriptionRu, "ru"),
  );
  jsonLdLang = "uk";
}

// Index products by category for internal linking ("related products").
const byCategory = new Map();
for (const product of data.products) {
  if (!byCategory.has(product.categorySlug)) byCategory.set(product.categorySlug, []);
  byCategory.get(product.categorySlug).push(product);
}
const catPos = new Map();
for (const arr of byCategory.values()) arr.forEach((product, index) => catPos.set(product.sku, index));

function bilingual(uk, ru) {
  return `<span data-lang-content="uk">${esc(uk)}</span><span data-lang-content="ru" hidden>${esc(ru)}</span>`;
}

function categoryBreadcrumbHtml(category, pageNumber) {
  const self =
    pageNumber > 1
      ? `<a href="../catalog/${esc(category.slug)}.html" data-keep-lang>${bilingual(category.ua, category.ru)}</a>
      <span aria-hidden="true">›</span>
      <span aria-current="page">${bilingual(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`)}</span>`
      : `<span aria-current="page">${bilingual(category.ua, category.ru)}</span>`;
  return `<nav class="seo-breadcrumb" aria-label="@@BREADCRUMB@@">
      <a href="../index.html" data-keep-lang>${bilingual("Головна", "Главная")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog" data-keep-lang>${bilingual("Каталог", "Каталог")}</a>
      <span aria-hidden="true">›</span>
      ${self}
    </nav>`;
}

function categoryBreadcrumbJsonLd(category, pageNumber) {
  const items = [
    { "@type": "ListItem", position: 1, name: "FLAKS", item: absUrl("/") },
    { "@type": "ListItem", position: 2, name: "Каталог", item: absUrl("/catalog") },
    { "@type": "ListItem", position: 3, name: inLang(category.ua, category.ru), item: absUrl(`/catalog/${category.slug}.html`) },
  ];
  if (pageNumber > 1) {
    items.push({
      "@type": "ListItem",
      position: 4,
      name: inLang(`Сторінка ${pageNumber}`, `Страница ${pageNumber}`),
      item: absUrl(categoryPageHref(category, pageNumber)),
    });
  }
  return { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items };
}

function breadcrumbHtml(product) {
  const section = sectionBySku.get(product.sku);
  const sectionCrumb = section
    ? `<a href="../catalog/${esc(section.slug)}.html" data-keep-lang>${bilingual(section.ua, section.ru)}</a>
      <span aria-hidden="true">›</span>
      `
    : "";
  return `<nav class="seo-breadcrumb" aria-label="@@BREADCRUMB@@">
      <a href="../index.html" data-keep-lang>${bilingual("Головна", "Главная")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog" data-keep-lang>${bilingual("Каталог", "Каталог")}</a>
      <span aria-hidden="true">›</span>
      <a href="../catalog/${esc(product.categorySlug)}.html" data-keep-lang>${bilingual(product.categoryUa, product.categoryRu)}</a>
      <span aria-hidden="true">›</span>
      ${sectionCrumb}<span aria-current="page">${bilingual(product.nameUa, product.nameRu)}</span>
    </nav>`;
}

function specTableHtml(rows) {
  const body = rows
    .map((row) => `<tr><th scope="row">${bilingual(row.labelUa, row.labelRu)}</th><td>${bilingual(row.valueUa, row.valueRu)}</td></tr>`)
    .join("");
  return `<section class="content-section">
      <h2>${bilingual("Характеристики", "Характеристики")}</h2>
      <table class="spec-table"><tbody>${body}</tbody></table>
    </section>`;
}

function descriptionBlockHtml(product, specs) {
  return `<section class="content-section seo-prose">
      <h2>${bilingual("Опис", "Описание")}</h2>
      <p>${bilingual(buildDescription(product, specs, "ua"), buildDescription(product, specs, "ru"))}</p>
    </section>`;
}

function relatedHtml(product) {
  const siblings = byCategory.get(product.categorySlug) || [];
  const index = catPos.get(product.sku) ?? 0;
  const picks = [...siblings.slice(Math.max(0, index - 4), index), ...siblings.slice(index + 1, index + 5)].slice(0, 8);
  if (!picks.length) return "";
  const items = picks
    .map((s) => `<li><a href="../products/${slugProduct(s)}" data-keep-lang>${bilingual(s.nameUa, s.nameRu)}</a></li>`)
    .join("");
  const section = sectionBySku.get(product.sku);
  const facet = facetBySku.get(product.sku);
  // Narrowest listing first: the thread size, then the section, then the whole
  // category. This is also how the facet and section pages earn links from the
  // 12k product pages instead of hanging off the category page alone.
  const upLinks = [
    ...(facet
      ? [
          `<a class="seo-related-all" href="../catalog/${esc(facet.slug)}.html" data-keep-lang>${bilingual(
            `Усі ${facet.category.ua.toLowerCase()} ${facet.suffix}`,
            `Все ${facet.category.ru.toLowerCase()} ${facet.suffix}`,
          )}</a>`,
        ]
      : []),
    ...(section
      ? [
          `<a class="seo-related-all" href="../catalog/${esc(section.slug)}.html" data-keep-lang>${bilingual(
            `Усі товари розділу «${section.ua}»`,
            `Все товары раздела «${section.ru}»`,
          )}</a>`,
        ]
      : []),
    `<a class="seo-related-all" href="../catalog/${esc(product.categorySlug)}.html" data-keep-lang>${bilingual(
      `Усі товари категорії «${product.categoryUa}»`,
      `Все товары категории «${product.categoryRu}»`,
    )}</a>`,
  ];
  return `<section class="content-section seo-related">
      <h2>${bilingual("Схожі товари", "Похожие товары")}</h2>
      <ul>${items}</ul>
      <p class="seo-related-links">${upLinks.join("\n        ")}</p>
    </section>`;
}

// Identical tool names can belong to different inventory lots. Keep their SKU
// visible in search results, without lengthening every product title.
const repeatedNames = new Set();
for (const key of ["nameUa", "nameRu"]) {
  const seen = new Set();
  for (const product of data.products) {
    const name = product[key];
    if (seen.has(name)) repeatedNames.add(key + ":" + name);
    seen.add(name);
  }
}

// Compact only long titles. Keep full specifications in h1, cart and structured data.
function compactToolName(name) {
  return name.trim().replace(/(^|\s)[фФØ]\s*(?=\d)/g, "$1Ø")
    .replace(/(^|\s)([МM])\s+(?=\d)/g, "$1$2")
    .replace(/(\d)[xх](?=\d)/gi, "$1×")
    .replace(/(Ø\d+)\.0(?=[ ×]|$)/g, "$1")
    .replace(/\s+\(?(?:в )?(?:оригинальной упаковке|оригінальній упаковці|оригинальная упаковка|оригінальна упаковка)\)?/gi, "")
    .replace(/комплект (?:из|із|з) (\d+)(?:-х)? (?:штук|штуки|шт\.?)/gi, "компл. $1 шт.")
    .replace(/([zZ])\s*=\s*(\d+)/g, "$1$2")
    .replace(/\s+/g, " ").replace(/[,;.\s]+$/, "");
}

function productTitle(product, lang) {
  const ru = lang === "ru";
  const key = ru ? "nameRu" : "nameUa";
  const name = product[key];
  const repeated = repeatedNames.has(key + ":" + name);
  const normal = repeated ? name + " | " + product.sku : fittingTitle([
    name + (ru ? " купить в Украине" : " купити в Україні") + " | FLAKS",
    name + (ru ? " купить" : " купити") + " | FLAKS",
    product.nameUa === product.nameRu ? (ru ? "Купить " : "Купити ") + name + " | FLAKS" : name + " | FLAKS",
  ]);
  if (normal.length <= 70) return normal;
  const short = compactToolName(name);
  const suffix = " | " + product.sku;
  if (short.length + suffix.length <= 70) return short + suffix;
  // Keep the full name when a negative specification could be misrepresented.
  const negativeFeature = short.match(/(?:^|\s)(без (?:ступицы|ступици|маточини|центровочного отверстия|центрувального отвору|шпонкового паза|шпоночного паза|квадрата|різьби|резьбы))(?=\s|[,.;)]|$)/i)?.[1];
  const otherNotes = negativeFeature ? short.replace(negativeFeature, "") : short;
  if (/\b(?:not|without)\b|(?:^|\s)(?:не|без)\s/i.test(otherNotes)) {
    return short + suffix;
  }
  // Prefer complete names. Keep the SKU when a specification is too long.
  const words = short.replace(/\s*\([^()]*\)/g, " ").trim().split(/\s+/);
  const size = words.findIndex(word => /\d/.test(word));
  if (size < 1 || size > 8) return normal;
  // A size or a material may stand on its own. Avoid partial phrases such as
  // “с наружным” or an orphaned number from “исп. 2”.
  const lead = words.slice(0, size + 1);
  const details = words.slice(size + 1);
  if (/^(?:мм|mm|дюйма?|зубьев|зубів|ниток|гр\.?)$/i.test(details[0])) lead.push(details.shift());
  const kit = short.match(/компл[.] [0-9]+ шт[.]?/i);
  if (kit) lead.push(kit[0]);
  if (negativeFeature && !lead.join(" ").includes(negativeFeature)) lead.push(negativeFeature);
  if (lead.join(" ").length + suffix.length > 70) return short + suffix;
  const tokens = details.filter(x => !(kit && /^z/i.test(x)) && /^(?:Ø\d+(?:[.,]\d+)?(?:×\d+(?:[.,]\d+)?)*|\d+(?:[.,]\d+)?(?:×\d+(?:[.,]\d+)?)+(?:мм)?|[рp]\d+[а-яa-z0-9]+|[вb][кk]\d+[-а-яa-z0-9]*|HSS[-a-z0-9]*|[кk][мm]\d|[hн]\d+|\d+[hн]|z\d+|левый|лівий|левое|ліве|левая|ліва|глухий|глухой|сквозной|наскрізний|[аa]\d|[rR]\d+(?:[.,]\d+)?)$/i.test(x));
  for (const token of new Set(tokens)) {
    if (!lead.includes(token) && lead.join(" ").length + suffix.length + 1 + token.length <= 70) lead.push(token);
  }
  return lead.join(" ").replace(/[,;:.]+$/, "") + suffix;
}

const productPageWrites = [];

for (const product of data.products) {
  const specs = specsBySku.get(product.sku);
  const title = productTitle(product, "uk");
  const russianTitle = productTitle(product, "ru");
  const titleRu = russianTitle === title ? "Купить " + russianTitle : russianTitle;
  const description = buildMetaDescription(product, specs, "ua");
  const descriptionRu = buildMetaDescription(product, specs, "ru");
  const body = `${breadcrumbHtml(product)}
    <section class="seo-hero seo-product-hero">
      <div class="seo-product-media">
        <img src="${esc(merchantImageRelPath(product))}" alt="@@PRODUCT_ALT@@" fetchpriority="high" width="360" height="360">
      </div>
      <div class="seo-product-info">
        <p class="eyebrow">${bilingual(product.categoryUa, product.categoryRu)}</p>
        <h1>${bilingual(product.nameUa, product.nameRu)}</h1>
        <div class="seo-product-facts">
          <strong>${esc(product.price)} UAH</strong>
          <span>${bilingual("без ПДВ", "без НДС")}</span>
          <span>${bilingual("Наявність", "Наличие")}: ${esc(product.qty)} шт.</span>
          <span>${bilingual("Код", "Код")}: ${esc(product.sku)}</span>
        </div>
        <div class="hero-actions">
          <button class="cart-add-button" type="button" ${cartAttrs(product)}></button>
          <a class="secondary-button" href="tel:+380675453115">${bilingual("Зателефонувати", "Позвонить")}</a>
        </div>
      </div>
    </section>
    ${descriptionBlockHtml(product, specs)}
    ${specTableHtml(buildSpecRows(product, specs))}
    ${relatedHtml(product)}`;

  const productPath = `/products/${slugProduct(product)}`;
  for (const lang of LANGUAGES) {
    jsonLdLang = lang;
    productPageWrites.push({
      lang,
      fileName: slugProduct(product),
      html: page(
        title,
        description,
        body.replace("@@PRODUCT_ALT@@", () => esc(inLang(product.nameUa, product.nameRu))),
        [productJsonLd(product, specs), breadcrumbJsonLd(product)],
        productPath,
        titleRu,
        descriptionRu,
        lang,
        { type: "product", image: merchantImageUrl(product) },
      ),
    });
    productUrls.push({
      loc: `${siteUrl}${langPrefix(lang)}${productPath}`,
      priority: "0.6",
      lastmod: lastmod(product.updatedAt),
    });
  }
}
jsonLdLang = "uk";

await writeBatched(
  productPageWrites,
  ({ lang, fileName, html }) => writeIfChanged(path.join(langDir(lang), "products", fileName), html),
  50,
);

// Drop product pages whose SKU is no longer in data.js. Unlike catalog/, this
// directory is not wiped up front (rewriting 12k files is slower than pruning),
// so without this step delisted SKUs stay online as orphans.
{
  const expected = new Set(productPageWrites.map((entry) => entry.fileName));
  for (const lang of LANGUAGES) {
    const dir = path.join(langDir(lang), "products");
    const stale = (await fs.readdir(dir)).filter((name) => name.endsWith(".html") && !expected.has(name));
    for (const name of stale) await fs.unlink(path.join(dir, name));
    if (stale.length) {
      console.log(`Removed ${stale.length} orphaned product pages (${lang}): ${stale.slice(0, 5).join(", ")}${stale.length > 5 ? " …" : ""}`);
    }
  }
}

// Previous lastmod values, so regenerating a page never moves its date backwards:
// data.js carries older per-product dates than some already published sitemaps,
// and a receding lastmod is a bad recrawl signal. Set SITEMAP_TOUCH=1 to stamp
// today on every URL — use it after a template change that really did rewrite
// every page.
const previousLastmod = new Map();
for (const file of ["sitemap-pages.xml", "sitemap-categories.xml", "sitemap-products.xml"]) {
  try {
    const xml = await fs.readFile(path.join(root, file), "utf8");
    for (const match of xml.matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)) {
      previousLastmod.set(match[1], match[2]);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
const buildDate = new Date().toISOString().slice(0, 10);
const touchAllSitemaps = globalThis.process?.env?.SITEMAP_TOUCH === "1";

function resolveLastmod(url) {
  const computed = touchAllSitemaps || updatedPaths.has(url.loc) ? buildDate : lastmod(url.lastmod);
  const previous = previousLastmod.get(url.loc);
  return !touchAllSitemaps && previous && previous > computed ? previous : computed;
}

function sitemapUrlset(urls) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map((url) => `  <url><loc>${esc(url.loc)}</loc><lastmod>${resolveLastmod(url)}</lastmod><priority>${url.priority}</priority></url>`)
  .join("\n")}
</urlset>
`;
}


function merchantText(value, maxLength = 5000) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/червячн\S*/gi, "зуборезные")
    .replace(/черв['’]?ячн\S*/gi, "зуборізні")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

const GOOGLE_PRODUCT_CATEGORY_BY_SLUG = {
  "metchiki-mr-metricheskie-pravye": "1184",
  "metchiki-levye": "1184",
  "metchiki-mr-cherez-shag": "1184",
  "metchiki-g-tr-k-rc-ktr": "1184",
  "metchiki-ruchnye": "1184",
  "metchiki-trapetsiya-i-dr": "1184",
  "metchiki-gaechnye": "1184",
  "plashki": "1184",
  "sverla-kkh": "1540",
  "sverla-kkh-tverdosplavnye": "1540",
  "sverla-kkh-kitay": "1540",
  "sverla-tskh-srednie": "1540",
  "sverla-tskh-dlinnye": "1540",
  "sverla-tskh-levye": "1540",
  "sverla-tsentrovochnye": "1540",
  "sverla-tverdosplavnye": "1540",
  "razvertki-zenkera-zenkovki": "1819",
  "frezy-kontsevye": "1180",
  "frezy-diskovye": "1180",
  "frezy-chervyachnye-dolbyaki-t-obr": "1180",
  "frezy-tortsevye-i-drugoe": "1180",
  "kalibry": "1732",
};

function merchantToolKind(product) {
  const text = `${product.nameRu || ""} ${product.nameUa || ""} ${product.sectionRu || ""}`.toLowerCase();
  if (product.categorySlug?.startsWith("metchiki")) return "Metalworking tap";
  if (product.categorySlug === "plashki") return "Threading die";
  if (product.categorySlug?.startsWith("sverla")) return "Metal drill bit";
  if (product.categorySlug?.startsWith("frezy")) return "Metalworking milling cutter";
  if (product.categorySlug === "kalibry") return "Measuring gauge";
  if (product.categorySlug === "razvertki-zenkera-zenkovki") {
    if (/зенковк|зенківк/.test(text)) return "Metalworking countersink";
    if (/зенкер/.test(text)) return "Metalworking counterbore";
    if (/развертк|розгорт/.test(text)) return "Metalworking reamer";
    return "Metalworking reamer and countersink";
  }
  return "Metalworking tool";
}

function merchantMaterial(product) {
  const text = `${product.nameRu || ""} ${product.nameUa || ""}`;
  const matches = [];
  const add = (value) => {
    if (value && !matches.includes(value)) matches.push(value);
  };
  if (/Р6М5К5/i.test(text)) add("HSS Р6М5К5");
  if (/Р6М5/i.test(text)) add("HSS Р6М5");
  if (/Р18/i.test(text)) add("HSS Р18");
  if (/Р9/i.test(text)) add("HSS Р9");
  if (/HSS[-\s]?E/i.test(text)) add("HSS-E");
  else if (/HSS/i.test(text)) add("HSS");
  if (/ВК8/i.test(text)) add("Carbide ВК8");
  if (/Т5К10/i.test(text)) add("Carbide Т5К10");
  if (/Т15К6/i.test(text)) add("Carbide Т15К6");
  if (/твердосплав/i.test(text) && !matches.some((value) => value.includes("Carbide"))) add("Carbide");
  return matches.slice(0, 2).join(" / ");
}

function merchantSize(product) {
  const text = product.nameRu || product.nameUa || "";
  const metric = text.match(/(?:^|[\s(])([MМ]\s*\d+(?:[.,]\d+)?(?:\s*[xх]\s*\d+(?:[.,]\d+)?)?)/i)?.[1];
  if (metric) return metric.replace(/\s+/g, "").replace("М", "M").replace("х", "x");
  const diameter = text.match(/(?:ф|Ø|⌀)\s*=?\s*(\d+(?:[.,]\d+)?)/i)?.[1];
  if (diameter) return `${diameter.replace(",", ".")} mm`;
  const dimensions = text.match(/\b(\d+(?:[.,]\d+)?\s*[xх]\s*\d+(?:[.,]\d+)?(?:\s*[xх]\s*\d+(?:[.,]\d+)?)?)\b/i)?.[1];
  if (dimensions) return `${dimensions.replace(/\s+/g, "").replace(/х/gi, "x")} mm`;
  return "";
}

function merchantBrand(product) {
  return specsBySku.get(product.sku).brand;
}

function merchantPriorityLabel(product) {
  const priceValue = Number(product.price);
  const qtyValue = Number(product.qty);
  if (priceValue >= 1000) return "high_value";
  if (qtyValue >= 100) return "high_stock";
  return "standard";
}

function merchantTitle(product) {
  const baseTitle = product.nameUa || product.nameRu;
  const parts = [merchantToolKind(product), merchantSize(product), merchantMaterial(product)].filter(Boolean);
  return merchantText(`${parts.join(" ")} - ${baseTitle}`, 150);
}

function merchantDescription(product) {
  const material = merchantMaterial(product);
  const parts = [
    `Industrial ${merchantToolKind(product).toLowerCase()} for machining metal`,
    material ? `Material: ${material}` : "",
    product.nameUa || product.nameRu,
    product.categoryUa || product.categoryRu,
    product.sectionUa || product.sectionRu,
    `Code: ${product.sku}`,
  ];
  return merchantText(parts.filter(Boolean).join(". "));
}

function merchantGoogleProductCategory(product) {
  return GOOGLE_PRODUCT_CATEGORY_BY_SLUG[product.categorySlug] || "1167";
}
function merchantFeed(products) {
  const items = products
    .filter((product) => Number(product.qty) > 0 && Number(product.price) > 0)
    .map((product) => {
      const title = merchantTitle(product);
      const imageUrl = merchantImageUrl(product);
      const description = merchantDescription(product);
      const condition = specsBySku.get(product.sku).condition === "used" ? "used" : "new";
      return `    <item>
      <g:id>${esc(product.sku)}</g:id>
      <g:title>${esc(title)}</g:title>
      <g:description>${esc(description)}</g:description>
      <g:link>${esc(`${siteUrl}/products/${slugProduct(product)}`)}</g:link>
      <g:image_link>${esc(imageUrl)}</g:image_link>
      <g:availability>in_stock</g:availability>
      <g:price>${price(product.price)} UAH</g:price>
      <g:condition>${condition}</g:condition>
      <g:google_product_category>${esc(merchantGoogleProductCategory(product))}</g:google_product_category>
      ${merchantBrand(product) ? `<g:brand>${esc(merchantBrand(product))}</g:brand>` : ""}
      ${merchantMaterial(product) ? `<g:material>${esc(merchantMaterial(product))}</g:material>` : ""}
      <g:product_type>${esc(merchantText(product.categoryUa || product.categoryRu, 750))}</g:product_type>
      <g:custom_label_0>${esc(product.categorySlug || "uncategorized")}</g:custom_label_0>
      <g:custom_label_1>${esc(merchantPriorityLabel(product))}</g:custom_label_1>
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>FLAKS product feed</title>
    <link>${esc(siteUrl)}</link>
    <description>Metalworking tools available from FLAKS</description>
${items.replace(/^ +$/gm, '')}
  </channel>
</rss>
`;
}
function sitemapIndex(sitemaps) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemaps.map(([file, urls]) => {
  const updated = urls.map(resolveLastmod).reduce((latest, date) => date > latest ? date : latest, contentLastmod);
  return `  <sitemap><loc>${siteUrl}/${file}</loc><lastmod>${updated}</lastmod></sitemap>`;
}).join("\n")}
</sitemapindex>
`;
}

await writeIfChanged(path.join(root, "merchant-feed.xml"), merchantFeed(data.products));
const sitemaps = [
  ["sitemap-pages.xml", pageUrls],
  ["sitemap-categories.xml", categoryUrls],
  ["sitemap-products.xml", productUrls],
];
for (const [file, urls] of sitemaps) {
  await writeIfChanged(path.join(root, file), sitemapUrlset(urls));
}
await writeIfChanged(path.join(root, "sitemap.xml"), sitemapIndex(sitemaps));
await writeIfChanged(
  path.join(root, "robots.txt"),
  `User-agent: *
Allow: /
Disallow: /api/

Sitemap: ${siteUrl}/sitemap.xml
`,
);

await writeIfChanged(
  path.join(root, "site.webmanifest"),
  JSON.stringify(
    {
      id: "/",
      name: "FLAKS — металообробний інструмент",
      short_name: "FLAKS",
      lang: "uk",
      dir: "ltr",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#081016",
      theme_color: "#182028",
      description: "Каталог металообробного інструменту FLAKS: фрези, свердла, мітчики, плашки, розгортки. Ціни в гривні без ПДВ, наявність зі складу у Харкові.",
      icons: [
        { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    },
    null,
    2,
  ) + "\n",
);

console.log(`SEO generated: ${data.categories.length} categories, ${data.products.length} product pages, ${pageUrls.length + categoryUrls.length + productUrls.length} sitemap URLs, ${writtenCount} files written.`);
