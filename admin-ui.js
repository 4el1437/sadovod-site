// =====================================================================
//  АДМИНКА (admin.html): поправить счёт и голы, отметить, кто сыграл матч,
//  удалить лишний матч или добавить новый.
//  Правки лежат в admin.js (объект ADMIN), app.js применяет их поверх всех
//  автоматических данных. Сохранение — коммит admin.js в репозиторий через GitHub API
//  (нужен личный токен GitHub с правом записи в этот репозиторий; хранится только в этом браузере).
//  На fcsadovod.ru правки появляются через ~10 минут (сервер забирает main), на github.io — через 1–2.
// =====================================================================
(() => {
  const REPO = LIVE.repo, FILE = "admin.js", BRANCH = "main", TOKEN_KEY = "sadovod-admin-token";
  const app = $("#app");
  let token = store.get(TOKEN_KEY) || "";
  let sha = null;        // версия admin.js на GitHub, поверх которой сохраняем
  let savedJson = null;  // что лежит на GitHub — чтобы показать «есть несохранённые правки»
  let filter = "all", showOld = false;
  const lc = (s) => String(s || "").toLowerCase();
  const tourName = (id) => TBY[id]?.short || id;
  const oppOf = (m) => (m.home === m.us ? m.away : m.home) || "";
  const keyOf = (m) => adminKey(TBY[m.t], m);
  const entryOf = (key) => ADMIN.matches.find((x) => lc(x.key) === lc(key));
  const dirty = () => savedJson !== null && JSON.stringify(ADMIN) !== savedJson;
  ADMIN.matches ||= []; ADMIN.hidden ||= [];

  // ---------- GitHub ----------
  const b64e = (s) => { let bin = ""; for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b); return btoa(bin); };
  const b64d = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  async function gh(method, body) {
    const url = `https://api.github.com/repos/${REPO}/contents/${FILE}` + (method === "GET" ? `?ref=${BRANCH}&t=${Date.now()}` : "");
    const r = await fetch(url, { method, cache: "no-store", body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(body ? { "Content-Type": "application/json" } : {}) } });
    if (r.status === 404 && method === "GET") return null;
    if (!r.ok) {
      const msg = (await r.json().catch(() => ({}))).message || "";
      throw new Error(r.status === 401 ? "токен не подходит (неверный или просрочен)"
        : r.status === 403 || r.status === 404 ? "у токена нет права записи в репозиторий " + REPO
        : r.status === 409 ? "файл на GitHub успел измениться — нажмите «Загрузить заново»" : `GitHub ответил ${r.status} ${msg}`);
    }
    return r.json();
  }
  const parse = (text) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const serialize = (a) => "// Правки из админки (admin.html). Руками не править — админка перезапишет файл целиком.\n"
    + `const ADMIN = ${JSON.stringify({ matches: a.matches, hidden: a.hidden }, null, 1)};\n`;
  function setAdmin(a) {
    ADMIN.matches = a.matches || []; ADMIN.hidden = a.hidden || [];
    rebuild();
  }
  async function pull() {
    const f = await gh("GET");
    sha = f?.sha || null;
    setAdmin(f ? parse(b64d(f.content)) : { matches: [], hidden: [] });
    savedJson = JSON.stringify(ADMIN);
  }
  async function push() {
    const r = await gh("PUT", { message: "Админка: правки матчей", branch: BRANCH, content: b64e(serialize(ADMIN)), ...(sha ? { sha } : {}) });
    sha = r.content.sha;
    savedJson = JSON.stringify(ADMIN);
  }
  window.addEventListener("beforeunload", (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } });

  // ---------- главный экран ----------
  function status(text, kind = "") { const el = $("#adm-status"); if (el) { el.textContent = text; el.className = "status " + kind; } }

  function render() {
    if (!token || savedJson === null) return renderLogin();
    const today = new Date(Date.now() + 7 * 36e5).toISOString().slice(0, 10);
    const list = ALL_MATCHES
      .filter((m) => filter === "all" || m.t === filter)
      .filter((m) => showOld || !m.date || m.date >= addDays(today, -21))
      .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.time || "").localeCompare(a.time || ""));
    const sc = (m) => (m.score ? `${m.score[0]}:${m.score[1]}` : m.liveScore ? `<span class="muted">${m.liveScore[0]}:${m.liveScore[1]} …</span>` : "—");
    const mark = (m) => m.adminNew ? `<span class="mark new">добавлен вручную</span>` : entryOf(keyOf(m)) ? `<span class="mark">правлен</span>` : "";
    app.innerHTML = `<h1>Админка</h1><p class="sub muted">Счёт, голы, кто сыграл, лишние и новые матчи. Ручные правки важнее данных из телеграма и с сайтов лиг.</p>
      <div class="card"><div class="bar">
        <select id="adm-t"><option value="all">Все турниры</option>${TOURNAMENTS.map((t) => `<option value="${t.id}" ${filter === t.id ? "selected" : ""}>${esc(t.short)}</option>`).join("")}</select>
        <label class="muted"><input type="checkbox" id="adm-old" ${showOld ? "checked" : ""}> старые матчи</label>
        <span class="grow"></span>
        <button id="adm-add">+ Добавить матч</button>
        <button id="adm-save" class="primary" ${dirty() ? "" : "disabled"}>${dirty() ? "Сохранить на сайт" : "Всё сохранено"}</button>
      </div><div id="adm-status" class="status"></div></div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Дата</th><th>Турнир</th><th>Матч</th><th>Счёт</th><th></th></tr></thead>
        <tbody>${list.map((m) => `<tr>
          <td>${esc(m.date ? fmtDate(m.date) : "без даты")}${m.time ? ` <span class="muted">${esc(m.time)}</span>` : ""}</td>
          <td>${esc(tourName(m.t))}</td>
          <td>${esc(m.home)} — ${esc(m.away)}${mark(m)}</td>
          <td>${sc(m)}</td>
          <td class="r"><button data-edit="${esc(m.key)}">Изменить</button> <button class="danger" data-del="${esc(m.key)}">Удалить</button></td></tr>`).join("")
          || `<tr><td colspan="5" class="muted">Матчей нет</td></tr>`}</tbody></table></div></div>
      ${ADMIN.hidden.length ? `<div class="card"><h3 style="margin-top:0">Удалённые матчи</h3><table><tbody>${ADMIN.hidden.map((k, i) => {
        const [t, d, opp] = k.split(":");
        return `<tr><td>${esc(d ? fmtDate(d) : "")}</td><td>${esc(tourName(t))}</td><td>${esc(opp || "")}</td><td class="r"><button data-unhide="${i}">Вернуть</button></td></tr>`; }).join("")}</tbody></table></div>` : ""}
      <div class="card muted">Токен GitHub сохранён в этом браузере. <button id="adm-reload">Загрузить заново</button> <button id="adm-logout">Выйти</button></div>`;

    $("#adm-t").onchange = (e) => { filter = e.target.value; render(); };
    $("#adm-old").onchange = (e) => { showOld = e.target.checked; render(); };
    $("#adm-add").onclick = () => openEditor(null);
    $("#adm-save").onclick = async () => {
      const b = $("#adm-save"); b.disabled = true; status("Сохраняю…");
      try { await push(); render(); status("Сохранено. На fcsadovod.ru появится в течение ~10 минут, на github.io — через 1–2 минуты.", "ok"); }
      catch (e) { b.disabled = false; status("Не сохранилось: " + e.message, "err"); }
    };
    $("#adm-reload").onclick = async () => {
      if (dirty() && !confirm("Несохранённые правки пропадут. Загрузить заново?")) return;
      try { await pull(); render(); status("Загружено с GitHub.", "ok"); } catch (e) { status(e.message, "err"); }
    };
    $("#adm-logout").onclick = () => { if (dirty() && !confirm("Несохранённые правки пропадут. Выйти?")) return; store.set(TOKEN_KEY, ""); token = ""; savedJson = null; render(); };
    app.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => openEditor(ALL_MATCHES.find((m) => m.key === b.dataset.edit))));
    app.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
      const m = ALL_MATCHES.find((x) => x.key === b.dataset.del);
      if (!confirm(`Удалить матч ${m.home} — ${m.away} (${fmtDate(m.date)}) с сайта?`)) return;
      const key = keyOf(m);
      ADMIN.matches = ADMIN.matches.filter((x) => lc(x.key) !== key);
      if (!m.adminNew) ADMIN.hidden.push(key); // добавленный вручную — просто убираем запись
      rebuild(); render();
    }));
    app.querySelectorAll("[data-unhide]").forEach((b) => (b.onclick = () => { ADMIN.hidden.splice(+b.dataset.unhide, 1); rebuild(); render(); }));
  }
  const addDays = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);

  function renderLogin() {
    app.innerHTML = `<h1>Админка</h1>
      <div class="card"><p>Для входа нужен личный токен GitHub с правом записи в репозиторий <b>${esc(REPO)}</b>. Он хранится только в этом браузере.</p>
      <ol class="muted">
        <li>GitHub → Settings → Developer settings → Personal access tokens → <b>Fine-grained tokens</b> → Generate new token.</li>
        <li>Repository access: <b>Only select repositories</b> → ${esc(REPO.split("/")[1])}.</li>
        <li>Permissions → Repository permissions → <b>Contents: Read and write</b>. Остальное не нужно.</li>
        <li>Скопировать токен (github_pat_…) и вставить сюда.</li>
      </ol>
      <div class="bar"><input id="adm-token" class="grow" type="password" placeholder="github_pat_…" value="${esc(token)}" autocomplete="off"><button id="adm-login" class="primary">Войти</button></div>
      <div id="adm-status" class="status"></div></div>`;
    const go = async () => {
      token = $("#adm-token").value.trim();
      if (!token) return;
      status("Проверяю…");
      try {
        await pull();
        // право записи проверяем сразу, а не при первом сохранении
        const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: { Authorization: `Bearer ${token}` } });
        const j = await r.json();
        if (!r.ok) throw new Error(r.status === 401 ? "токен не подходит" : "нет доступа к репозиторию " + REPO);
        if (j.permissions && !j.permissions.push) throw new Error("у токена нет права записи (Contents: Read and write)");
        store.set(TOKEN_KEY, token);
        render();
      } catch (e) { savedJson = null; status("Не получилось: " + e.message, "err"); }
    };
    $("#adm-login").onclick = go;
    $("#adm-token").onkeydown = (e) => { if (e.key === "Enter") go(); };
  }

  // ---------- редактор матча ----------
  function openEditor(m) {
    const isNew = !m;
    const t0 = m ? m.t : filter !== "all" ? filter : TOURNAMENTS[0].id;
    const team = TBY[t0].team;
    const home = m ? m.home === m.us : true;
    const ours = m?.score ? (home ? m.score : [m.score[1], m.score[0]]) : null;
    const lineup = m ? [...playedIn(m)].map(canon) : [];
    // голы: счёт в постах — «наши:соперник», порядок как в матче
    let goals = (m?.goals || []).map((g) => ({ opp: !!g.opp, own: !g.opp && /автогол/i.test(g.scorer || ""), scorer: g.opp ? "" : g.scorer || "", assist: g.assist || "", min: g.min != null && !g.est ? g.min : "", orig: g }));
    const players = PLAYERS.map((p) => p.name);
    const roster = [...new Set([...players, ...lineup])];

    const ov = document.createElement("div");
    ov.className = "adm adm-ov"; // .adm — общие стили полей и кнопок
    ov.innerHTML = `<div class="adm-ed">
      <h2>${isNew ? "Новый матч" : `${esc(m.home)} — ${esc(m.away)}`}</h2>
      <datalist id="adm-pl">${players.map((n) => `<option value="${esc(n)}">`).join("")}</datalist>
      <div class="grid2">
        <label>Турнир<select id="e-t" ${isNew ? "" : "disabled"}>${TOURNAMENTS.map((t) => `<option value="${t.id}" ${t.id === t0 ? "selected" : ""}>${esc(t.short)}</option>`).join("")}</select></label>
        <label>Соперник<input id="e-opp" value="${esc(m ? oppOf(m) : "")}" placeholder="Название команды"></label>
        <label>Дата<input id="e-date" type="date" value="${esc(m?.date || "")}"></label>
        <label>Время (Красноярск)<input id="e-time" type="time" value="${esc(m?.time || "")}"></label>
        <label>Мы играем<select id="e-home"><option value="1" ${home ? "selected" : ""}>дома (первыми)</option><option value="0" ${home ? "" : "selected"}>в гостях</option></select></label>
        <label>Счёт: наши : соперник<span class="score"><input id="e-s1" type="number" min="0" value="${ours ? ours[0] : ""}"> : <input id="e-s2" type="number" min="0" value="${ours ? ours[1] : ""}"></span></label>
        <label>Место<input id="e-venue" value="${esc(m?.venue || "")}"></label>
        <label>Тур / стадия<input id="e-round" value="${esc(m?.round || "")}"></label>
        <label style="grid-column:1/-1">Трансляция (ссылка)<input id="e-stream" value="${esc(m?.stream || "")}" placeholder="https://vkvideo.ru/…"></label>
      </div>
      <p class="muted" style="font-size:14px">Пустой счёт — матч ещё не сыгран.</p>

      <h3>Голы</h3>
      <div id="e-goals"></div>
      <div class="bar"><button id="e-gadd">+ наш гол</button><button id="e-goadd">+ гол соперника</button><span id="e-gwarn" class="warn"></span></div>

      <h3>Кто сыграл <span class="muted" style="font-size:14px;font-weight:400">(идёт в «Игры» в статистике)</span></h3>
      <div class="bar" style="margin-bottom:8px"><button id="e-all">Отметить всех</button><button id="e-none">Снять все</button><input id="e-extra" list="adm-pl" placeholder="Добавить игрока не из состава"><button id="e-extra-add">Добавить</button></div>
      <div class="squad" id="e-squad"></div>

      <div class="foot">
        <button id="e-ok" class="primary">Готово</button><button id="e-cancel">Отмена</button><span class="grow"></span>
        ${!isNew && entryOf(keyOf(m)) && !m.adminNew ? `<button id="e-reset" class="danger">Убрать ручные правки</button>` : ""}
      </div>
      <p class="muted" style="font-size:14px">«Готово» меняет черновик; на сайт уйдёт после «Сохранить на сайт».</p>
    </div>`;
    document.body.appendChild(ov);
    const q = (s) => ov.querySelector(s);
    const close = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    ov.addEventListener("mousedown", (e) => { if (e.target === ov) close(); });

    const chosen = new Set(lineup);
    const drawSquad = () => {
      q("#e-squad").innerHTML = roster.map((n) => `<label><input type="checkbox" value="${esc(n)}" ${chosen.has(n) ? "checked" : ""}> ${esc(n)}</label>`).join("");
      q("#e-squad").querySelectorAll("input").forEach((c) => (c.onchange = () => { c.checked ? chosen.add(c.value) : chosen.delete(c.value); }));
    };
    const drawGoals = () => {
      let o = 0, th = 0;
      q("#e-goals").innerHTML = goals.map((g, i) => {
        g.opp ? th++ : o++;
        return `<div class="goal" data-i="${i}"><span class="sc g-sc">${o}:${th}</span>
          ${g.opp ? `<span class="muted g-kind">гол соперника</span>`
          : `<select data-f="kind" class="g-kind"><option value="" ${g.own ? "" : "selected"}>наш гол</option><option value="own" ${g.own ? "selected" : ""}>автогол соперника</option></select>
             <input data-f="scorer" class="g-scorer" list="adm-pl" placeholder="Кто забил" value="${esc(g.scorer)}" ${g.own ? "disabled" : ""}>
             <input data-f="assist" class="g-assist" list="adm-pl" placeholder="Пас (необязательно)" value="${esc(g.assist)}">`}
          <input data-f="min" class="g-min" type="number" min="1" max="120" placeholder="мин" value="${esc(g.min)}">
          <span class="btns g-btns"><button data-a="up" title="Выше">↑</button><button data-a="down" title="Ниже">↓</button><button data-a="del" class="danger" title="Удалить">✕</button></span></div>`;
      }).join("") || `<p class="muted">Голов нет.</p>`;
      q("#e-goals").querySelectorAll(".goal").forEach((row) => {
        const g = goals[+row.dataset.i];
        row.querySelectorAll("[data-f]").forEach((inp) => (inp.oninput = inp.onchange = () => {
          if (inp.dataset.f === "kind") { g.own = inp.value === "own"; return drawGoals(); }
          g[inp.dataset.f] = inp.value;
        }));
        row.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => {
          const i = +row.dataset.i, j = b.dataset.a === "up" ? i - 1 : i + 1;
          if (b.dataset.a === "del") goals.splice(i, 1);
          else if (j >= 0 && j < goals.length) [goals[i], goals[j]] = [goals[j], goals[i]];
          drawGoals();
        }));
      });
      // подсказка: голов больше/меньше, чем в счёте
      const s1 = q("#e-s1").value, s2 = q("#e-s2").value;
      q("#e-gwarn").textContent = s1 !== "" && s2 !== "" && goals.length && (o !== +s1 || th !== +s2) ? `голы дают ${o}:${th}, а счёт ${s1}:${s2}` : "";
    };
    q("#e-s1").oninput = q("#e-s2").oninput = drawGoals;
    q("#e-gadd").onclick = () => { goals.push({ opp: false, own: false, scorer: "", assist: "", min: "" }); drawGoals(); };
    q("#e-goadd").onclick = () => { goals.push({ opp: true, scorer: "", assist: "", min: "" }); drawGoals(); };
    q("#e-all").onclick = () => { players.forEach((n) => chosen.add(n)); drawSquad(); };
    q("#e-none").onclick = () => { chosen.clear(); drawSquad(); };
    q("#e-extra-add").onclick = () => { const n = canon(q("#e-extra").value.trim()); if (!n) return; if (!roster.includes(n)) roster.push(n); chosen.add(n); q("#e-extra").value = ""; drawSquad(); };
    q("#e-cancel").onclick = close;
    if (q("#e-reset")) q("#e-reset").onclick = () => {
      if (!confirm("Вернуть матч к автоматическим данным (телеграм, сайты лиг)?")) return;
      ADMIN.matches = ADMIN.matches.filter((x) => lc(x.key) !== keyOf(m)); rebuild(); close(); render();
    };
    q("#e-ok").onclick = () => {
      const t = q("#e-t").value, opp = q("#e-opp").value.trim(), date = q("#e-date").value;
      if (!opp || !date) return alert("Нужны соперник и дата.");
      const s1 = q("#e-s1").value, s2 = q("#e-s2").value;
      if ((s1 === "") !== (s2 === "")) return alert("Счёт: заполните оба числа или оставьте оба пустыми.");
      const isHome = q("#e-home").value === "1", us = TBY[t].team;
      const sc = s1 === "" ? null : isHome ? [+s1, +s2] : [+s2, +s1];
      const out = { t, date, time: q("#e-time").value, home: isHome ? us : opp, away: isHome ? opp : us, score: sc,
        venue: q("#e-venue").value.trim(), round: q("#e-round").value.trim(), stream: q("#e-stream").value.trim() };
      // голы — в формате телеграма: счёт «наши:соперник» после гола
      let o = 0, th = 0;
      const newGoals = goals.map((g) => {
        g.opp ? th++ : o++;
        const r = { score: `${o}:${th}` };
        if (g.opp) r.opp = true;
        else { r.scorer = g.own ? "автогол" : canon(g.scorer.trim()); if (g.assist.trim()) r.assist = canon(g.assist.trim()); }
        if (g.min !== "" && g.min != null) r.min = +g.min;
        else if (g.orig?.at) r.at = g.orig.at; // минуту оценит сайт по времени поста, как и раньше
        return r;
      });
      // в правку записываем только то, что отличается от автоматических данных
      const entry = { key: isNew ? `${t}:${date}:${opp}`.toLowerCase() : keyOf(m), t };
      const base = isNew ? {} : m;
      for (const [k, v] of Object.entries(out)) if (k !== "t" && (isNew || JSON.stringify(v ?? "") !== JSON.stringify(base[k] ?? ""))) entry[k] = v;
      const sameGoals = !isNew && JSON.stringify(newGoals.map(({ at, ...g }) => g)) === JSON.stringify((m.goals || []).map((g) => {
        const r = { score: g.score }; if (g.opp) r.opp = true; else { r.scorer = g.scorer; if (g.assist) r.assist = g.assist; } if (g.min != null && !g.est) r.min = g.min; return r; }));
      if (!sameGoals) entry.goals = newGoals;
      const names = [...chosen].sort(), was = [...lineup].sort();
      if (isNew || JSON.stringify(names) !== JSON.stringify(was)) entry.lineup = names;
      // поверх прошлой правки этого матча (если была)
      const prev = !isNew && entryOf(entry.key);
      const merged = prev ? { ...prev, ...entry } : entry;
      ADMIN.matches = ADMIN.matches.filter((x) => lc(x.key) !== lc(entry.key));
      if (Object.keys(merged).length > 2) ADMIN.matches.push(merged); // кроме key и t что-то есть
      rebuild(); close(); render();
      status("Изменения в черновике. Не забудьте «Сохранить на сайт».");
    };
    drawGoals(); drawSquad();
  }

  // токен уже сохранён — сразу загружаем правки
  if (token) { renderLogin(); $("#adm-login").click(); } else render();
})();
