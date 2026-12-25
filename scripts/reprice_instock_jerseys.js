#!/usr/bin/env node
/**
 * Массовое снижение цен СТРОГО для категории «Джерси» со статусом «В наличии».
 * Убирает зашитую доставку:
 *   - BYN: -10 BYN (не допускается <= 0)
 *   - RUB: -575 ₽ с округлением до ближайшего числа на 90:
 *          Math.round((price - 575 + 10) / 100) * 100 - 10
 *
 * Использование:
 *   node scripts/reprice_instock_jerseys.js --dry-run
 *   node scripts/reprice_instock_jerseys.js --apply
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const PRODUCTS_PATH = path.join(ROOT_DIR, 'products.json');
const MARKER_PATH = path.join(__dirname, 'reprice_instock_jerseys.applied.json');

const args = new Set(process.argv.slice(2));
const isDryRun = args.has('--dry-run');
const isApply = args.has('--apply');

if ((isDryRun && isApply) || (!isDryRun && !isApply)) {
  console.error('Укажите ровно один флаг: --dry-run или --apply');
  console.error('Пример: node scripts/reprice_instock_jerseys.js --dry-run');
  process.exit(1);
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function isTargetProduct(p) {
  return (
    p &&
    p.cat === 'jersey' &&
    p.stock === 'В наличии' &&
    !p.sold
  );
}

function calcNewByn(oldByn) {
  if (typeof oldByn !== 'number' || !Number.isFinite(oldByn)) {
    throw new Error(`Некорректная цена BYN: ${oldByn}`);
  }
  const next = oldByn - 10;
  if (next <= 0) {
    throw new Error(`Новая цена BYN <= 0 (${oldByn} -> ${next})`);
  }
  return next;
}

function calcNewRub(oldRub) {
  if (typeof oldRub !== 'number' || !Number.isFinite(oldRub)) {
    throw new Error(`Некорректная цена RUB: ${oldRub}`);
  }
  const next = Math.round((oldRub - 575 + 10) / 100) * 100 - 10;
  if (next <= 0) {
    throw new Error(`Новая цена RUB <= 0 (${oldRub} -> ${next})`);
  }
  return next;
}

function main() {
  if (fs.existsSync(MARKER_PATH)) {
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(MARKER_PATH, 'utf8'));
    } catch (_) {}
    if (isApply) {
      console.error(
        `ОСТАНОВЛЕНО: скрипт уже применялся ранее (${marker?.appliedAt || 'дата неизвестна'}, обновлено товаров: ${marker?.count ?? '?'}).`
      );
      console.error(`Файл-маркер защиты: ${MARKER_PATH}`);
      console.error('Повторный запуск запрещён, чтобы цены не снизились дважды.');
      process.exit(2);
    } else {
      console.warn(
        `[ВНИМАНИЕ] Найден маркер предыдущего запуска (${marker?.appliedAt || 'дата неизвестна'}). Режим --dry-run ничего не меняет.`
      );
    }
  }

  const raw = fs.readFileSync(PRODUCTS_PATH, 'utf8');
  const sourceHash = sha256(raw);
  const products = JSON.parse(raw);

  if (!Array.isArray(products)) {
    throw new Error('products.json должен содержать JSON-массив');
  }

  const changes = [];
  const untouchedBreakdown = {};

  const updated = products.map((item) => {
    if (!isTargetProduct(item)) {
      const key = `${item.cat || '?'} | ${item.stock || '?'}`;
      untouchedBreakdown[key] = (untouchedBreakdown[key] || 0) + 1;
      return item;
    }

    const oldByn = item.byn;
    const oldRub = item.rub;
    const newByn = calcNewByn(oldByn);
    const newRub = typeof oldRub === 'number' && oldRub > 0 ? calcNewRub(oldRub) : oldRub;

    changes.push({
      id: item.id,
      title: item.title,
      oldByn,
      oldRub,
      newByn,
      newRub,
    });

    const clone = { ...item, byn: newByn };
    if (typeof oldRub === 'number' && oldRub > 0) {
      clone.rub = newRub;
    }
    return clone;
  });

  console.log(`Режим: ${isDryRun ? 'DRY-RUN (без перезаписи файла)' : 'APPLY (перезапись products.json)'}`);
  console.log(`Всего товаров в базе: ${products.length}`);
  console.log(`Затронуто (Джерси + В наличии): ${changes.length}`);
  console.log('Не затронуто:', untouchedBreakdown);
  console.log('');
  console.log('Первые 10 товаров:');
  console.log('| # | Название | Было (BYN / ₽) -> Стало (BYN / ₽) |');
  console.log('|---|----------|-------------------------------------|');
  changes.slice(0, 10).forEach((c, idx) => {
    const titleSafe = String(c.title).replace(/\|/g, '/');
    console.log(
      `| ${idx + 1} | ${titleSafe} | ${c.oldByn} BYN / ${c.oldRub} ₽ -> ${c.newByn} BYN / ${c.newRub} ₽ |`
    );
  });

  if (isDryRun) {
    console.log('');
    console.log('DRY-RUN завершён. Файл products.json НЕ изменён.');
    return;
  }

  // Сохраняем в том же формате, что и bot/worker.js: JSON.stringify(P, null, 1)
  const nextRaw = JSON.stringify(updated, null, 1);
  const tmpPath = `${PRODUCTS_PATH}.tmp`;
  fs.writeFileSync(tmpPath, nextRaw, 'utf8');
  fs.renameSync(tmpPath, PRODUCTS_PATH);

  const markerData = {
    appliedAt: new Date().toISOString(),
    productsFile: 'products.json',
    sourceSha256: sourceHash,
    resultSha256: sha256(nextRaw),
    count: changes.length,
    changes,
  };
  fs.writeFileSync(MARKER_PATH, JSON.stringify(markerData, null, 2) + '\n', 'utf8');

  console.log('');
  console.log(`APPLY завершён: обновлено ${changes.length} товаров в products.json.`);
  console.log(`Записан маркер защиты от повторного запуска: ${MARKER_PATH}`);
}

main();
