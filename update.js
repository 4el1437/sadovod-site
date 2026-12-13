// =====================================================================
//  Автообновление данных сайта.  Запуск:  node update.js   (или update.bat)
//  Берёт турниры из TOURNAMENTS в data.js, скачивает таблицы и матчи
//  и записывает результат в data-auto.js. Сыгранные матчи накапливаются:
//  если матч пропал с сайта-источника, он остаётся в истории.
// =====================================================================
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const DIR = __dirname;
const AUTO_FILE = path.join(DIR, "data-auto.js");

// ---------- загрузка конфигурации из data.js ----------
const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(DIR, "data.js"), "utf8") + "\n;this.TOURNAMENTS = TOURNAMENTS; this.TELEGRAM = typeof TELEGRAM !== 'undefined' ? TELEGRAM : null; this.VK = typeof VK_PUBLIC !== 'undefined' ? VK_PUBLIC : null; this.PLAYERS = PLAYERS;", ctx);
const TOURNAMENTS = ctx.TOURNAMENTS;

function loadPrev() {
  try {
    const txt = fs.readFileSync(AUTO_FILE, "utf8");
    return JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
  } catch { return { tournaments: {} }; }
}

// ---------- сеть ----------
const decode = (buf, ct = "") => {
  const head = ct + buf.slice(0, 2000).toString("latin1");
  return new TextDecoder(/charset=["']?(windows-1251|cp1251)/i.test(head) ? "windows-1251" : "utf-8").decode(buf);
};
// запасной путь — curl: с российского сервера t.me иногда «висит» на соединении у Node, а curl проходит
function curlGet(url, timeoutMs) {
  const { execFileSync } = require("child_process");
  const buf = execFileSync("curl", ["-sSfLg", "-m", String(Math.ceil(timeoutMs / 1000)), "-A", "Mozilla/5.0 (SadovodSiteUpdater)", "-H", "Accept-Language: ru,en", url],
    { maxBuffer: 50e6, stdio: ["ignore", "pipe", "pipe"] });
  return decode(buf);
}
async function get(url, tries = 3, timeoutMs = 90000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (SadovodSiteUpdater)", "Accept-Language": "ru,en" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return decode(Buffer.from(await res.arrayBuffer()), res.headers.get("content-type") || "");
    } catch (e) {
      last = e;
      if (!/^HTTP /.test(e.message)) try { return curlGet(url, Math.min(timeoutMs, 30000)); } catch (e2) { last = e2; }
      console.log(`   повтор ${i + 1}/${tries}: ${url} (${e.message})`);
    }
  }
  throw last;
}

const strip = (s) => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const num = (s) => { const n = parseInt(String(s).replace(/[^\d-]/g, ""), 10); return isNaN(n) ? null : n; };
const pad = (n) => String(n).padStart(2, "0");
const MONTHS_EN = ["january","february","march","april","may","june","july","august","september","october","november","december"];
const MONTHS_RU = ["январ","феврал","март","апрел","ма","июн","июл","август","сентябр","октябр","ноябр","декабр"];

// дата без года → ближайший разумный год
function guessYear(month, day) {
  const now = new Date();
  let y = now.getFullYear();
  const d = new Date(y, month, day);
  if (d - now > 200 * 864e5) y--; else if (now - d > 200 * 864e5) y++;
  return y;
}

// =====================================================================
//  GOALSTREAM
// =====================================================================
async function goalstream(t) {
  const base = "https://www.goalstream.org";
  const out = { standings: [], matches: [] };

  // 1) таблица — со страницы сезона
  const season = await get(`${base}/season/${t.goalstream.seasonId}`);
  const tbl = season.split("HomeStandingsCtrl")[1]?.split("</table>")[0] || "";
  for (const row of tbl.split("<tr").slice(2)) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
    if (cells.length < 6) continue;
    const team = strip(cells[1]);
    const v = cells.slice(2).map((c) => num(strip(c)));
    // колонки: И В [Н] П О
    const [p, w, d, l, pts] = v.length >= 5 ? v : [v[0], v[1], 0, v[2], v[3]];
    out.standings.push({ team, p, w, d, l, gf: null, ga: null, pts });
  }

  // 2) матчи — полный календарь сезона (JSON, которым пользуется сам сайт)
  const json = JSON.parse(await get(`${base}/widget?format=json&mod=gcore&name=subject-grouped-schedule&subject=gchampionship_season_${t.goalstream.seasonId}`));
  const all = [];
  for (const se of json.seasons || []) for (const [date, day] of Object.entries(se.dates || {})) for (const m of day.matchs || []) {
    const sc = strip((m.score && m.score.string) || '').match(/(\d+)\s*:\s*(\d+)/);
    all.push({ id: 'gs' + m.id, date, time: m.time || '', home: m.home.name, away: m.away.name, homeId: m.home.id, awayId: m.away.id,
      score: sc ? [+sc[1], +sc[2]] : null, venue: (m.stadium && m.stadium.name) || '', link: base + m.href });
  }
  // JSON-виджет отдаёт только ~10 ближайших матчей — старые игры (и их мячи в таблице) терялись.
  // Полный календарь сезона — HTML-виджет расписания; добавляем из него матчи, которых нет в JSON.
  try {
    const html = await get(`${base}/widget?new_template=1&mod=gchampionship&name=schedule&subject=gchampionship_season_${t.goalstream.seasonId}`);
    const EN = ["january","february","march","april","may","june","july","august","september","october","november","december"];
    const known = new Set(all.map((m) => m.id));
    let date = "";
    for (const part of html.split(/(?=<div class="b-vs__content-header date">)|(?=<tr>)/)) {
      const d = part.match(/b-vs__content-header date">\s*<span>\s*(\d{1,2}) ([^\s,<]+),? (\d{4})/);
      if (d) { // «3 November 2026» или «3 ноября 2026» — смотря какой язык отдал сайт
        const mo = d[2].toLowerCase(), i = EN.indexOf(mo) >= 0 ? EN.indexOf(mo) : ["января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"].indexOf(mo);
        date = i >= 0 ? `${d[3]}-${pad(i + 1)}-${pad(d[1])}` : "";
        continue;
      }
      const href = part.match(/href="(\/match\/(\d+)\/\w+)"/);
      const clubs = [...part.matchAll(/href="\/club\/(\d+)" class="club_link"[^>]*>([^<]+)</g)];
      if (!href || clubs.length < 2 || !date || known.has("gs" + href[2])) continue;
      const sc = strip(part.split("td-score-vs")[1]?.split("</td>")[0] || "").match(/(\d+)\s*:\s*(\d+)/);
      known.add("gs" + href[2]);
      all.push({ id: "gs" + href[2], date, time: part.match(/match-time[^>]*>(\d{1,2}:\d{2})/)?.[1] || "",
        home: strip(clubs[0][2]), away: strip(clubs[1][2]), homeId: +clubs[0][1], awayId: +clubs[1][1],
        score: sc ? [+sc[1], +sc[2]] : null, venue: strip(part.match(/href="\/stadium\/\d+"[^>]*>([^<]+)</)?.[1] || ""), link: base + href[1] });
    }
  } catch (e) { console.log(`   полный календарь не загрузился (${e.message}) — мячи только по последним матчам`); }
  // мячи забитые/пропущенные для таблицы — считаем по всем сыгранным матчам
  const goals = {};
  for (const m of all) if (m.score) {
    (goals[m.home] ||= [0, 0]); (goals[m.away] ||= [0, 0]);
    goals[m.home][0] += m.score[0]; goals[m.home][1] += m.score[1];
    goals[m.away][0] += m.score[1]; goals[m.away][1] += m.score[0];
  }
  for (const r of out.standings) if (goals[r.team]) [r.gf, r.ga] = goals[r.team];
  out.matches = all.filter((m) => m.homeId === t.goalstream.clubGid || m.awayId === t.goalstream.clubGid)
    .map(({ homeId, awayId, ...m }) => m);
  return out;
}

// =====================================================================
//  KRASFB.RU — сайт Федерации футбола Красноярска. Те же сезоны goalstream,
//  но готовым HTML: полное расписание (с временем и стадионом) и таблица с мячами.
//  goalstream JSON отдаёт только ~10 ближайших матчей лиги, а HTML-виджет часто
//  не отвечает — без krasfb пропадали наши будущие игры.
// =====================================================================
const RU_MON = ["января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"];
async function krasfb(t) {
  const id = t.goalstream.seasonId, base = "https://krasfb.ru";
  const out = { standings: [], matches: [] };
  for (const kind of ["y", "n"]) { // y — сыгранные, n — предстоящие
    const html = await get(`${base}/matches/${id}/${kind}`, 2);
    for (const day of html.split('class="schedule-day-card').slice(1)) {
      const d = day.match(/schedule-day-title[^>]*>\s*(\d{1,2})\s+(\S+)\s+(\d{4})/);
      const mi = d ? RU_MON.indexOf(d[2].toLowerCase()) : -1;
      if (mi < 0) continue;
      const date = `${d[3]}-${pad(mi + 1)}-${pad(d[1])}`;
      const table = day.split('class="d-block d-md-none')[0]; // только десктопная таблица, карточки — дубль
      for (const row of table.split("<tr").slice(1)) {
        const home = strip(row.match(/team-home-sm">([^<]*)</)?.[1] || ""), away = strip(row.match(/team-away-sm">([^<]*)</)?.[1] || "");
        if (!home || !away) continue;
        const res = strip(row.split("result-cell-sm")[1]?.replace(/^[^>]*>/, "") || "");
        const upcoming = /result-upcoming|fa-clock/.test(row); // у предстоящих в этой ячейке время «18:00», не счёт
        const sc = !upcoming && res.match(/(\d+)\s*:\s*(\d+)(?!\d)/), tm = upcoming && res.match(/(\d{1,2}:\d{2})/);
        const pen = !upcoming && res.match(/пен\.?\s*(\d+)\s*:\s*(\d+)/i); // «4:4 (пен.5:6)»
        const round = strip(row.match(/tour-badge-sm">([^<]*)</)?.[1] || "").replace(/Тур/, "тур").replace(/Финал/, "финал");
        out.matches.push({ id: `kf-${date}-${home}-${away}`, date, time: tm ? tm[1] : "", home, away,
          score: sc ? [+sc[1], +sc[2]] : null, ...(pen ? { pens: [+pen[1], +pen[2]] } : {}),
          venue: strip(row.match(/stadium-cell-sm">([\s\S]*?)<\/td>/)?.[1] || ""), link: t.source, round });
      }
    }
  }
  // таблица: № Команда И В Н П ВП ПП З-П РГ О
  try {
    const st = await get(`${base}/stages/${id}`, 2);
    for (const row of st.split("<tr").slice(1)) {
      const c = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => strip(x[1]));
      const zp = c.find((x) => /^\d+\s*-\s*\d+$/.test(x));
      if (c.length < 10 || !zp || !c[1]) continue;
      const [gf, ga] = zp.split("-").map(Number);
      // ВП / ПП — победы и поражения по пенальти (стоят перед З-П)
      const zi = c.indexOf(zp), pens = zi >= 8 ? { wp: num(c[zi - 2]), lp: num(c[zi - 1]) } : {};
      out.standings.push({ team: c[1], p: num(c[2]), w: num(c[3]), d: num(c[4]), l: num(c[5]), ...pens, gf, ga, pts: num(c[c.length - 1]) });
    }
  } catch (e) { console.log(`   таблица krasfb не загрузилась (${e.message})`); }
  out.matches = out.matches.filter((m) => m.home === t.team || m.away === t.team);
  return out;
}

// город и кубок: goalstream + krasfb. Таблица — из krasfb (там сразу мячи), матчи — объединяем.
const mkey = (m) => `${m.date}|${m.home}|${m.away}`;
async function cityLeague(t) {
  let gs = null, kf = null;
  try { gs = await goalstream(t); } catch (e) { console.log(`   goalstream: ${e.message}`); }
  try { kf = await krasfb(t); } catch (e) { console.log(`   krasfb: ${e.message}`); }
  if (!gs && !kf) throw new Error("ни goalstream, ни krasfb не ответили");
  const matches = [...(gs?.matches || [])], seen = new Set(matches.map(mkey));
  for (const m of kf?.matches || []) {
    const hit = matches.find((x) => mkey(x) === mkey(m));
    if (hit) { if (!hit.time) hit.time = m.time; if (!hit.venue) hit.venue = m.venue; if (!hit.round) hit.round = m.round; if (!hit.score) hit.score = m.score; if (m.pens && !hit.pens) hit.pens = m.pens; }
    else if (!seen.has(mkey(m))) { seen.add(mkey(m)); matches.push(m); }
  }
  return { standings: kf?.standings.length ? kf.standings : gs?.standings || [], matches };
}

// =====================================================================
//  VSPORT.SU (ФБЛ). Скрипты сайт не пускает, поэтому основной путь —
//  сохранённые страницы лиги в папке fbl/ (Ctrl+S в браузере → загрузить на GitHub).
//  Если сайт вдруг ответит напрямую — берём и его. Все страницы объединяются.
//  На странице: таблица (№ ▲ «Команда» И В Н П М О) и «РАСПИСАНИЕ ИГР» по дням:
//    «А» - «Б» - 8:22 (4:11) Голы: Фамилия Имя (Ассистент), мин (счёт) ... Лучший игрок матча: ...
//    «А» - «Б» Стадион. Адрес: ... Время начала матча 19:00 Судья: ...
// =====================================================================
const RU_MONTHS_GEN = ["января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"];

function vsText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&laquo;/g, "«").replace(/&raquo;/g, "»")
    .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<")
    .replace(/[​-‍﻿]/g, "").replace(/\s+/g, " ");
}

// «Мустафин Артур» → «Артур Мустафин»
const swapName = (s) => { const p = s.trim().split(/\s+/); return p.length === 2 ? `${p[1]} ${p[0]}` : s.trim(); };

function parseVsport(html, t, src) {
  const txt = vsText(html);
  const aliases = [t.team, ...(t.vsport.aliases || [])].map((a) => a.toLowerCase());
  const isUs = (name) => aliases.includes(name.replace(/[«»"]/g, "").trim().toLowerCase());
  const clean = (s) => s.replace(/[«»]/g, "").trim();

  // --- таблица ---
  const standings = [];
  const tbl = txt.split(/РАСПИСАНИЕ ИГР/i)[0];
  for (const m of tbl.matchAll(/(\d+) [▲▼►=]? ?«([^»]+)» (\d+) (\d+) (\d+) (\d+) (\d+):(\d+) (\d+)/g)) {
    const team = clean(m[2]);
    standings.push({ team: isUs(team) ? t.team : team, p: +m[3], w: +m[4], d: +m[5], l: +m[6], gf: +m[7], ga: +m[8], pts: +m[9] });
  }

  // --- расписание по дням ---
  const matches = [];
  const sched = txt.split(/РАСПИСАНИЕ ИГР:?/i)[1]?.split(/Комментировать могут/i)[0] || "";
  const dayRe = /(Понедельник|Вторник|Среда|Четверг|Пятница|Суббота|Воскресенье)\.? (\d{1,2}) ([а-я]+):?/gi;
  const days = [...sched.matchAll(dayRe)];
  days.forEach((d, i) => {
    const mo = RU_MONTHS_GEN.indexOf(d[3].toLowerCase());
    if (mo < 0) return;
    const date = `${guessYear(mo, +d[2])}-${pad(mo + 1)}-${pad(d[2])}`;
    const body = sched.slice(d.index + d[0].length, days[i + 1]?.index ?? sched.length);
    // каждая игра начинается с «А» - «Б»
    const games = [...body.matchAll(/«([^»]+)» ?[-–] ?«([^»]+)»/g)];
    games.forEach((g, j) => {
      const chunk = body.slice(g.index + g[0].length, games[j + 1]?.index ?? body.length);
      const home = clean(g[1]), away = clean(g[2]);
      const usHome = isUs(home), usAway = isUs(away);
      if (!usHome && !usAway) return;
      const sc = chunk.match(/^\s*[-–]?\s*(\d+):(\d+)/);
      const time = chunk.match(/Время начала матча (\d{1,2}):(\d{2})/);
      const venue = chunk.match(/^\s*([^.]{3,80}?)\. Адрес/)?.[1]?.trim() || "";
      const m = {
        id: `vs-${date}-${usHome ? away : home}`, date, time: time ? `${pad(time[1])}:${time[2]}` : "",
        home: usHome ? t.team : home, away: usAway ? t.team : away,
        score: sc ? [+sc[1], +sc[2]] : null, venue, link: t.source, round: "",
      };
      // голы: «Фамилия Имя (Ассистент), 12 (0:1)»
      const gl = chunk.split(/Голы:/i)[1]?.split(/Лучший игрок|Наказание/i)[0];
      if (sc && gl) {
        m.goals = [];
        let prev = [0, 0];
        for (const e of gl.matchAll(/([^,()]+?)\s*(?:\(([^)]*)\))?\s*,\s*(\d+)\s*\((\d+):(\d+)\)/g)) {
          const s = [+e[4], +e[5]];
          const homeScored = s[0] > prev[0];
          prev = s;
          const oursScored = usHome ? homeScored : !homeScored;
          const ourScore = usHome ? `${s[0]}:${s[1]}` : `${s[1]}:${s[0]}`;
          if (!oursScored) { m.goals.push({ score: ourScore, opp: true, min: +e[3] }); continue; }
          const scorer = e[1].trim();
          m.goals.push({ score: ourScore, min: +e[3], scorer: /автогол/i.test(scorer) ? "Автогол" : swapName(scorer), assist: e[2] ? swapName(e[2]) : null });
        }
        const best = chunk.match(/Лучший игрок матча:\s*([^(]+?)\s*\(/)?.[1];
        if (best) m.mvp = swapName(best);
      }
      matches.push(m);
    });
  });
  return { standings, matches, src };
}

async function vsport(t) {
  const pages = [];
  // 1) сохранённые страницы из папки fbl/ (по времени изменения: новые важнее)
  const dir = path.join(DIR, t.vsport.dir || "fbl");
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((f) => /\.html?$/i.test(f))
      .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => a.at - b.at)) {
      const buf = fs.readFileSync(path.join(dir, f.f));
      const head = buf.slice(0, 3000).toString("latin1");
      pages.push({ html: new TextDecoder(/charset=["']?(windows-1251|cp1251)/i.test(head) ? "windows-1251" : "utf-8").decode(buf), src: f.f });
    }
  }
  // 2) страницы с сайта. vsport каждую неделю выкладывает НОВЫЙ пост лиги с новым адресом
  //    (…liga-202627/, …liga-2026272765/, …), старые остаются со своей неделей. Поэтому смотрим
  //    список постов (t.vsport.list) и берём все, чей адрес начинается с t.vsport.prefix.
  //    Пост на следующую неделю бывает без таблицы — тогда из него берётся только расписание.
  const urls = [];
  if (t.vsport.list && t.vsport.prefix) {
    try {
      const list = await get(t.vsport.list, 2);
      for (const m of list.matchAll(/href=['"]([^'"]+)['"]/g))
        if (m[1].includes("/" + t.vsport.prefix) && !urls.includes(m[1])) urls.push(m[1]); // в списке новые — первыми
      console.log(`   постов лиги в списке vsport: ${urls.length}`);
    } catch (e) { console.log(`   список постов vsport не загрузился (${e.message})`); }
  }
  for (const u of t.vsport.urls || []) if (!urls.includes(u)) urls.push(u); // из настроек — как запасные (старее найденных)
  for (const [i, url] of urls.reverse().entries()) { // от старых к новым
    try { pages.push({ html: await get(url, 2), src: url, rank: 1000 + i }); }
    catch (e) { console.log(`   vsport: ${url.split("/").slice(-2, -1)[0]} не загрузился (${e.message})`); }
  }
  if (!pages.length) throw new Error("нет страниц: ни vsport, ни сохранённых в папке fbl/");
  pages.forEach((p, i) => { p.rank ??= i; }); // сохранённые файлы — старше скачанных

  const out = { standings: [], matches: [] };
  const byId = new Map();
  const parsed = [];
  for (const p of pages) {
    try { parsed.push({ r: parseVsport(p.html, t, p.src), rank: p.rank }); }
    catch (e) { console.log(`   не разобрал страницу ${p.src}: ${e.message}`); }
  }
  // таблица — со страницы, где больше всего сыгранных игр (при равенстве — с более новой)
  const played = (r) => r.standings.reduce((n, x) => n + x.p, 0);
  const best = parsed.filter((x) => x.r.standings.length).sort((a, b) => played(a.r) - played(b.r) || a.rank - b.rank).pop();
  if (best) out.standings = best.r.standings;
  // матчи — со всех страниц, от старых к новым: новая страница уточняет время и место, счёт не теряется
  for (const { r } of parsed.sort((a, b) => a.rank - b.rank))
    for (const m of r.matches) byId.set(m.id, { ...byId.get(m.id), ...m, goals: m.goals || byId.get(m.id)?.goals, score: m.score || byId.get(m.id)?.score || null });
  out.matches = [...byId.values()];
  return out;
}

// =====================================================================
//  TELEGRAM (t.me/s/<канал> — публичная лента)
//  Шапка матча: пост с «Садовод» + ключевое слово турнира (TELEGRAM.rules).
//  Голы: посты вида «5:2 Имя Фамилия (Ассистент)». Счёт всегда «наши:соперник»,
//  пост со счётом без фамилии = гол соперника.
// =====================================================================
const TG_CACHE = path.join(DIR, "tg-cache.json");
const unhtml = (s) => s.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&#33;/g, "!").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// Посты канала откуда получится: телеграм → ветка «live» на GitHub → сохранённые посты.
// С сервера Timeweb t.me часто не открывается (таймаут), а GitHub открывается:
// .github/workflows/live.yml читает телеграм с серверов GitHub и кладёт tg-cache.json в ветку «live».
// Если t.me не ответил, 5 минут его не трогаем (маркер во временной папке), чтобы онлайн
// не ждал таймаутов каждые 15 секунд. quick — одна попытка с коротким таймаутом (для live.js).
const TG_DOWN = path.join(require("os").tmpdir(), "sadovod-tg-down");
async function tgPostsAny(cfg, { quick = false } = {}) {
  let error = null;
  let downAt = 0;
  try { downAt = fs.statSync(TG_DOWN).mtimeMs; } catch {}
  if (Date.now() - downAt > 5 * 6e4) {
    try {
      const posts = await tgPosts(cfg, quick ? 1 : 5);
      try { fs.unlinkSync(TG_DOWN); } catch {}
      return { posts, via: "telegram" };
    } catch (e) {
      error = e.message.split("\n").pop();
      fs.writeFileSync(TG_DOWN, error);
    }
  } else error = "телеграм недоступен (повтор через 5 минут)";
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(TG_CACHE, "utf8")); } catch {}
  const sorted = () => Object.values(cache).sort((a, b) => a.id - b.id);
  try {
    const { execFileSync } = require("child_process");
    const git = (...a) => execFileSync("git", a, { cwd: DIR, timeout: 30000, maxBuffer: 256e6, stdio: ["ignore", "pipe", "ignore"] }).toString();
    git("fetch", "-q", "origin", "+live:refs/remotes/origin/live");
    const remote = JSON.parse(git("show", "origin/live:tg-cache.json"));
    for (const [id, p] of Object.entries(remote)) if (+id >= cfg.fromPost) cache[id] = p;
    fs.writeFileSync(TG_CACHE, JSON.stringify(cache));
    return { posts: sorted(), via: "github", error };
  } catch {}
  if (!Object.keys(cache).length) throw new Error(error);
  return { posts: sorted(), via: "cache", error };
}

async function tgPosts(cfg, tries = 5) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(TG_CACHE, "utf8")); } catch {}
  if (!Object.values(cache).some((p) => p.photos)) cache = {}; // старый формат кэша без фото — перечитать всё
  const known = Object.keys(cache).map(Number);
  const stopAt = Math.max(cfg.fromPost - 1, known.length ? Math.max(...known) - 40 : 0); // перечитываем последние ~40 постов (правки)
  let before = null;
  for (let page = 0; page < 60; page++) {
    const html = await get(`https://t.me/s/${cfg.channel}${before ? "?before=" + before : ""}`, tries, tries > 1 ? 15000 : 10000);
    const ids = [];
    for (const p of html.split('data-post="').slice(1)) {
      const id = +p.split('"')[0].split("/")[1];
      if (!id) continue;
      ids.push(id);
      const text = unhtml(p.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/)?.[1] || "").trim();
      const dt = p.match(/datetime="([^"]+)"/)?.[1] || "";
      const photos = [...p.matchAll(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/g)].map((m) => m[1]);
      // ссылки, спрятанные под словом («Ссылка на трансляцию» → vk.ru/wall…) и в превью ссылки
      const block = p.split('class="tgme_widget_message_footer')[0];
      const links = [...new Set([...block.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => unhtml(m[1])).filter((u) => !/^https?:\/\/(t\.me|telegram\.org)\//.test(u)))];
      if (id >= cfg.fromPost) cache[id] = { id, dt, text, photos, links };
    }
    if (!ids.length) break;
    const min = Math.min(...ids);
    if (min <= stopAt || (before && min >= before)) break;
    before = min;
  }
  fs.writeFileSync(TG_CACHE, JSON.stringify(cache));
  return Object.values(cache).sort((a, b) => a.id - b.id);
}

// «📅 Дата: 8 ноября 2026 года ⏰ Время: 18:00 📍 Место: МСК «Сопка»» → {date, time, venue}
function announceInfo(text) {
  const out = {};
  const d = text.match(/(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)(?:\s+(\d{4}))?/i);
  if (d) {
    const mo = RU_MONTHS_GEN.indexOf(d[2].toLowerCase());
    out.date = `${d[3] || guessYear(mo, +d[1])}-${pad(mo + 1)}-${pad(d[1])}`;
  }
  const t = text.match(/(?:⏰|🕐|🕑|🕒|🕓|🕔|🕕|🕖|🕗|🕘|🕙|🕚|🕛|время)[^\d\n]{0,12}(\d{1,2}):(\d{2})/i) || text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (t) out.time = `${pad(t[1])}:${t[2]}`;
  const v = text.split("\n").find((l) => /🏟|📍|место:/i.test(l));
  if (v) out.venue = v.replace(/🏟️?|📍|место:?/gi, "").replace(/[«»]/g, (c) => c).trim();
  return out;
}

// ссылка на трансляцию (VK видео/лайв, YouTube, Twitch)
const STREAM_RE = /https?:\/\/(?:(?:m\.)?vk\.(?:com|ru)\/(?:video|live|clip)[^\s]*|vkvideo\.ru\/[^\s]+|(?:www\.|m\.)?youtube\.com\/[^\s]+|youtu\.be\/[^\s]+|(?:www\.)?twitch\.tv\/[^\s]+)/i;

function tgMatches(posts, cfg) {
  const rules = cfg.rules.map((r) => ({ ...r, re: new RegExp(r.match, "i") }));
  const local = (dt) => new Date(new Date(dt).getTime() + cfg.tz * 36e5).toISOString(); // время Красноярска
  const res = [];
  const prevData = loadPrev();
  // пост VK «wall-…_N» с видео → ссылка на само видео (из data-auto.js)
  const vkVideo = new Map((prevData.vk?.posts || []).filter((x) => x.video?.link).map((x) => [String(x.id), x.video.link]));
  const lc = (s) => (s || "").toLowerCase().replace(/ё/g, "е");
  // В один день бывает два матча (город + ФБЛ), и оба анонса выходят ДО первой игры.
  // Поэтому пост со счётом относим не к последнему анонсу, а к матчу, который идёт в момент поста:
  // начатый и не законченный, иначе — с самым ранним началом в окне [начало − 45 мин; начало + 4 ч].
  const kick = (m) => (m.date && m.time ? Date.parse(`${m.date}T${m.time}:00Z`) - cfg.tz * 36e5 : null);
  const inWindow = (m, at, before, after) => {
    const k = kick(m);
    if (k != null) return at >= k - before && at <= k + after;
    if (m.date) return m.date === local(new Date(at).toISOString()).slice(0, 10);
    return at - m.hdrAt < 12 * 36e5; // анонс без даты — ближайшие 12 часов
  };
  const byKick = (a, b) => (kick(a) ?? a.hdrAt) - (kick(b) ?? b.hdrAt);
  let last = null; // последний анонсированный матч — запасной вариант, если по времени ничего не подошло
  const active = (at) => {
    const open = res.filter((m) => !m.done && inWindow(m, at, 45 * 6e4, 4 * 36e5));
    return open.find((m) => m.goals.length) || open.sort(byKick)[0] || (last && !last.done ? last : null);
  };
  // «Состав на матч» выкладывают за 0,5–3 часа до начала: ближайший ещё не начавшийся матч;
  // «СОСТАВ НА МАТЧ ФБЛ» / «… С СИАЛом» — подсказка, к какому из двух
  const lineupTarget = (at, flat) => {
    let open = res.filter((m) => !m.done && inWindow(m, at, 8 * 36e5, 60 * 6e4)).sort(byKick);
    const hint = open.filter((m) => (m.t && rules.some((r) => r.t === m.t && r.re.test(flat))) || lc(flat).includes(lc(m.opponent).slice(0, 4)));
    if (hint.length) open = hint;
    return open[0] || (last && !last.done ? last : null);
  };
  // «Матч окончен, ничья», а счёт неравный — значит, по ходу выложили серию пенальти
  // (посты каждые ~20 секунд в конце). Основное время — счёт перед этой серией.
  const finish = (m, p, text) => {
    m.done = true;
    m.endAt = p.dt;
    if (!m.score || m.score[0] === m.score[1] || !/ничь|пенал|послематч/i.test(text)) return;
    const gs = m.goals.filter((g) => !g.fin);
    let s = gs.length - 1;
    while (s > 0 && Date.parse(gs[s].at) - Date.parse(gs[s - 1].at) < 90e3) s--;
    const base = s > 0 ? gs[s - 1].score.split(":").map(Number) : [0, 0];
    if (s >= gs.length - 1 || base[0] !== base[1]) return;
    const shoot = new Set(gs.slice(s));
    m.pens = [m.score[0] - base[0], m.score[1] - base[1]];
    m.goals = m.goals.filter((g) => !shoot.has(g));
    m.score = base;
  };
  const streamOf = (p, flat) => {
    const st = flat.match(STREAM_RE)?.[0] || (p.links || []).find((u) => STREAM_RE.test(u));
    if (st) return st;
    const w = (p.links || []).map((u) => u.match(/vk\.(?:com|ru)\/wall-?\d+_(\d+)/)).find(Boolean);
    return w ? vkVideo.get(w[1]) || w.input : null;
  };
  for (const p of posts) {
    const flat = p.text.replace(/\s+/g, " ");
    const at = Date.parse(p.dt);
    // картинка «Состав на матч» → к ближайшему матчу (до проверки шапки: такой пост может её повторять)
    if (/состав на/i.test(flat) && p.photos?.length) { const lm = lineupTarget(at, flat); if (lm) lm.lineupPost = { id: p.id, photo: p.photos[0] }; }
    // шапка матча
    const rule = /садовод/i.test(flat) && rules.find((r) => r.re.test(flat));
    // соперник: «Садовод - Соперник» или наоборот «ФК Соперник - ФК Садовод»
    const opp = flat.match(/САДОВОД\s*(?:🆚|vs|-|–)\s*([^💥⚽️❗📆📅🏆\n]+?)(?:\s*[💥⚽️❗]|\s+\d|\s+🏆|\s+📅|\s+📆|$)/i)
      || flat.match(/(?:^|[❗️⚽️💥\s])([^❗️⚽️💥📆📅🏆\n«»-]{2,40}?)\s*(?:🆚|vs|-|–)\s*(?:ФК\s*)?«?САДОВОД/i);
    // анонс без названия турнира («ФК Садовод - ФК ФАВОРИТ, 📆 11 ноября») — турнир возьмём из шапки матча
    const bare = !rule && opp && announceInfo(p.text).date;
    if ((rule || bare) && opp) {
      const opponent = opp[1].replace(/[«»"]/g, "").replace(/[^\p{L}\p{N})]+$/u, "").trim(); // хвостовые эмодзи («Кобра☄️») — прочь
      const round = flat.match(/(1\/\d+ финала|\d+ тур|финал|полуфинал)/i)?.[1] || "";
      const info = announceInfo(p.text);
      // повторный анонс того же матча (другим постом, без турнира и т.п.) — дополняет уже известный
      const day = local(p.dt).slice(0, 10);
      const near = (d) => !d || Math.abs(Date.parse(d) - Date.parse(day)) <= 3 * 864e5;
      let cur = res.find((m) => !m.done && lc(m.opponent) === lc(opponent) && near(m.date) && (!info.date || !m.date || m.date === info.date));
      if (!cur) {
        cur = { t: rule ? rule.t : null, opponent, round, goals: [], score: null, date: "", time: "", venue: "", done: false, post: p.id, announced: false, hdrAt: at };
        res.push(cur);
      }
      last = cur;
      if (rule && !cur.t) cur.t = rule.t;
      // анонс: дата, время, место (повторные анонсы дополняют пустые поля)
      if (info.date) { cur.date ||= info.date; cur.announced = true; }
      if (info.time) cur.time ||= info.time;
      if (info.venue) cur.venue ||= info.venue;
      if (round && !cur.round) cur.round = round;
      // ссылка на эфир часто прямо в шапке: «ФК ФАВОРИТ - ФК Садовод … https://vk.ru/live-…»
      const hs = streamOf(p, flat);
      if (hs && !cur.stream) cur.stream = hs;
      continue;
    }
    const cur = active(at);
    if (!cur) continue;
    // ссылка на трансляцию (VK видео/лайв, YouTube, Twitch) — первая найденная
    const st = streamOf(p, flat);
    if (st && !cur.stream) cur.stream = st;
    // счёт «10:5»; опечатки «10.5», «10-5» — только если это ровно +1 гол к прошлому счёту (а не дата «15.11»)
    const g0 = flat.match(/^\s*(\d+)\s*([:.,\-–;])\s*(\d+)\b\s*(.*)$/);
    const pv = cur.score || [0, 0];
    const g = g0 && (g0[2] === ":" || (+g0[1] === pv[0] + 1 && +g0[3] === pv[1]) || (+g0[1] === pv[0] && +g0[3] === pv[1] + 1))
      ? [g0[0], g0[1], g0[3], g0[4]] : null;
    if (g) {
      const [ours, theirs] = [+g[1], +g[2]];
      const prev = cur.score || [0, 0];
      if (!cur.date) { const l = local(p.dt); cur.date = l.slice(0, 10); }
      // «8:8 Матч окончен» — итоговый счёт, а не один гол
      if (/матч (закончен|окончен)/i.test(g[3])) {
        if (ours === prev[0]) for (let k = prev[1] + 1; k <= theirs; k++) cur.goals.push({ score: `${ours}:${k}`, opp: true, post: p.id, at: p.dt, fin: true }); // время поста — конец матча, не время гола
        cur.score = [ours, theirs];
        finish(cur, p, flat);
        continue;
      }
      // минута гола, если её написали в посте: «5:1 13' Андрей Суздаль (Ярослав Ромашин)» или «… 13 мин»
      const mr = /(?:^|\s)(\d{1,2})\s*(?:'|’|′|мин\.?)(?=\s|$)/i;
      const min = g[3].match(mr) ? +g[3].match(mr)[1] : undefined;
      const rest = g[3].replace(mr, " ").trim();
      const nm = rest.match(/^([^(]*?)\s*(?:\(\s*([^)]*?)\s*\))?\s*$/);
      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const scorer = norm(nm?.[1]) || null, assist = norm(nm?.[2]) || null;
      // тот же счёт ещё раз, но с другим автором — исправление прошлого поста («4:1 Прокофьев» → «4:1 Суздаль»)
      const same = scorer && ours === prev[0] && theirs === prev[1] && cur.goals.findLast((x) => x.score === `${ours}:${theirs}` && !x.opp);
      if (same) {
        Object.assign(same, { scorer, assist, post: p.id }, min != null ? { min } : {});
        continue;
      }
      if (ours > prev[0]) {
        cur.goals.push({ score: `${ours}:${theirs}`, scorer, assist, post: p.id, at: p.dt, min });
      } else if (theirs > prev[1]) {
        cur.goals.push({ score: `${ours}:${theirs}`, opp: true, post: p.id, at: p.dt, min });
      }
      cur.score = [ours, theirs];
      continue;
    }
    if (/матч (закончен|окончен)/i.test(flat)) finish(cur, p, flat);
  }
  // анонс без названия турнира («ФК Садовод - МК24-Дзержинец, 📆 6 декабря») — турнир ищем
  // в расписаниях турниров: у кого в эти дни (±3 дня) матч с этим соперником
  for (const m of res) if (!m.t && m.date) {
    for (const [tid, td] of Object.entries(prevData.tournaments || {})) {
      if ((td.matches || []).some((x) => (lc(x.home) === lc(m.opponent) || lc(x.away) === lc(m.opponent)) && Math.abs(Date.parse(x.date) - Date.parse(m.date)) <= 3 * 864e5)) { m.t = tid; break; }
    }
  }
  return res.filter((m) => m.t && (m.goals.length || m.done || m.announced)).map(({ done, hdrAt, ...m }) => ({ ...m, finished: done }));
}

// =====================================================================
//  VK (официальный API). Нужен сервисный ключ доступа — положите его в файл
//  vk-token.txt рядом со скриптом (или в переменную окружения VK_TOKEN).
//  Берём: посты стены (текст, фото, видео/клипы) и фотоальбомы.
// =====================================================================
function vkToken() {
  if (process.env.VK_TOKEN) return process.env.VK_TOKEN.trim();
  try { return fs.readFileSync(path.join(DIR, "vk-token.txt"), "utf8").trim(); } catch { return null; }
}

async function vkApi(method, params, token) {
  const qs = new URLSearchParams({ ...params, access_token: token, v: "5.199", lang: "ru" });
  const j = JSON.parse(await get(`https://api.vk.ru/method/${method}?${qs}`));
  if (j.error) throw new Error(`VK ${method}: ${j.error.error_msg}`);
  return j.response;
}

const bestPhoto = (p) => {
  const s = [...(p.sizes || [])].sort((a, b) => b.width * b.height - a.width * a.height);
  return { big: s[0]?.url, small: (s.find((x) => x.width <= 640) || s[0])?.url };
};
const bestImg = (arr) => [...(arr || [])].sort((a, b) => b.width - a.width)[0]?.url;

async function vk(cfg, token) {
  const owner = -Math.abs(cfg.groupId);
  const from = new Date(cfg.fromDate).getTime() / 1000;
  const posts = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const r = await vkApi("wall.get", { owner_id: owner, count: 100, offset }, token);
    for (const p of r.items) {
      if (p.date < from) { if (!p.is_pinned) offset = 1e9; continue; }
      const att = [...(p.attachments || []), ...(p.copy_history?.[0]?.attachments || [])];
      const photos = att.filter((a) => a.type === "photo").map((a) => bestPhoto(a.photo)).filter((x) => x.big);
      const v = att.find((a) => a.type === "video")?.video;
      const text = (p.text || p.copy_history?.[0]?.text || "").replace(/\[(club|id)\d+\|([^\]]+)\]/g, "$2").trim();
      if (!text && !photos.length && !v) continue;
      posts.push({
        id: p.id, date: new Date(p.date * 1000).toISOString(), text, photos,
        video: v ? { title: v.title, image: bestImg(v.image) || bestImg(v.first_frame), clip: v.type === "short_video" || /clip/.test(v.type || ""), link: `https://vk.ru/video${v.owner_id}_${v.id}` } : null,
        link: `https://vk.ru/wall${owner}_${p.id}`,
      });
    }
    if (offset + 100 >= r.count) break;
  }
  let albums = [];
  try {
    const a = await vkApi("photos.getAlbums", { owner_id: owner, need_covers: 1, photo_sizes: 1 }, token);
    albums = a.items.filter((x) => x.size > 0 && x.id > 0).map((x) => ({
      id: x.id, title: x.title, size: x.size, updated: new Date((x.updated || x.created) * 1000).toISOString(),
      cover: bestImg(x.sizes) || x.thumb_src, link: `https://vk.ru/album${owner}_${x.id}`,
    }));
  } catch (e) { console.log("   альбомы:", e.message); }
  return { posts, albums };
}

// =====================================================================
//  VK БЕЗ КЛЮЧА: официальный виджет сообщества (widget_community.php) отдаёт
//  последние ~10 постов прямо в HTML. Забираем их и накапливаем между запусками.
// =====================================================================
const decodeEnt = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");

async function vkWidget(cfg) {
  const url = `https://vk.com/widget_community.php?app=0&width=600px&_ver=1&gid=${cfg.groupId}&mode=4&wide=1&height=4000`;
  const res = await fetch(url, {
    // простой UA: на «неполный» Chrome UA VK отвечает заглушкой «Ваш браузер устарел»
    headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "ru-RU,ru", Referer: "https://4el1437.github.io/" },
    signal: AbortSignal.timeout(90000),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const html = new TextDecoder(/1251/.test(res.headers.get("content-type") || "") ? "windows-1251" : "utf-8").decode(buf);
  const owner = -Math.abs(cfg.groupId);
  const posts = [];
  for (const p of html.split(`id="post${owner}_`).slice(1)) {
    const id = +p.match(/^\d+/)?.[0];
    const ts = +(p.match(/data-date="?(\d{9,})/) || p.match(/time="(\d{9,})/) || [])[1];
    if (!id || !ts) continue;
    const raw = p.match(/class="wall_post_text"[^>]*>([\s\S]*?)<\/div>/)?.[1] || "";
    const text = decodeEnt(raw.replace(/<a[^>]*class="[^"]*(?:wall_post_more|PostTextMore)[^"]*"[\s\S]*?<\/a>/g, "")
      .replace(/<br\s*\/?>/g, "\n").replace(/<img[^>]*alt="([^"]*)"[^>]*>/g, "$1").replace(/<[^>]+>/g, "")).replace(/\s*Показать (?:ещё|полностью)…?\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const imgs = [...p.matchAll(/background-image:\s*url\(([^)]+)\)/g)].map((m) => decodeEnt(m[1].replace(/['"]/g, "")));
    const vhref = p.match(/href="(\/(?:video|clip)-?\d+_\d+)[^"]*"/)?.[1];
    const vtitle = decodeEnt(p.match(/class="a post_video_title"[^>]*>([^<]*)/)?.[1] || "");
    const isVideo = !!vhref || /page_post_thumb_video/.test(p);
    posts.push({
      id, date: new Date(ts * 1000).toISOString(), text,
      photos: isVideo ? [] : imgs.map((u) => ({ big: u, small: u })),
      video: isVideo ? { title: vtitle, image: imgs[0] || "", clip: /\/clip/.test(vhref || ""), link: vhref ? `https://vk.ru${vhref}` : `https://vk.ru/wall${owner}_${id}` } : null,
      link: `https://vk.ru/wall${owner}_${id}`,
    });
  }
  if (!posts.length) throw new Error("виджет VK не вернул постов");
  return posts;
}

// =====================================================================
//  СОСТАВЫ НА МАТЧ: OCR картинки из поста «Состав на матч» (tesseract.js).
//  Распознаём два варианта (как есть + увеличенный ч/б с инверсией), объединяем,
//  ищем фамилии из PLAYERS с допуском на ошибки распознавания.
//  Результат кэшируется в lineups.json по номеру поста — каждая картинка распознаётся один раз.
// =====================================================================
const LINEUP_CACHE = path.join(DIR, "lineups.json");
const normRu = (s) => s.toUpperCase().replace(/Ё/g, "Е").replace(/[^А-ЯA-Z0-9 ]/g, " ");
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function namesInText(text, players) {
  const words = normRu(text).split(/\s+/).filter((w) => w.length >= 3);
  return players.filter((p) => {
    const sur = normRu(p.name.split(" ").slice(-1)[0]).trim();
    const tol = sur.length >= 8 ? 2 : sur.length >= 5 ? 1 : 0;
    return words.some((w) => lev(w, sur) <= tol || (w.length >= 5 && sur.startsWith(w) && w.length >= sur.length - 3));
  }).map((p) => p.name);
}
async function ocrLineup(url, players) {
  const { createWorker } = require("tesseract.js");
  const Jimp = require("jimp");
  const buf = Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(60000) })).arrayBuffer());
  const img = await Jimp.read(buf);
  img.scale(2.5).greyscale().contrast(0.4);
  img.scan(0, 0, img.bitmap.width, img.bitmap.height, function (x, y, i) {
    const v = this.bitmap.data[i] > 170 ? 0 : 255; // белый текст → чёрный на белом
    this.bitmap.data[i] = this.bitmap.data[i + 1] = this.bitmap.data[i + 2] = v;
  });
  const bw = await img.getBufferAsync(Jimp.MIME_PNG);
  const worker = await createWorker("rus", 1, { cachePath: path.join(DIR, ".ocr-cache") });
  // Шаблон с двумя столбцами и крупными номерами: в режиме по умолчанию («один блок текста»)
  // tesseract путает строки и находит 3–4 фамилии. Читаем в нескольких режимах и объединяем:
  // 3 — автоматическая разметка, 11 — разрозненный текст (ещё и на уменьшенной картинке —
  // курсив крупным кеглем он читает хуже).
  const texts = [];
  const read = async (psm, b) => { try { await worker.setParameters({ tessedit_pageseg_mode: psm }); texts.push((await worker.recognize(b)).data.text); } catch {} };
  await read("3", buf);
  await read("3", bw);
  await read("11", bw);
  await read("11", await img.clone().scale(0.5).getBufferAsync(Jimp.MIME_PNG));
  await worker.terminate();
  return [...new Set(texts.flatMap((t) => namesInText(t, players)))];
}

// =====================================================================
async function main() {
  const prev = loadPrev();
  const result = { updated: new Date().toISOString(), tournaments: {} };
  for (const t of TOURNAMENTS) {
    const old = prev.tournaments?.[t.id] || { standings: [], matches: [] };
    process.stdout.write(`▶ ${t.name} … `);
    try {
      const fresh = t.goalstream ? await cityLeague(t) : t.vsport ? await vsport(t) : { standings: [], matches: [] };
      // слияние матчей: новые данные важнее, старые сыгранные сохраняем
      const byId = new Map(old.matches.map((m) => [m.id, m]));
      for (const m of fresh.matches) byId.set(m.id, { ...byId.get(m.id), ...m, score: m.score || byId.get(m.id)?.score || null });
      // один и тот же матч мог прийти и с goalstream (gs…), и с krasfb (kf-…) в разные запуски — оставляем gs
      // и несыгранный kf-матч, пропавший из расписания (перенесли) — тоже убираем
      const freshIds = new Set(fresh.matches.map((m) => m.id));
      if (t.goalstream) for (const [id, m] of byId) if (id.startsWith("kf-") && !m.score && !freshIds.has(id) && fresh.matches.some((x) => x.id.startsWith("kf-"))) byId.delete(id);
      // (goalstream с сервера часто не отвечает, и его запись остаётся старой, без счёта — счёт и пенальти
      //  из krasfb переносим в неё, иначе сыгранный матч терялся вместе с удалённым дублем)
      if (t.goalstream) for (const [id, m] of byId) {
        if (!id.startsWith("kf-")) continue;
        const twin = [...byId.values()].find((x) => x !== m && mkey(x) === mkey(m));
        if (!twin) continue;
        if (!twin.score && m.score) twin.score = m.score;
        if (!twin.pens && m.pens) twin.pens = m.pens;
        byId.delete(id);
      }
      result.tournaments[t.id] = {
        standings: fresh.standings.length ? fresh.standings : old.standings,
        matches: [...byId.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)),
        ok: true, at: result.updated,
      };
      console.log(`ок: команд в таблице ${result.tournaments[t.id].standings.length}, матчей ${result.tournaments[t.id].matches.length}`);
    } catch (e) {
      console.log("ОШИБКА:", e.message, "— оставлены прошлые данные");
      result.tournaments[t.id] = { ...old, ok: false, error: e.message };
    }
  }
  // --- Telegram: голы и передачи ---
  if (ctx.TELEGRAM) {
    process.stdout.write(`▶ Telegram @${ctx.TELEGRAM.channel} … `);
    try {
      // t.me с сервера часто не открывается (таймаут) — тогда посты из ветки «live» (их собирает GitHub),
      // а если и она недоступна — уже скачанные из tg-cache.json (см. tgPostsAny)
      const { posts, via, error } = await tgPostsAny(ctx.TELEGRAM);
      if (via === "github") process.stdout.write(`телеграм недоступен (${error}), посты из ветки live … `);
      if (via === "cache") process.stdout.write(`телеграм и ветка live недоступны (${error}), разбираю сохранённые посты … `);
      result.telegram = { matches: tgMatches(posts, ctx.TELEGRAM), ok: via !== "cache", via, at: result.updated, ...(error ? { error } : {}) };
      // составы на матч: распознаём картинки (один раз на пост, результат в lineups.json)
      let lc = {};
      try { lc = JSON.parse(fs.readFileSync(LINEUP_CACHE, "utf8")); } catch {}
      for (const m of result.telegram.matches) {
        if (!m.lineupPost) continue;
        const key = String(m.lineupPost.id);
        if (!lc[key]) {
          try {
            lc[key] = { names: await ocrLineup(m.lineupPost.photo, ctx.PLAYERS), at: result.updated };
            console.log(`\n   состав (пост ${key}, ${m.t}, ${m.opponent}): ${lc[key].names.length} чел.`);
          } catch (e) { console.log(`\n   не удалось распознать состав ${key}: ${e.message}`); continue; }
        }
        m.lineup = lc[key].names;
      }
      fs.writeFileSync(LINEUP_CACHE, JSON.stringify(lc, null, 1));
      const n = result.telegram.matches.reduce((s, m) => s + m.goals.filter((g) => !g.opp).length, 0);
      console.log(`ок: постов ${posts.length}, матчей ${result.telegram.matches.length}, наших голов ${n}`);
    } catch (e) {
      console.log("ОШИБКА:", e.message, "— оставлены прошлые данные");
      result.telegram = { ...(prev.telegram || { matches: [] }), ok: false, error: e.message };
    }
  }

  // --- VK: фото, видео, клипы ---
  if (ctx.VK) {
    const token = vkToken();
    process.stdout.write(`▶ VK ${ctx.VK.screenName} … `);
    if (!token) {
      // без ключа — через виджет сообщества, накапливая посты между запусками
      try {
        const fresh = await vkWidget(ctx.VK);
        const from = new Date(ctx.VK.fromDate).getTime();
        const byId = new Map((prev.vk?.posts || []).map((p) => [p.id, p]));
        for (const p of fresh) byId.set(p.id, p);
        const posts = [...byId.values()].filter((p) => new Date(p.date).getTime() >= from).sort((a, b) => b.date.localeCompare(a.date));
        result.vk = { posts, albums: prev.vk?.albums || [], ok: true, at: result.updated, via: "widget" };
        console.log(`ок (виджет): новых/обновлённых ${fresh.length}, всего постов ${posts.length}`);
      } catch (e) {
        console.log("ОШИБКА виджета:", e.message, "— оставлены прошлые данные");
        result.vk = { ...(prev.vk || { posts: [], albums: [] }), ok: false, error: e.message };
      }
    } else {
      try {
        result.vk = { ...(await vk(ctx.VK, token)), ok: true, at: result.updated };
        console.log(`ок: постов ${result.vk.posts.length}, альбомов ${result.vk.albums.length}`);
      } catch (e) {
        console.log("ОШИБКА:", e.message, "— оставлены прошлые данные");
        result.vk = { ...(prev.vk || { posts: [], albums: [] }), ok: false, error: e.message };
      }
    }
  }

  // перезаписываем файл только если изменились сами данные (метки времени не считаются),
  // чтобы бот не делал коммит каждые 20 минут впустую
  // Статус источника (ok/error) тоже не считается: телеграм с сервера то открывается, то нет,
  // и каждое такое мигание давало коммит + деплой сайта каждые 10 минут без новых данных
  const stripTimes = (o) => JSON.stringify(o, (k, v) => (["updated", "at", "error", "ok"].includes(k) ? undefined : v));
  if (prev.tournaments && stripTimes(prev) === stripTimes(result)) {
    console.log("Данные не изменились — data-auto.js не трогаю");
    return;
  }
  fs.writeFileSync(AUTO_FILE,
    "// Файл создаётся автоматически скриптом update.js — не редактируйте вручную.\n" +
    "// Ручные правки делайте в data.js (MANUAL_MATCHES / MANUAL_STANDINGS).\n" +
    "const AUTO = " + JSON.stringify(result, null, 1) + ";\n");
  console.log("Сохранено в data-auto.js");
}
// live.js берёт отсюда разбор телеграма, не запуская полное обновление
if (require.main === module) main();
module.exports = { ctx, tgPosts, tgPostsAny, tgMatches, loadPrev };
