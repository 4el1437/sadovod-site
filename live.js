// =====================================================================
//  Онлайн матча. Запускается на сервере (server/run-live.sh) и в .github/workflows/live.yml.
//  Читает свежие посты телеграм-канала и пишет live.json (матчи за вчера/сегодня/завтра:
//  счёт, голы с авторами, ссылка на трансляцию). Сайт подтягивает его каждую минуту.
//
//  node live.js           — обновить live.json
//  node live.js --window  — есть ли сейчас матч: печатает «until=<unix-время конца окна>» или ничего
// =====================================================================
const fs = require("fs");
const path = require("path");
const { ctx, tgPostsAny, tgMatches, loadPrev } = require("./update.js");

const TZ = (ctx.TELEGRAM?.tz ?? 7) * 36e5;
const BEFORE = 40 * 6e4;   // окно открывается за 40 минут до начала
const AFTER = 3 * 36e5;    // и длится до 3 часов после начала (если матч не закончился раньше)
const AFTER_END = 10 * 6e4; // после «Матч окончен» ещё 10 минут (поправки в постах)

const kday = (ms) => new Date(ms + TZ).toISOString().slice(0, 10); // дата по Красноярску
const startOf = (m) => m.date && m.time ? Date.parse(`${m.date}T${m.time}:00Z`) - TZ : null;

// via: откуда посты — telegram (сам канал), github (ветка «live», если t.me не открылся), cache (сохранённые)
let via = null;
async function liveMatches() {
  let posts = [];
  try { ({ posts, via } = await tgPostsAny(ctx.TELEGRAM, { quick: true })); }
  catch (e) { if (!process.argv.includes("--window")) throw e; } // окно матча определится и по одному расписанию
  const now = Date.now();
  const days = [kday(now - 864e5), kday(now), kday(now + 864e5)];
  const ms = tgMatches(posts, ctx.TELEGRAM).filter((m) => days.includes(m.date));
  // время окончания = пост «Матч окончен» (последний пост матча со счётом)
  for (const m of ms) if (m.finished) m.endedAt = m.goals.at(-1)?.at || null;
  return ms;
}

// все известные матчи с датой и временем: из data-auto.js + анонсы в телеграме
function scheduled(tg) {
  const prev = loadPrev();
  const list = [];
  for (const [t, d] of Object.entries(prev.tournaments || {})) for (const m of d.matches || []) if (!m.score) list.push({ t, date: m.date, time: m.time });
  for (const m of tg) list.push({ t: m.t, date: m.date, time: m.time, finished: m.finished, endedAt: m.endedAt });
  return list;
}

async function main() {
  const tg = await liveMatches();
  if (process.argv.includes("--window")) {
    const now = Date.now();
    let until = 0;
    for (const m of scheduled(tg)) {
      const s = startOf(m);
      if (!s || now < s - BEFORE || now > s + AFTER) continue;
      // матч из телеграма уже закончился — окно закрывается через 10 минут после финального поста
      // (в один день бывает два матча — берём тот, что начинался в пределах 1,5 ч от этого)
      const fin = tg.find((x) => x.t === m.t && x.date === m.date && x.finished && Math.abs((startOf(x) ?? s) - s) < 90 * 6e4);
      const end = fin ? (Date.parse(fin.endedAt) || now) + AFTER_END : s + AFTER;
      if (end > now) until = Math.max(until, Math.floor(end / 1000));
    }
    if (until) console.log(`until=${until}`);
    return;
  }
  const out = { at: new Date().toISOString(), via, matches: tg };
  fs.writeFileSync(path.join(__dirname, "live.json"), JSON.stringify(out));
  const n = tg.map((m) => `${m.t} ${m.opponent} ${m.score ? m.score.join(":") : "—"}${m.finished ? " (конец)" : ""}`).join("; ");
  console.log(`live.json (${via}): ${n || "матчей рядом нет"}`);
}
main().catch((e) => { console.error("live.js:", e.message); process.exit(1); });
