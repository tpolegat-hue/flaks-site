import test from 'node:test';
import assert from 'node:assert/strict';
import { displayPrice, buildDescription, buildMetaDescription, parseSpecs } from '../seo-spec.mjs';

test('keep kopecks in both languages and distinguish the shop from the manufacturer', () => {
  const p = {nameUa:'Мітчик М6 Польща',nameRu:'Метчик М6 Польша',categorySlug:'metchiki',sku:'FLK-TEST',price:57.5,qty:4};
  const spec = parseSpecs(p);
  assert.equal(displayPrice(9.2), '9,20');
  assert.equal(displayPrice(700), '700');
  for (const lang of ['ua', 'ru']) {
    const description = buildDescription(p, spec, lang);
    assert.ok(description.includes('57,50 грн'));
    assert.ok(buildMetaDescription(p, spec, lang).includes('57,50 грн'));
    assert.doesNotMatch(description, /Производитель: Польша|Виробник: Польща/);
  }
  assert.equal(parseSpecs({...p, nameRu: 'Станок фрезерный'}).brand, '');
});
