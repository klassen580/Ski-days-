# Ski Days - notes for Claude sessions

Static PWA on GitHub Pages (served from `main`). Also served at https://skidays.goflywx.workers.dev by the
`skidays` Cloudflare Worker, which proxies GitHub Pages (a separate address = separate on-device data). Keep all
app URLs relative so both addresses work. No build step, no package.json, no framework.

## Layout
- `index.html` - the entire app (HTML + CSS + JS, ~3.9k lines). User data lives in the browser's
  localStorage, never in the repo. Snow report UI: `officialFor`, `applyOfficial`, `loadOfficial`,
  `sourceLine` (search "Official hill reports").
- `sw.js` - service worker. `SHELL` lists precached files; `CACHE` is the cache version.
- `snow-report.json` - bot-written data (see below). Shape: `{source, generated, errors{}, hills{id: {...}}}`.
  The page reads `hills[id]` fields like `updated`, `new24_cm`, `new48_cm`, `base_cm`, `mid_cm`,
  `overnight_cm`, `lifts_open/total`, `closed`, `source_name`. Only ever *add* optional fields.
- `garmin/` - bot-written; `status.json` is plain, `*.bin` are encrypted. Do not change the
  encryption or secrets handling in `scripts/garmin_sync.py`.
- `scripts/scrape_snow.py` - hill scraper, standard library only. Hill ids in `HILLS` must match
  the hill ids in `index.html`.
- `tests/` - `test_scrape_snow.py` + `fixtures/` (synthetic HTML), `smoke.js`, `check_sw_shell.js`.

## Workflows
- `snow-reports.yml` - hourly. Scraper validates each hill (`problems()`); failed or implausible
  hills keep previous values with `stale`, `stale_since`, `error`. Exits 1 if all hills fail or one
  is stale > 48 h (`STALE_LIMIT_H`), but only in the daily `ALARM_HOUR` (8 am Mountain) run, so one email a day; the save step still runs. Writes the file only when hills or the
  set of error keys change (`same_content()`), so timestamps alone don't create commits.
- `garmin-sync.yml` - twice daily, needs repo secrets.
- Pow alerts + live reports are NOT a GitHub workflow: `worker/alerts.js` is a Cloudflare Worker (`skidays-alerts` on
  goflywx.workers.dev, KV `skidays-alerts-subs`, VAPID key as Worker secret, cron `*/10 * * * *`). Every 10 min it
  re-reads Lake Louise + Sunshine, plus 4 of the 12 OnTheSnow hills in rotation (each ~every 30 min), into KV
  (`live:<id>`; `live:status` logs the last run). These are JS ports of `scrape_snow.py`'s readers and `parse()`;
  keep them in step (`tests/test_worker.py` compares them on the fixtures). Deploy = upload the file through the
  Cloudflare API with `keep_bindings`;
  `GET /report` = snow-report.json with those on top, which the app loads first. GitHub's hourly cron is often
  hours late, which is why this exists. The app subscribes
  through it (Settings → Pow alerts); it reads `snow-report.json` and sends Web Push. Redeploy through the Cloudflare
  API after editing the file. The service worker shows the notification (`push` event in `sw.js`).
- `check.yml` - pytest, SHELL check, Playwright smoke test. Ignores data-only commits.
- Both bots commit straight to `main`; expect to rebase on frequent "Update hill snow reports" commits.

## Rules
- **Bump `CACHE` in `sw.js`** (`skidays-vN` -> `vN+1`) whenever you change `index.html` or any
  file in `SHELL`, and add any new precached file to `SHELL`.
- Don't hand-edit `snow-report.json` or `garmin/` except to fix a broken bot write.
- Keep the scraper dependency-free (it runs with plain `python3` in Actions).
- No secrets or personal info in the repo; the site and repo are public.
- Security: `index.html` has a Content-Security-Policy meta tag. If you add a new outside service, add its origin to
  `connect-src` (or `img-src`). Always `esc()` anything user- or link-supplied before putting it in HTML, including
  `href` values; shared trip links (`#trip=`) are untrusted input. `tests/features.js` checks this.
- A day can have extra hills in `day.also` (array of hill ids); use `dayHills(d)` when counting hills.

## Run tests
```sh
python3 -m pytest -q tests
node tests/check_sw_shell.js
node tests/smoke.js        # needs `playwright` + Chromium (`npx playwright install chromium`)
node tests/features.js     # security + feature regressions
```
Serve locally: `python3 -m http.server 8000`.
