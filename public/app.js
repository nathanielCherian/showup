// Showup — client. Plain ES module, no build step.
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const EMOJI = ['💪', '🔥', '👏', '😅', '❤️'];
const COLORS = ['#1F5F4A', '#C2452D', '#3B5BA9', '#B7791F', '#7A4E9E', '#2B8A8A'];
const DAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WAGERS = ['Buys dinner', 'Makes the coffee for a week', 'Does the dishes for a week', 'Plans the next day out', '30 burpees on video'];
const NUDGES = ['Time to show up!', 'I went. Your turn.', 'No excuses today 👀', 'Still counting on you this week.'];

let S = null; // server state
const ui = { tab: 'home', sheet: null, auth: 'signup', setup: { step: 0, mode: null, goal: 4, wager: WAGERS[0] }, month: null, hist: null, weeks: null, pushOn: false };
let installEvt = null, stream = null;

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isMobile = () => isIOS || /android/i.test(navigator.userAgent);
// Shown in a browser tab only: nudges people to install. "Not now" hides it for two weeks.
function installBanner(signedIn) {
  if (isStandalone() || !(isMobile() || installEvt) || Date.now() - Number(localStorage.installHide || 0) < 14 * 864e5) return '';
  return `<section class="install-box"><div><b>Get Showup as an app</b>
    <span>${signedIn ? 'Add it to your Home Screen for one-tap logging and workout reminders.' : `Add it to your Home Screen${isIOS ? ' first, then sign in there' : ''} — it opens full screen and can send reminders.`}</span></div>
    <div class="row"><button class="btn small" data-act="install">Add to Home Screen</button><button class="link small" data-act="install-hide">Not now</button></div></section>`;
}
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const clientId = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

// ---------- utilities ----------
async function api(method, url, body, isJpeg) {
  const opt = { method, headers: { 'X-Client': clientId }, credentials: 'same-origin' };
  if (isJpeg) { opt.body = body; opt.headers['Content-Type'] = 'image/jpeg'; }
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  let r;
  try { r = await fetch(url, opt); } catch { throw new Error('You seem to be offline'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && S) { S = null; closeSheet(); render(); }
    throw new Error(j.error || 'Something went wrong');
  }
  return j;
}
const setState = (s) => { if (s && s.me) S = s; render(); connectLive(); };
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
}
const addDays = (day, n) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtDay = (day, opt = { weekday: 'short', day: 'numeric', month: 'short' }) =>
  new Date(day + 'T00:00:00Z').toLocaleDateString(undefined, { ...opt, timeZone: 'UTC' });
function ago(ts) {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60); if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}
const colorOf = (uid) => { const i = S.team.members.findIndex((m) => m.id === uid); return i < 0 ? '#8A938D' : COLORS[i % COLORS.length]; };
function avatar(u, size = 40) {
  const id = u.user_id ?? u.id, live = S.team.members.find((m) => m.id === id);
  const st = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px;background:${colorOf(id)}`;
  return live && live.avatar
    ? `<img class="av" style="${st}" src="/media/${esc(live.avatar)}" alt="">`
    : `<span class="av" style="${st}">${esc((u.name || '?').trim()[0]?.toUpperCase() || '?')}</span>`;
}
function ring(done, goal, size = 132) {
  const c = 2 * Math.PI * 42, p = Math.min(1, done / goal);
  return `<svg class="ring${done >= goal ? ' hit' : ''}" width="${size}" height="${size}" viewBox="0 0 100 100" role="img" aria-label="${done} of ${goal} days">
    <circle cx="50" cy="50" r="42" class="ring-bg"/>
    <circle cx="50" cy="50" r="42" class="ring-fg" stroke-dasharray="${(c * p).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 50 50)"/>
    <text x="50" y="50" class="ring-n">${done}<tspan class="ring-of">/${goal}</tspan></text>
    <text x="50" y="68" class="ring-l">days</text></svg>`;
}
const pips = (m) => `<div class="pips">${DAYS.map((d, i) => {
  const day = addDays(m.week_start, i);
  return `<span class="pip${m.days.includes(day) ? ' done' : ''}${day === m.today ? ' today' : ''}${day > m.today ? ' future' : ''}">${d}</span>`;
}).join('')}</div>`;

async function toJpeg(src, sw, sh, max, square) {
  let sx = 0, sy = 0, w = sw, h = sh;
  if (square) { const s = Math.min(sw, sh); sx = (sw - s) / 2; sy = (sh - s) / 2; w = h = s; }
  const k = Math.min(1, max / Math.max(w, h)), cv = document.createElement('canvas');
  cv.width = Math.round(w * k); cv.height = Math.round(h * k);
  cv.getContext('2d').drawImage(src, sx, sy, w, h, 0, 0, cv.width, cv.height);
  return new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('Could not process the photo'))), 'image/jpeg', 0.82));
}
async function fileToJpeg(file, max, square) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('Could not read that image')); im.src = URL.createObjectURL(file); });
  }
  return toJpeg(bmp, bmp.width || bmp.naturalWidth, bmp.height || bmp.naturalHeight, max, square);
}

// ---------- views ----------
function render() {
  const app = $('#app');
  if (!S && sock) sock.close();
  if (!S) app.innerHTML = viewAuth();
  else if (!S.me.onboarded) app.innerHTML = viewSetup();
  else app.innerHTML = `<main class="page">${{ home: viewHome, history: viewHistory, stakes: viewStakes, us: viewUs }[ui.tab]()}</main>${tabbar()}`;
}

function viewAuth() {
  const up = ui.auth === 'signup';
  return `<main class="auth">
    <div class="brand"><span class="logo"><i></i><i></i></span><h1>Showup</h1></div>
    <p class="lede">Pick how many days you'll train each week. Snap proof when you do. Your partner sees it — and if you bail, you pay up.</p>
    ${installBanner(false)}
    ${localStorage.pendingJoin ? `<div class="invite"><b>You've been invited to a team</b><span>${up ? 'Create an account' : 'Sign in'} and you'll join team <strong>${esc(localStorage.pendingJoin)}</strong> in the next step.</span></div>` : ''}
    <form data-form="auth" class="card stack">
      ${up ? `<label>First name<input name="name" autocomplete="given-name" maxlength="40" required></label>` : ''}
      <label>Email<input name="email" type="email" autocomplete="email" inputmode="email" required></label>
      <label>Password<input name="password" type="password" autocomplete="${up ? 'new-password' : 'current-password'}" minlength="8" required></label>
      <button class="btn primary">${up ? 'Create account' : 'Sign in'}</button>
    </form>
    ${ui.google ? `<div class="or"><span>or</span></div>
    <a class="btn google" href="/auth/google"><svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.2C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.6 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.2 5.5-4.7 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.2C.9 16.5 0 20.1 0 24s.9 7.5 2.6 10.8l7.9-6.2z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.2C6.5 42.6 14.6 48 24 48z"/></svg>Continue with Google</a>` : ''}
    <button class="link" data-act="auth-toggle">${up ? 'Already have an account? Sign in' : 'New here? Create an account'}</button>
  </main>`;
}

function viewSetup() {
  const s = ui.setup, joined = S.team.members.length > 1;
  if (joined) { s.mode = 'join'; if (s.step < 2) s.step = 2; } // already in someone's team (e.g. after a reload)
  if (s.step === 0 && !s.mode && localStorage.pendingJoin) { s.mode = 'join'; s.step = 1; } // arrived by invite link
  const dots = `<div class="steps">${[0, 1, 2, 3, 4].map((i) => `<i class="${i <= s.step ? 'on' : ''}"></i>`).join('')}</div>`;
  const back = `<button class="btn ghost" data-act="setup-back">Back</button>`;
  if (s.step === 0) return `<main class="setup">${dots}
    <h2>Hi ${esc(S.me.name)}. Are you starting a team or joining one?</h2>
    <p class="muted">A team is you plus a partner or up to ${S.team.max - 1} friends who keep each other honest.</p>
    <button class="pick" data-act="setup-mode" data-mode="create"><b>Create a new team</b><span>Start one and invite your people with a code.</span></button>
    <button class="pick" data-act="setup-mode" data-mode="join"><b>Join an existing team</b><span>Someone gave you a team code or invite link.</span></button></main>`;
  if (s.step === 1 && s.mode === 'join') return `<main class="setup">${dots}
    <h2>${localStorage.pendingJoin ? `You've been invited, ${esc(S.me.name)}.` : 'Enter the team code'}</h2>
    <p class="muted">${localStorage.pendingJoin ? 'The code from your invite link is filled in. Tap Join team to get started.' : `Ask a teammate for it — they'll find it under the <b>Us</b> tab. It looks like ABC-DEF.`}</p>
    <form data-form="join" class="card stack"><label>Team code<input name="code" placeholder="ABC-DEF" autocapitalize="characters" autocomplete="off" maxlength="9" value="${esc(localStorage.pendingJoin || '')}" required></label>
      <button class="btn primary">Join team</button></form>
    ${back}</main>`;
  if (s.step === 1) return `<main class="setup">${dots}
    <h2>Name your team</h2>
    <p class="muted">You can change it later, or skip it for now. You'll get a code to invite people at the end.</p>
    <form data-form="setup-team" class="card stack"><label>Team name (optional)<input name="name" maxlength="40" placeholder="e.g. Sunrise Crew" value="${esc(S.team.name)}"></label>
      <button class="btn primary">Create team</button></form>
    ${back}</main>`;
  if (s.step === 2) return `<main class="setup">${dots}
    <h2>${joined ? `You're in${S.team.name ? ` ${esc(S.team.name)}` : ''} with ${esc(S.team.members.filter((m) => m.id !== S.me.id).map((m) => m.name).join(', '))}. ` : ''}How many days a week will you train?</h2>
    <p class="muted">Be honest — a goal you actually hit beats a heroic one you don't.</p>
    <div class="daypick">${[1, 2, 3, 4, 5, 6, 7].map((n) => `<button class="${n === s.goal ? 'on' : ''}" data-act="setup-goal" data-n="${n}">${n}</button>`).join('')}</div>
    <p class="big-note"><b>${s.goal}</b> day${s.goal > 1 ? 's' : ''} every week, Monday to Sunday.</p>
    <div class="row">${joined ? '' : back}<button class="btn primary grow" data-act="setup-next">Continue</button></div></main>`;
  if (s.step === 3) return `<main class="setup">${dots}
    <h2>What's on the line if you miss?</h2>
    <p class="muted">Light stakes keep it fun. Miss your weekly goal and you owe your teammates this.</p>
    <div class="chips col">${WAGERS.map((w) => `<button class="chip${w === s.wager ? ' on' : ''}" data-act="setup-wager" data-w="${esc(w)}">${esc(w)}</button>`).join('')}</div>
    <label>Or write your own<input id="wager-own" maxlength="80" placeholder="e.g. Washes the car" value="${WAGERS.includes(s.wager) ? '' : esc(s.wager)}"></label>
    <div class="row">${back}<button class="btn primary grow" data-act="setup-next">Continue</button></div></main>`;
  return `<main class="setup">${dots}
    <h2>${joined ? "You're all set." : 'Now invite your people.'}</h2>
    <p class="muted">${joined ? 'Anyone else who should be in? Share the team code with them.' : `Send this code to a partner or up to ${S.team.max - 1} friends. They pick "Join an existing team" and type it in.`}</p>
    <div class="card center"><div class="eyebrow">${S.team.name ? esc(S.team.name) + ' · team code' : 'Your team code'}</div><div class="code">${esc(S.team.code)}</div>
      <button class="btn" data-act="share">Share invite</button></div>
    <div class="row">${back}<button class="btn primary grow" data-act="setup-done">Start showing up</button></div></main>`;
}

function tabbar() {
  const t = (id, label, icon) => `<button class="${ui.tab === id ? 'on' : ''}" data-act="tab" data-tab="${id}"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>${label}</button>`;
  return `<nav class="tabbar">
    ${t('home', 'Week', '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>')}
    ${t('history', 'History', '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M8.5 3v4M15.5 3v4"/>')}
    ${t('stakes', 'Stakes', '<path d="M7 4h10v5a5 5 0 01-10 0V4zM12 14v5M8 20h8M7 6H4.5v1.5A3 3 0 007 10M17 6h2.5v1.5A3 3 0 0117 10"/>')}
    ${t('us', 'Us', '<circle cx="9" cy="9" r="3.5"/><path d="M2.5 19.5c.6-3.3 3.2-5 6.5-5s5.9 1.700 6.500 5M16 5.800a3.500 3.500 0 010 6.400M18.500 14.800c1.700.700 2.700 2.400 3 4.700"/>')}
  </nav>`;
}

function viewHome() {
  const me = S.team.members.find((m) => m.id === S.me.id), others = S.team.members.filter((m) => m.id !== S.me.id);
  const loggedToday = me.days.includes(me.today), left = Math.max(0, me.goal_days - me.days.length);
  const daysLeft = 7 - ((new Date(me.today + 'T00:00:00Z').getUTCDay() + 6) % 7);
  let line = left === 0 ? 'Goal hit. Enjoy it.' : left > daysLeft ? `${left} to go — more than the days left. Send a promise if you forgot a photo.` : `${left} more day${left > 1 ? 's' : ''} this week, ${daysLeft} left to do it.`;
  return `
  <header class="top"><div><div class="eyebrow">Week of ${fmtDay(S.week_start, { day: 'numeric', month: 'short' })}</div><h1>${esc(S.team.name || 'This week')}</h1></div>
    <span class="streak" title="Weeks in a row everyone hit their goal">${S.team.streak} wk streak</span></header>
  ${installBanner(true)}
  ${S.nudges.length ? `<section class="nudge-box">${S.nudges.map((n) => `<p><b>${esc(n.name || 'Someone')}</b> nudged you: “${esc(n.message)}”</p>`).join('')}
    <button class="btn small" data-act="nudges-seen">Got it</button></section>` : ''}
  <section class="card hero">
    ${ring(me.days.length, me.goal_days)}
    <div class="hero-side"><p class="hero-line">${line}</p>${pips(me)}</div>
    <button class="btn primary wide" data-act="camera">${loggedToday ? 'Logged today ✓ — add another' : "Log today's workout"}</button>
    ${others.length ? `<button class="link" data-act="sheet" data-sheet="promise">Forgot the photo? Send a promise</button>` : ''}
  </section>
  ${others.map((m) => `<section class="card mate">
      ${avatar(m, 46)}
      <div class="grow"><div class="mate-top"><b>${esc(m.name)}</b><span class="${m.days.length >= m.goal_days ? 'tag good' : 'tag'}">${m.days.length}/${m.goal_days}${m.days.length >= m.goal_days ? ' ✓' : ''}</span></div>${pips(m)}</div>
      ${m.days.includes(m.today) ? '' : `<button class="btn small" data-act="sheet" data-sheet="nudge" data-to="${m.id}">Nudge</button>`}
    </section>`).join('')}
  ${others.length ? '' : `<section class="card invite"><h3>It works better with someone watching</h3>
    <p class="muted">Send your code to a partner or a few friends.</p><div class="code">${esc(S.team.code)}</div>
    <div class="row"><button class="btn primary grow" data-act="share">Share invite</button><button class="btn" data-act="sheet" data-sheet="join">Enter a code</button></div></section>`}
  <h2 class="sec">Proof</h2>
  ${S.feed.length ? S.feed.map(feedCard).join('') : `<p class="empty">No workouts yet. The first photo sets the tone.</p>`}`;
}

function feedCard(w) {
  const mine = w.user_id === S.me.id;
  const head = `<div class="feed-head">${avatar(w, 34)}<div class="grow"><b>${esc(w.name)}</b><div class="muted small">${fmtDay(w.day)} · ${ago(w.created_at)}</div></div></div>`;
  if (w.status !== 'logged') {
    const label = { pending: 'Promise — everyone has to agree', approved: 'Promise accepted — it counts', denied: 'Promise declined' }[w.status];
    const voters = S.team.members.filter((m) => m.id !== w.user_id), agreed = w.approvals || [];
    const waiting = voters.filter((m) => !agreed.includes(m.id)), iAgreed = agreed.includes(S.me.id);
    const tally = w.status !== 'pending' || !voters.length ? '' : `<p class="muted small">${agreed.length ? `${voters.length - waiting.length} of ${voters.length} agreed. ` : ''}Waiting on ${esc(waiting.map((m) => (m.id === S.me.id ? 'you' : m.name)).join(', '))}.</p>`;
    return `<article class="card feed promise ${w.status}">${head}
      <div class="promise-body"><div class="eyebrow">${label}</div><p>“${esc(w.caption)}”</p>${tally}</div>
      ${w.status === 'pending' ? (mine ? `<button class="link danger" data-act="del-workout" data-id="${w.id}">Withdraw</button>`
        : iAgreed ? `<p class="muted small">You said it counts.</p>`
        : `<div class="row"><button class="btn primary grow" data-act="decide" data-id="${w.id}" data-ok="1">It counts</button><button class="btn grow" data-act="decide" data-id="${w.id}" data-ok="0">Nope</button></div>`) : ''}
    </article>`;
  }
  return `<article class="card feed">${head}
    <button class="photo" data-act="open-workout" data-id="${w.id}"><img src="/media/${esc(w.photo)}" alt="Workout photo from ${esc(w.name)}" loading="lazy"></button>
    ${w.caption ? `<p class="caption">${esc(w.caption)}</p>` : ''}
    <div class="reacts">${EMOJI.map((e) => { const who = w.reactions[e] || [];
      return `<button class="react${who.includes(S.me.id) ? ' on' : ''}" data-act="react" data-id="${w.id}" data-e="${e}">${e}${who.length ? `<span>${who.length}</span>` : ''}</button>`; }).join('')}
      <button class="react talk" data-act="open-workout" data-id="${w.id}">💬${w.comments.length ? `<span>${w.comments.length}</span>` : ''}</button></div>
  </article>`;
}

function viewHistory() {
  if (!ui.month) ui.month = S.today.slice(0, 7);
  if (!ui.hist || ui.hist.month !== ui.month) { loadHistory(); }
  const [y, mo] = ui.month.split('-').map(Number), first = `${ui.month}-01`;
  const offset = (new Date(first + 'T00:00:00Z').getUTCDay() + 6) % 7, n = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const items = ui.hist?.month === ui.month ? ui.hist.items : [];
  const cells = Array.from({ length: offset }, () => '<span></span>');
  for (let d = 1; d <= n; d++) {
    const day = `${ui.month}-${String(d).padStart(2, '0')}`, who = [...new Set(items.filter((w) => w.day === day).map((w) => w.user_id))];
    cells.push(`<button class="cell${day === S.today ? ' today' : ''}${who.length ? ' has' : ''}" ${who.length ? `data-act="open-day" data-day="${day}"` : 'disabled'}>
      <span>${d}</span><i>${who.map((u) => `<b style="background:${colorOf(u)}"></b>`).join('')}</i></button>`);
  }
  const weeks = {};
  for (const r of ui.weeks || []) (weeks[r.week_start] ||= []).push(r);
  return `
  <header class="top"><div><div class="eyebrow">History</div><h1>${new Date(first + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}</h1></div>
    <div class="row"><button class="btn small" data-act="month" data-d="-1" aria-label="Previous month">‹</button><button class="btn small" data-act="month" data-d="1" aria-label="Next month">›</button></div></header>
  <section class="card"><div class="cal head">${DAYS.map((d) => `<span>${d}</span>`).join('')}</div><div class="cal">${cells.join('')}</div>
    <div class="legend">${S.team.members.map((m) => `<span><b style="background:${colorOf(m.id)}"></b>${esc(m.name)}</span>`).join('')}</div></section>
  <h2 class="sec">Weekly recaps</h2>
  ${Object.keys(weeks).length ? Object.entries(weeks).map(([w, rows]) => { const perfect = rows.every((r) => r.hit);
    return `<section class="card recap"><div class="mate-top"><b>Week of ${fmtDay(w, { day: 'numeric', month: 'short' })}</b>${perfect ? '<span class="tag good">Everyone showed up</span>' : '<span class="tag bad">Someone owes</span>'}</div>
      <div class="chips">${rows.map((r) => `<span class="chip static ${r.hit ? 'good' : 'bad'}">${esc(r.name)} ${r.done}/${r.goal}</span>`).join('')}</div></section>`; }).join('')
    : `<p class="empty">Your first recap lands when your first full week (Monday to Sunday) wraps up.</p>`}`;
}
async function loadHistory() {
  const month = ui.month;
  try {
    const [items, weeks] = await Promise.all([api('GET', '/api/history?month=' + month), api('GET', '/api/weeks')]);
    ui.hist = { month, items }; ui.weeks = weeks;
    if (ui.tab === 'history' && ui.month === month) render();
  } catch (e) { ui.hist = { month, items: [] }; toast(e.message); }
}

function viewStakes() {
  const t = S.team, open = S.tab.filter((r) => !r.settled), paid = S.tab.filter((r) => r.settled);
  const unlocked = t.treat && t.treat_progress >= t.streak_goal;
  return `
  <header class="top"><div><div class="eyebrow">Stakes</div><h1>Rules & rewards</h1></div></header>
  <section class="card"><div class="mate-top"><h3>The deal</h3><button class="btn small" data-act="sheet" data-sheet="rules">Edit mine</button></div>
    ${t.members.map((m) => `<div class="rule">${avatar(m, 34)}<div><b>${esc(m.name)}</b> trains <b>${m.goal_days}</b> day${m.goal_days > 1 ? 's' : ''} a week
      <div class="muted small">${m.wager ? `Miss it → ${esc(m.wager)}` : 'No wager set'}</div></div></div>`).join('')}</section>
  <h2 class="sec">The tab</h2>
  ${open.length ? open.map((r) => `<section class="card debt"><div class="grow"><b>${r.user_id === S.me.id ? 'You owe' : esc(r.name) + ' owes'}: ${esc(r.wager)}</b>
      <div class="muted small">Week of ${fmtDay(r.week_start, { day: 'numeric', month: 'short' })} — ${r.done} of ${r.goal} days</div></div>
      ${r.user_id === S.me.id ? '<span class="tag bad">Unpaid</span>' : `<button class="btn small" data-act="settle" data-id="${r.id}">Mark paid</button>`}</section>`).join('')
    : `<p class="empty">Nobody owes anything. ${t.members.length > 1 ? 'Keep it that way.' : 'Wagers kick in once you have a teammate.'}</p>`}
  ${paid.length ? `<details class="card"><summary>Paid up (${paid.length})</summary>${paid.map((r) => `<p class="muted small">${esc(r.name)} — ${esc(r.wager)} · week of ${fmtDay(r.week_start, { day: 'numeric', month: 'short' })}</p>`).join('')}</details>` : ''}
  <h2 class="sec">Shared treat</h2>
  <section class="card treat">${t.treat ? `
    <div class="mate-top"><h3>${esc(t.treat)}</h3><button class="btn small" data-act="sheet" data-sheet="treat">Change</button></div>
    <div class="bar"><i style="width:${Math.min(100, (t.treat_progress / t.streak_goal) * 100)}%"></i></div>
    <p class="muted small">${Math.min(t.treat_progress, t.streak_goal)} of ${t.streak_goal} perfect weeks in a row</p>
    ${unlocked ? `<button class="btn primary wide" data-act="claim">Unlocked — cash it in</button>` : ''}`
    : `<h3>Earn something together</h3><p class="muted">Pick a reward and a streak. When everyone hits their goal that many weeks running, you cash it in.</p>
    <button class="btn primary" data-act="sheet" data-sheet="treat">Set a treat</button>`}</section>`;
}

function viewUs() {
  const t = S.team, canPush = 'PushManager' in window && 'serviceWorker' in navigator;
  const rem = S.me.reminder_time && S.me.reminder_days.length ? `${S.me.reminder_days.map((d) => DAY_NAMES[d]).join(', ')} at ${S.me.reminder_time}` : 'Off';
  return `
  <header class="top"><div><div class="eyebrow">Team</div><h1>${esc(t.name || 'Us')}</h1></div><button class="btn small" data-act="sheet" data-sheet="teamname">Rename</button></header>
  <section class="card">${t.members.map((m) => `<div class="rule">${avatar(m, 40)}<div class="grow"><b>${esc(m.name)}${m.id === S.me.id ? ' (you)' : ''}</b>
      <div class="muted small">${m.goal_days} day${m.goal_days > 1 ? 's' : ''} a week</div></div></div>`).join('')}
    <div class="codebox"><div><div class="eyebrow">Invite code · ${t.members.length}/${t.max}</div><div class="code sm">${esc(t.code)}</div></div>
      <button class="btn" data-act="share">Share</button></div>
    <div class="row"><button class="btn grow" data-act="sheet" data-sheet="join">Switch team</button>
      ${t.members.length > 1 ? `<button class="btn grow" data-act="confirm-leave">Leave team</button>` : ''}</div></section>
  <h2 class="sec">You</h2>
  <section class="card list">
    <button data-act="sheet" data-sheet="account"><span>Profile & account</span><em>${esc(S.me.name)}</em></button>
    <button data-act="sheet" data-sheet="remind"><span>Workout reminders</span><em>${esc(rem)}</em></button>
    <button data-act="push-toggle"><span>Notifications on this device</span><em>${canPush ? (ui.pushOn ? 'On' : 'Off') : 'Not available'}</em></button>
    ${isStandalone() ? '' : `<button data-act="install"><span>Add to Home Screen</span><em>Install</em></button>`}
    <button data-act="logout"><span>Sign out</span><em></em></button>
  </section>
  <p class="foot muted small">Signed in as ${esc(S.me.email)} · ${esc(S.me.tz)}</p>`;
}

// ---------- sheets ----------
function openSheet(sheet) { stopCamera(); ui.sheet = sheet; renderSheet(); }
function closeSheet() { stopCamera(); if (ui.sheet?.url) URL.revokeObjectURL(ui.sheet.url); ui.sheet = null; renderSheet(); }
function stopCamera() { if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; } }

function renderSheet() {
  const el = $('#sheet'), s = ui.sheet;
  if (!s) { el.innerHTML = ''; el.className = ''; document.body.classList.remove('locked'); return; }
  document.body.classList.add('locked');
  el.className = 'open' + (s.type === 'camera' ? ' full' : '');
  el.innerHTML = `<div class="scrim" data-act="close"></div><div class="panel" role="dialog" aria-modal="true">
    <button class="x" data-act="close" aria-label="Close">×</button>${sheets[s.type](s)}</div>`;
  if (s.type === 'camera' && !s.blob) startCamera();
}

const sheets = {
  camera: (s) => s.blob ? `
    <h2>Looks like proof</h2><img class="preview" src="${s.url}" alt="Your workout photo">
    <form data-form="log" class="stack"><label>Caption (optional)<input name="caption" maxlength="200" placeholder="Leg day. Regret pending." autocomplete="off"></label>
      <div class="row"><button type="button" class="btn" data-act="retake">Retake</button><button class="btn primary grow">Log workout</button></div></form>`
    : `<h2>Snap your proof</h2>
    <div class="viewfinder"><video id="cam" playsinline autoplay muted class="${s.facing === 'user' ? 'mirror' : ''}"></video><p id="cam-msg" class="cam-msg">Starting camera…</p></div>
    <div class="cam-bar"><label class="btn small file">Upload<input type="file" accept="image/*" capture="environment" data-change="cam-file" hidden></label>
      <button class="shutter" data-act="shoot" aria-label="Take photo"></button>
      <button class="btn small" data-act="flip">Flip</button></div>`,

  workout: (s) => { const w = s.item, mine = w.user_id === S.me.id; return `
    <div class="feed-head">${avatar(w, 38)}<div class="grow"><b>${esc(w.name)}</b><div class="muted small">${fmtDay(w.day)}</div></div></div>
    ${w.photo ? `<img class="preview" src="/media/${esc(w.photo)}" alt="Workout photo">` : ''}
    ${w.caption ? `<p class="caption">${esc(w.caption)}</p>` : ''}
    <div class="reacts">${EMOJI.map((e) => { const who = w.reactions[e] || [];
      return `<button class="react${who.includes(S.me.id) ? ' on' : ''}" data-act="react" data-id="${w.id}" data-e="${e}">${e}${who.length ? `<span>${who.length}</span>` : ''}</button>`; }).join('')}</div>
    <div class="comments">${w.comments.map((c) => `<p><b>${esc(c.name)}</b> ${esc(c.text)} <span class="muted small">${ago(c.created_at)}</span></p>`).join('') || '<p class="muted small">No comments yet.</p>'}</div>
    <form data-form="comment" data-id="${w.id}" class="row"><input name="text" maxlength="300" placeholder="Say something nice (or not)" autocomplete="off" required class="grow"><button class="btn primary">Send</button></form>
    ${mine ? `<button class="link danger" data-act="del-workout" data-id="${w.id}">Delete this workout</button>` : ''}`; },

  day: (s) => `<h2>${fmtDay(s.day, { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
    <div class="thumbs">${s.items.map((w) => { const m = S.team.members.find((x) => x.id === w.user_id);
      return `<button data-act="open-workout" data-id="${w.id}">${w.photo ? `<img src="/media/${esc(w.photo)}" alt="" loading="lazy">` : '<span class="pp">Promise</span>'}<em>${esc(m?.name || 'Former member')}</em></button>`; }).join('')}</div>`,

  nudge: (s) => { const m = S.team.members.find((x) => x.id === s.to); return `<h2>Nudge ${esc(m.name)}</h2>
    <div class="chips col">${NUDGES.map((n) => `<button class="chip" data-act="send-nudge" data-to="${m.id}" data-msg="${esc(n)}">${esc(n)}</button>`).join('')}</div>
    <form data-form="nudge" data-to="${m.id}" class="row"><input name="message" maxlength="120" placeholder="Or write your own" class="grow" autocomplete="off" required><button class="btn primary">Send</button></form>`; },

  promise: () => `<h2>Send a promise</h2><p class="muted">Worked out but forgot the photo? Tell your team what you did. Everyone on your team has to agree before it counts.</p>
    <form data-form="promise" class="stack"><label>Which day?<input name="day" type="date" value="${S.today}" min="${addDays(S.week_start, -7)}" max="${S.today}" required></label>
      <label>What did you do?<input name="note" maxlength="200" placeholder="45 min run, phone died" autocomplete="off" required></label>
      <button class="btn primary">Send promise</button></form>`,

  rules: () => `<h2>Your rules</h2><form data-form="rules" class="stack">
      <label>Days per week<select name="goal_days">${[1, 2, 3, 4, 5, 6, 7].map((n) => `<option${n === S.me.goal_days ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      <label>If I miss my goal, I owe…<input name="wager" maxlength="80" value="${esc(S.me.wager)}" list="wagers" placeholder="Buys dinner" autocomplete="off"></label>
      <datalist id="wagers">${WAGERS.map((w) => `<option value="${esc(w)}">`).join('')}</datalist>
      <p class="muted small">Changes apply to the current week and onward. Finished weeks keep the rules they ended with.</p>
      <button class="btn primary">Save</button></form>`,

  treat: () => `<h2>Shared treat</h2><form data-form="treat" class="stack">
      <label>The reward<input name="treat" maxlength="80" value="${esc(S.team.treat)}" placeholder="Fancy brunch, new trainers, a weekend away"></label>
      <label>Perfect weeks in a row to earn it<select name="streak_goal">${[1, 2, 3, 4, 6, 8, 10, 12].map((n) => `<option${n === S.team.streak_goal ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      <p class="muted small">Saving restarts the count from this week. Leave the reward empty to remove it.</p>
      <button class="btn primary">Save</button></form>`,

  join: () => `<h2>Join a team</h2><p class="muted">Enter the code a friend shared. You'll leave your current team; teams hold up to ${S.team.max} people.</p>
    <form data-form="join" class="stack"><label>Team code<input name="code" placeholder="ABC-DEF" autocapitalize="characters" autocomplete="off" maxlength="9" value="${esc(localStorage.pendingJoin || '')}" required></label>
      <button class="btn primary">Join</button></form>`,

  teamname: () => `<h2>Team name</h2><form data-form="teamname" class="stack"><label>Name<input name="name" maxlength="40" value="${esc(S.team.name)}" placeholder="The 6am Club"></label><button class="btn primary">Save</button></form>`,

  remind: () => `<h2>Workout reminders</h2><p class="muted">Pick your training days. If you haven't logged by the time you set, you get a ping. Needs notifications turned on for this device.</p>
    <form data-form="remind" class="stack"><div class="chips">${DAY_NAMES.map((d, i) => `<label class="chip check"><input type="checkbox" name="d" value="${i}"${S.me.reminder_days.includes(i) ? ' checked' : ''}><span>${d}</span></label>`).join('')}</div>
      <label>Remind me at<input type="time" name="time" value="${esc(S.me.reminder_time || '18:00')}" required></label>
      <button class="btn primary">Save reminders</button></form>`,

  account: () => `<h2>Profile & account</h2>
    <div class="row center-v">${avatar(S.me, 64)}<label class="btn file">Change photo<input type="file" accept="image/*" data-change="avatar" hidden></label></div>
    <form data-form="profile" class="stack"><label>First name<input name="name" maxlength="40" value="${esc(S.me.name)}" required></label><button class="btn primary">Save name</button></form>
    ${S.me.google ? `<p class="muted small">Google sign-in is connected${S.me.has_password ? '' : '. You have no password set'}.</p>` : ''}
    <details><summary>${S.me.has_password ? 'Change password' : 'Set a password'}</summary><form data-form="password" class="stack">
      ${S.me.has_password ? `<label>Current password<input name="current_password" type="password" autocomplete="current-password" required></label>` : ''}
      <label>New password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button class="btn">Update password</button></form></details>
    <details><summary>Delete account</summary><form data-form="delete" class="stack"><p class="muted small">Removes your profile, photos, comments and history for good. This cannot be undone.</p>
      ${S.me.has_password ? `<label>Password to confirm<input name="password" type="password" autocomplete="current-password" required></label>`
        : `<label>Type DELETE to confirm<input name="confirm" autocomplete="off" autocapitalize="characters" required></label>`}<button class="btn danger">Delete my account</button></form></details>`,

  confirm: (s) => `<h2>${esc(s.title)}</h2><p class="muted">${esc(s.body)}</p>
    <div class="row"><button class="btn grow" data-act="close">Cancel</button><button class="btn danger grow" data-act="${s.act}">${esc(s.cta)}</button></div>`,

  install: () => `<h2>Add Showup to your Home Screen</h2>${isIOS
    ? `<ol class="steps-list"><li>Open this page in <b>Safari</b>.</li><li>Tap the <b>Share</b> button.</li><li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open Showup from the new icon and turn on notifications under <b>Us</b>.</li></ol>`
    : `<ol class="steps-list"><li>Open your browser menu (⋮).</li><li>Choose <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Open Showup from the new icon.</li></ol>`}`,
};

async function startCamera() {
  const s = ui.sheet, msg = $('#cam-msg');
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera api');
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: s.facing, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
    if (ui.sheet !== s || s.blob) return stopCamera();
    const v = $('#cam'); v.srcObject = stream; await v.play().catch(() => {});
    msg.hidden = true;
  } catch {
    if (msg) msg.textContent = 'Camera not available here. Tap Upload to take or choose a photo.';
  }
}
function setShot(blob) {
  stopCamera();
  const s = ui.sheet; if (!s || s.type !== 'camera') return;
  if (s.url) URL.revokeObjectURL(s.url);
  s.blob = blob; s.url = URL.createObjectURL(blob); renderSheet();
}
async function refreshWorkoutSheet(id) {
  if (ui.sheet?.type !== 'workout' || ui.sheet.item.id !== id) return;
  try { ui.sheet.item = await api('GET', '/api/workouts/' + id); renderSheet(); } catch { closeSheet(); }
}

// ---------- push & install ----------
async function pushStatus() {
  try { const reg = await navigator.serviceWorker.ready; ui.pushOn = !!(await reg.pushManager.getSubscription()) && Notification.permission === 'granted'; }
  catch { ui.pushOn = false; }
  if (S && ui.tab === 'us') render();
}
async function enablePush() {
  if (!('PushManager' in window) || !('serviceWorker' in navigator))
    throw new Error(isIOS ? 'On iPhone, add Showup to your Home Screen first, then turn this on.' : 'This browser does not support notifications.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked. Allow them in your browser or device settings.');
  const reg = await navigator.serviceWorker.ready, { key } = await api('GET', '/api/push/key');
  const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/')), bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  await api('POST', '/api/push/subscribe', sub.toJSON());
  ui.pushOn = true;
}
async function disablePush() {
  const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
  if (sub) { await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
  ui.pushOn = false;
}
async function share() {
  const url = `${location.origin}/?join=${S.team.code}`, text = `Keep me honest on Showup. Team code: ${S.team.code}`;
  try {
    if (navigator.share) await navigator.share({ title: 'Showup', text, url });
    else { await navigator.clipboard.writeText(`${text} ${url}`); toast('Invite copied'); }
  } catch (e) { if (e.name !== 'AbortError') toast(`Your code is ${S.team.code}`); }
}

// ---------- actions ----------
const acts = {
  'auth-toggle': () => { ui.auth = ui.auth === 'signup' ? 'login' : 'signup'; render(); },
  tab: (el) => { ui.tab = el.dataset.tab; render(); scrollTo(0, 0); if (ui.tab === 'history') { ui.hist = null; } },
  close: () => closeSheet(),
  sheet: (el) => openSheet({ type: el.dataset.sheet, to: Number(el.dataset.to) || undefined }),
  'setup-goal': (el) => { ui.setup.goal = Number(el.dataset.n); render(); },
  'setup-wager': (el) => { ui.setup.wager = el.dataset.w; render(); },
  'setup-back': () => { const s = ui.setup; s.step--; if (s.step === 0) { s.mode = null; delete localStorage.pendingJoin; } render(); },
  'setup-mode': (el) => { ui.setup.mode = el.dataset.mode; ui.setup.step = 1; render(); },
  'setup-next': async () => {
    const s = ui.setup;
    if (s.step === 3) { const own = $('#wager-own').value.trim(); if (own) s.wager = own; }
    setState(await api('PATCH', '/api/me', s.step === 2 ? { goal_days: s.goal } : { wager: s.wager }));
    s.step++; render();
  },
  'setup-done': async () => { delete localStorage.pendingJoin; setState(await api('PATCH', '/api/me', { onboarded: true })); },
  share,
  camera: () => openSheet({ type: 'camera', facing: 'environment' }),
  flip: () => { const s = ui.sheet; stopCamera(); s.facing = s.facing === 'user' ? 'environment' : 'user'; renderSheet(); },
  retake: () => { const s = ui.sheet; URL.revokeObjectURL(s.url); s.blob = s.url = null; renderSheet(); },
  shoot: async () => {
    const v = $('#cam');
    if (!stream || !v.videoWidth) return toast('Camera is not ready — try Upload instead');
    setShot(await toJpeg(v, v.videoWidth, v.videoHeight, 1440));
  },
  'open-workout': async (el) => openSheet({ type: 'workout', item: await api('GET', '/api/workouts/' + el.dataset.id) }),
  'open-day': (el) => openSheet({ type: 'day', day: el.dataset.day, items: ui.hist.items.filter((w) => w.day === el.dataset.day) }),
  react: async (el) => { const id = Number(el.dataset.id); setState(await api('POST', `/api/workouts/${id}/react`, { emoji: el.dataset.e })); refreshWorkoutSheet(id); },
  'del-workout': (el) => openSheet({ type: 'confirm', title: 'Delete this entry?', body: 'It stops counting toward your week.', cta: 'Delete', act: 'del-workout-yes', id: el.dataset.id }),
  'del-workout-yes': async () => { const id = ui.sheet.id; closeSheet(); setState(await api('DELETE', '/api/workouts/' + id)); ui.hist = null; toast('Deleted'); },
  decide: async (el) => setState(await api('POST', `/api/promises/${el.dataset.id}/decide`, { approve: el.dataset.ok === '1' })),
  'send-nudge': async (el) => { await api('POST', '/api/nudges', { to: Number(el.dataset.to), message: el.dataset.msg }); closeSheet(); toast('Nudge sent'); },
  'nudges-seen': async () => setState(await api('POST', '/api/nudges/seen')),
  settle: async (el) => setState(await api('POST', `/api/results/${el.dataset.id}/settle`)),
  claim: async () => { setState(await api('POST', '/api/team/claim-treat')); toast('Enjoy it — you earned it'); },
  month: (el) => { const [y, m] = ui.month.split('-').map(Number), d = new Date(Date.UTC(y, m - 1 + Number(el.dataset.d), 1)); ui.month = d.toISOString().slice(0, 7); render(); },
  'confirm-leave': () => openSheet({ type: 'confirm', title: 'Leave this team?', body: 'You start a fresh team of your own. Workouts you logged here stay in this team\'s history.', cta: 'Leave', act: 'leave' }),
  leave: async () => { closeSheet(); setState(await api('POST', '/api/team/leave')); ui.hist = null; },
  'push-toggle': async () => { if (ui.pushOn) { await disablePush(); toast('Notifications off'); } else { await enablePush(); toast('Notifications on'); } render(); },
  install: async () => { if (installEvt) { installEvt.prompt(); installEvt = null; } else openSheet({ type: 'install' }); },
  'install-hide': () => { localStorage.installHide = Date.now(); render(); },
  logout: async () => { await disablePush().catch(() => {}); await api('POST', '/api/logout'); S = null; ui.setup.step = 0; ui.setup.mode = null; ui.tab = 'home'; render(); },
};

const forms = {
  auth: async (f) => setState(await api('POST', ui.auth === 'signup' ? '/api/signup' : '/api/login', { ...f, tz })),
  join: async (f) => {
    const st = await api('POST', '/api/team/join', { code: f.code });
    if (!st.me.onboarded) { ui.setup.mode = 'join'; ui.setup.step = 2; }
    setState(st); delete localStorage.pendingJoin; closeSheet(); ui.hist = null; toast('You joined the team');
  },
  'setup-team': async (f) => {
    const name = f.name.trim();
    if (name !== S.team.name) S = await api('PATCH', '/api/team', { name });
    ui.setup.step = 2; render();
  },
  log: async (f) => {
    const blob = ui.sheet.blob;
    const s = await api('POST', '/api/workouts?caption=' + encodeURIComponent(f.caption || ''), blob, true);
    closeSheet(); ui.tab = 'home'; ui.hist = null; setState(s); scrollTo(0, 0); toast('Logged. Nice work.');
  },
  comment: async (f, el) => { const id = Number(el.dataset.id); setState(await api('POST', `/api/workouts/${id}/comments`, { text: f.text })); refreshWorkoutSheet(id); },
  nudge: async (f, el) => { await api('POST', '/api/nudges', { to: Number(el.dataset.to), message: f.message }); closeSheet(); toast('Nudge sent'); },
  promise: async (f) => { setState(await api('POST', '/api/promises', f)); closeSheet(); toast('Promise sent'); },
  rules: async (f) => { setState(await api('PATCH', '/api/me', { goal_days: Number(f.goal_days), wager: f.wager })); closeSheet(); },
  treat: async (f) => { setState(await api('PATCH', '/api/team', { treat: f.treat, streak_goal: Number(f.streak_goal) })); closeSheet(); },
  teamname: async (f) => { setState(await api('PATCH', '/api/team', { name: f.name })); closeSheet(); },
  remind: async (f, el) => {
    const days = [...el.querySelectorAll('input[name=d]:checked')].map((i) => Number(i.value));
    setState(await api('PATCH', '/api/me', { reminder_days: days, reminder_time: f.time }));
    closeSheet();
    if (days.length && !ui.pushOn) { try { await enablePush(); render(); } catch (e) { toast(e.message); } }
  },
  profile: async (f) => { setState(await api('PATCH', '/api/me', { name: f.name })); toast('Saved'); },
  password: async (f) => { setState(await api('PATCH', '/api/me', f)); closeSheet(); toast('Password updated'); },
  delete: async (f) => { await api('DELETE', '/api/me', f); closeSheet(); S = null; ui.setup.step = 0; ui.setup.mode = null; render(); toast('Account deleted'); },
};

const changes = {
  'cam-file': async (el) => { if (el.files[0]) setShot(await fileToJpeg(el.files[0], 1440)); },
  avatar: async (el) => { if (!el.files[0]) return; setState(await api('POST', '/api/me/avatar', await fileToJpeg(el.files[0], 400, true), true)); renderSheet(); },
};

let busy = false;
async function guarded(fn) {
  if (busy) return; busy = true;
  try { await fn(); } catch (e) { toast(e.message || 'Something went wrong'); } finally { busy = false; }
}
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (el && acts[el.dataset.act]) { if (el.tagName === 'BUTTON' && el.type !== 'submit') ev.preventDefault(); guarded(() => acts[el.dataset.act](el)); }
});
document.addEventListener('submit', (ev) => {
  const el = ev.target.closest('[data-form]'); if (!el) return;
  ev.preventDefault();
  guarded(() => forms[el.dataset.form](Object.fromEntries(new FormData(el)), el));
});
document.addEventListener('change', (ev) => {
  const el = ev.target.closest('[data-change]');
  if (el) guarded(() => changes[el.dataset.change](el));
});
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && ui.sheet) closeSheet(); });

// ---------- boot ----------
const typing = (root) => { const a = document.activeElement; return !!a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !!a.closest(root); };
async function refresh() {
  if (!S || document.hidden || busy || typing('#app')) return;
  try { const s = await api('GET', '/api/state'); if (!ui.sheet || ui.sheet.type !== 'camera') setState(s); } catch {}
}

// Live updates: the server sends "refresh" over a WebSocket whenever something in the team changes.
let sock = null, sockRetry = 0, sockTimer = null;
function connectLive() {
  clearTimeout(sockTimer);
  if (!S || document.hidden || (sock && sock.readyState <= 1)) return;
  const ws = sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?c=${clientId}`);
  ws.onopen = () => { if (sockRetry) refresh(); sockRetry = 0; };
  ws.onmessage = async () => {
    await refresh();
    if (ui.sheet?.type === 'workout' && !typing('#sheet')) refreshWorkoutSheet(ui.sheet.item.id);
  };
  ws.onclose = () => {
    if (sock === ws) sock = null;
    sockRetry = Math.min(sockRetry + 1, 6);
    sockTimer = setTimeout(connectLive, 1000 * 2 ** sockRetry); // 2 s … 64 s; the 60 s poll below still runs meanwhile
  };
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; if (!typing('#app')) render(); });
window.addEventListener('appinstalled', () => { installEvt = null; localStorage.installHide = Date.now(); render(); });
document.addEventListener('visibilitychange', () => { refresh(); connectLive(); });
setInterval(refresh, 60000);

(async function boot() {
  const join = new URLSearchParams(location.search).get('join');
  if (join) { localStorage.pendingJoin = join.toUpperCase().slice(0, 9); history.replaceState(null, '', '/'); }
  const params = new URLSearchParams(location.search), authErr = params.get('auth_error'), linked = params.get('linked');
  if (authErr || linked) history.replaceState(null, '', '/');
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'refresh') refresh(); });
  }
  try {
    S = await api('GET', '/api/state');
    if (S.me.tz !== tz) S = await api('PATCH', '/api/me', { tz });
  } catch { S = null; }
  if (!S) { try { ui.google = (await api('GET', '/api/config')).google; } catch {} }
  if (localStorage.pendingJoin && !S) ui.auth = 'signup';
  render();
  if (authErr) toast({ cancelled: 'Google sign-in was cancelled', unverified: 'That Google account has no verified email', off: 'Google sign-in is not set up on this server' }[authErr] || 'Google sign-in did not work. Please try again.');
  if (linked && S) toast('Google sign-in connected. Your old password was removed — set a new one under Profile & account if you want one.');
  if (S) {
    connectLive();
    pushStatus();
    if (S.me.onboarded && localStorage.pendingJoin && localStorage.pendingJoin !== S.team.code) openSheet({ type: 'join' });
  }
})();
