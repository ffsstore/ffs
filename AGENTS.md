# Правила деплоя и работы с репозиторием (`ffs-main`)

## Критическое правило: `products.json`

**НИКОГДА не коммить и не перезаписывай `products.json` локальной копией.**
Этот файл обновляется живым ботом напрямую на GitHub (`origin/main`).
- Никогда не используй `git add .` или `git add -A`.
- Перед любым коммитом всегда приводи локальный `products.json` к актуальному состоянию с `origin/main`.

## Автоматический деплой после правок

### 1. Изменения в `bot/worker.js` → деплой в Cloudflare Workers
После любых правок в `bot/worker.js` автоматически запускай деплой из папки `bot`:
```powershell
cd bot
npx.cmd wrangler deploy
```
*(На Windows в PowerShell используй `npx.cmd`, чтобы не упираться в политику выполнения скриптов `npx.ps1`.)*

### 2. Изменения в `index.html` или `bot/worker.js` → пуш в GitHub (`origin main`)
После любых правок в `index.html` или `bot/worker.js` автоматически выкатывай изменения в GitHub:
1. Подтяни актуальное состояние удалённой ветки и обнови `products.json` с `origin/main`:
   ```powershell
   git fetch origin
   git checkout origin/main -- products.json
   ```
2. Добавь в индекс **только** изменённые файлы кода (например, `index.html`, `bot/worker.js` — без `products.json`):
   ```powershell
   git add index.html bot/worker.js
   git commit -m "<краткое описание изменений>"
   ```
3. Перебазируй коммит поверх свежего `origin/main` (чтобы не конфликтовать с коммитами живого бота в `products.json`) и запушь:
   ```powershell
   git pull --rebase origin main
   git push origin main
   ```
