import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const selections = [
  [
    "sverdla-mitchyky-m6-m8-m10",
    [
      "Свердла й мітчики М6, М8, М10",
      "Свёрла и метчики М6, М8, М10"
    ],
    [
      "Для різального мітчика М6×1 беруть свердло Ø5 мм, для М8×1,25 — Ø6,8 мм, для М10×1,5 — Ø8,5 мм. Нижче можна порівняти інструмент для цих трьох розмірів.",
      "Для режущего метчика М6×1 берут сверло Ø5 мм, для М8×1,25 — Ø6,8 мм, для М10×1,5 — Ø8,5 мм. Ниже можно сравнить инструмент для этих трёх размеров."
    ],
    [
      "Підбір за кроком різьби",
      "Подбор по шагу резьбы"
    ],
    [
      "Звірте крок із кресленням. Наприклад, під М10×1,25 орієнтовний діаметр становить 8,75 мм за формулою D − P. Остаточний розмір уточніть у таблиці виробника. Для розкатника потрібен інший отвір. Для глухого отвору врахуйте запас глибини під забірну частину та стружку.",
      "Сверьте шаг с чертежом. Например, под М10×1,25 ориентировочный диаметр по формуле D − P равен 8,75 мм. Окончательный размер уточните по таблице производителя. Для раскатника требуется другой диаметр. В глухом отверстии оставьте запас глубины под заборную часть и стружку."
    ],
    [
      "05310",
      "00213",
      "05397",
      "00245",
      "05481",
      "00303"
    ],
    "diametr-sverdla-pid-rizbu",
    [
      "Таблиця отворів М2–М30",
      "Таблица отверстий М2–М30"
    ]
  ],
  [
    "sverdla-konus-morze",
    [
      "Свердла з конусом Морзе КМ2, КМ3, КМ4",
      "Свёрла с конусом Морзе КМ2, КМ3, КМ4"
    ],
    [
      "Порівняйте свердла за діаметром, довжиною й конусом хвостовика. У добірці є два свердла Ø31,75 мм з різними посадками — КМ3 та КМ4.",
      "Сравните свёрла по диаметру, длине и конусу хвостовика. В подборке есть два сверла Ø31,75 мм с разными посадками — КМ3 и КМ4."
    ],
    [
      "Як перевірити посадку",
      "Как проверить посадку"
    ],
    [
      "Спочатку звірте позначення шпинделя або втулки. Великий діаметр конуса КМ2 становить 17,780 мм, КМ3 — 23,825 мм. Діаметр різальної частини не визначає номер конуса. Якщо потрібна втулка, перевірте обидва конуси і доступну висоту над заготовкою.",
      "Сначала сверьте маркировку шпинделя или втулки. Большой диаметр конуса КМ2 составляет 17,780 мм, КМ3 — 23,825 мм. Диаметр режущей части не определяет номер конуса. Если нужна втулка, проверьте оба конуса и доступную высоту над заготовкой."
    ],
    [
      "04924",
      "04403",
      "04393",
      "04618",
      "04617"
    ],
    "konus-morze-rozmiry",
    [
      "Таблиця розмірів КМ0–КМ6",
      "Таблица размеров КМ0–КМ6"
    ]
  ],
  [
    "sverdla-r6m5k5",
    [
      "Кобальтові свердла Р6М5К5 по металу",
      "Кобальтовые свёрла Р6М5К5 по металлу"
    ],
    [
      "Свердла Р6М5К5 для роботи зі сталлю. Порівняйте діаметри, довжину й тип хвостовика. Ціни та залишки вказані для кожного артикула.",
      "Свёрла Р6М5К5 для работы со сталью. Сравните диаметры, длину и тип хвостовика. Цены и остатки указаны для каждого артикула."
    ],
    [
      "Коли обирати Р6М5К5",
      "Когда выбирать Р6М5К5"
    ],
    [
      "Кобальт підвищує теплостійкість швидкорізальної сталі. Для нержавійки додатково перевірте геометрію заточування, жорсткість затиску й охолодження. Коротке свердло зазвичай жорсткіше. Подовжене потрібне, якщо стандартного не вистачає для доступу або глибини.",
      "Кобальт повышает теплостойкость быстрорежущей стали. Для нержавейки дополнительно проверьте геометрию заточки, жёсткость крепления и охлаждение. Короткое сверло обычно жёстче. Удлинённое выбирают, когда стандартного не хватает для доступа или глубины."
    ],
    [
      "05186",
      "05780",
      "05383",
      "04169"
    ],
    "stal-r6m5-ta-r6m5k5",
    [
      "Порівняти Р6М5 та Р6М5К5",
      "Сравнить Р6М5 и Р6М5К5"
    ]
  ]
];
const esc = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export const selectionPath = (slug, ru) => (ru ? '/ru' : '') + '/selection/' + slug + '.html';

export function buildSelections(dir, site, products) {
  const urls = [];
  const stock = new Map(products.map(p => [p.sku, p]));
  for (const [slug, titles, intros, headings, notes, codes, article, labels] of selections) {
    const items = codes.map(code => stock.get('FLK-' + code)).filter(p => p && p.qty > 0);
    if (!items.length) throw Error('Update empty selection ' + slug);
    for (const ru of [false,true]) {
      const t = pair => pair[Number(ru)];
      const prefix = ru ? '/ru' : '';
      const lang = ru ? 'ru' : 'uk';
      const url = selectionPath(slug, ru);
      const title = t(titles);
      const description = t(intros);
      const alternate = selectionPath(slug, !ru);
      const links = items.map(p => prefix + '/products/' + p.sku.toLowerCase() + '.html');
      const guide = (ru && article === 'znyattia-zadyrok-borfrezoju' ? '/ru' : '') + '/articles/' + article + '.html' + (ru && article !== 'znyattia-zadyrok-borfrezoju' ? '?lang=ru' : '');
      const schema = {'@context':'https://schema.org','@type':'CollectionPage',url:site+url,name:title,inLanguage:lang,
        mainEntity:{'@type':'ItemList',numberOfItems:items.length,itemListElement:links.map((link,i)=>({'@type':'ListItem',position:i+1,url:site+link,name:items[i].sku}))}};
      const rows = items.map((p,i) => {
        const name = ru ? p.nameRu : p.nameUa;
        return `<div class="pick-row"><div><small>${esc(p.sku)}</small><a href="${links[i]}">${esc(name)}</a></div>
          <div class="pick-cost"><b>${p.price.toLocaleString(ru?'ru-UA':'uk-UA')} грн</b><span>${t(['В наявності','В наличии'])} · ${p.qty} шт.</span></div></div>`;
      }).join('\n');
      const other = selections.filter(x=>x[0]!==slug).map(([key,names])=>`<a href="${selectionPath(key,ru)}">${esc(t(names))}</a>`).join('\n');
      const html = `<!doctype html>
<html lang="${lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — ${t(['ціни','цены'])} | FLAKS</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${site+url}">
<link rel="alternate" hreflang="uk" href="${site+selectionPath(slug,false)}">
<link rel="alternate" hreflang="ru" href="${site+selectionPath(slug,true)}">
<link rel="alternate" hreflang="x-default" href="${site+selectionPath(slug,false)}">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website"><meta property="og:url" content="${site+url}">
<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/selection.css">
<script type="application/ld+json">${JSON.stringify(schema)}</script><script async src="/assets/ga.js"></script>
</head><body class="pick-guide"><header class="topbar"><a class="brand" href="${prefix || "/"}"><strong>FLAKS</strong></a>
<nav class="top-actions"><a href="${prefix}/catalog">Каталог</a><a href="/articles${ru?'?lang=ru':''}">${t(['Статті','Статьи'])}</a>
<a class="pick-lang" href="${alternate}" hreflang="${ru?'uk':'ru'}">${ru?'UA':'RU'}</a></nav></header>
<main class="seo-page"><header class="seo-hero"><p class="eyebrow">${t(['Підбір інструменту','Подбор инструмента'])}</p>
<h1>${esc(title)}</h1><p>${esc(description)}</p></header>
<section aria-label="${t(['Ціни та наявність','Цены и наличие'])}">${rows}</section>
<div class="article-body"><p>${t(['Ціни без ПДВ. Перед відправленням менеджер підтвердить залишок.','Цены без НДС. Перед отправкой менеджер подтвердит остаток.'])}</p>
<h2>${esc(t(headings))}</h2><p>${esc(t(notes))}</p><p><a href="${guide}">${esc(t(labels))} →</a></p>
<h2>${t(['Інші добірки','Другие подборки'])}</h2><nav class="pick-links">${other}</nav></div></main><script src="/assets/cart.js"></script><script src="/assets/motion.js"></script>
</body></html>
`;
      const out = join(dir,url.slice(1));
      mkdirSync(join(dir,prefix.slice(1),'selection'),{recursive:true});
      if (!existsSync(out) || readFileSync(out,'utf8') !== html) writeFileSync(out,html);
      urls.push(site+url);
    }
  }
  return urls;
}
