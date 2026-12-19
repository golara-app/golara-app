// GOLARA push sender — Cloudflare Worker (free) + FCM HTTP v1 (free)
// Cron: every minute. State in KV, written only when something changed
// (Workers Free KV limit is 1,000 writes/day; a write every minute = 1,440).
// Secrets (wrangler secret put): FCM_SERVICE_ACCOUNT (full JSON), ADMIN_TOKEN
// Vars: FCM_PROJECT_ID. Binding: STATE (KV namespace).

const LEAGUES = [
  ['ksa.1','الدوري السعودي'],['eng.1','الدوري الإنجليزي'],['esp.1','الدوري الإسباني'],
  ['ita.1','الدوري الإيطالي'],['ger.1','الدوري الألماني'],['fra.1','الدوري الفرنسي'],
  ['uefa.champions','دوري أبطال أوروبا'],['uefa.europa','الدوري الأوروبي'],
  ['afc.champions','دوري أبطال آسيا'],['caf.champions','دوري أبطال أفريقيا'],
  ['ned.1','الدوري الهولندي'],['por.1','الدوري البرتغالي'],['tur.1','الدوري التركي'],
  ['sco.1','الدوري الاسكتلندي'],['bel.1','الدوري البلجيكي'],['eng.2','تشامبيونشيب إنجلترا'],
  ['usa.1','الدوري الأمريكي'],['mex.1','الدوري المكسيكي'],['bra.1','الدوري البرازيلي'],
  ['arg.1','الدوري الأرجنتيني']
];
const NEWS_RSS = 'https://www.skynewsarabia.com/rss/sport.xml';

// ---------- pure diff logic (unit-tested) ----------
// match: {id, league, home, away, hs, as, state: 'pre'|'in'|'post'}
export function diffMatches(prev, curr) {
  const out = [];
  const before = new Map((prev || []).map(m => [m.id, m]));
  for (const m of curr) {
    const p = before.get(m.id);
    if (!p) continue; // first sighting = baseline, never notify
    const score = `${m.home} ${m.hs} - ${m.as} ${m.away}`;
    if (p.state === 'pre' && m.state === 'in')
      out.push({ topic: 'golara_matches', tag: `start-${m.id}`, title: '⚽ بدأت المباراة', body: `${score} · ${m.league}` });
    else if (p.state === 'in' && m.state === 'post')
      out.push({ topic: 'golara_matches', tag: `end-${m.id}`, title: '🏁 انتهت المباراة', body: `${score} · ${m.league}` });
    else if (m.state === 'in' && (m.hs > p.hs || m.as > p.as))
      out.push({ topic: 'golara_goals', tag: `goal-${m.id}-${m.hs}-${m.as}`, title: '⚽ هدف!', body: `${score} · ${m.league}` });
  }
  return out;
}
export function diffNews(prevIds, items) {
  if (!prevIds) return []; // baseline
  const seen = new Set(prevIds);
  return items.filter(i => !seen.has(i.id)).slice(0, 3).map(i => ({
    topic: 'golara_news', tag: `news-${i.id}`, title: '📰 خبر جديد', body: i.title
  }));
}
export function parseNews(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && items.length < 20) {
    const block = m[1];
    const pick = tag => {
      const x = block.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
      return x ? x[1].trim() : '';
    };
    const title = pick('title'), link = pick('link'), guid = pick('guid') || link;
    if (title && guid) items.push({ id: guid.slice(-80), title });
  }
  return items;
}
export function compact(matches) {
  // only fields that trigger notifications; clock excluded so KV writes stay rare
  return matches.map(m => ({ id: m.id, league: m.league, home: m.home, away: m.away, hs: m.hs, as: m.as, state: m.state }));
}

// ---------- fetching ----------
function riyadhDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).replace(/-/g, '');
}
async function fetchMatches() {
  const date = riyadhDate();
  const jobs = LEAGUES.map(async ([code, name]) => {
    try {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${code}/scoreboard?dates=${date}`,
        { cf: { cacheTtl: 30 } });
      if (!r.ok) return [];
      const d = await r.json();
      return (d.events || []).map(e => {
        const c = (e.competitions || [])[0] || {};
        const cs = c.competitors || [];
        const home = cs.find(x => x.homeAway === 'home') || cs[0] || {};
        const away = cs.find(x => x.homeAway === 'away') || cs[1] || {};
        return {
          id: String(e.id), league: name,
          home: (home.team || {}).shortDisplayName || (home.team || {}).displayName || '',
          away: (away.team || {}).shortDisplayName || (away.team || {}).displayName || '',
          hs: Number(home.score || 0), as: Number(away.score || 0),
          state: ((e.status || {}).type || {}).state || 'pre'
        };
      });
    } catch { return []; }
  });
  return (await Promise.all(jobs)).flat();
}
async function fetchNews() {
  try {
    const r = await fetch(NEWS_RSS, { cf: { cacheTtl: 60 } });
    if (!r.ok) return [];
    return parseNews(await r.text());
  } catch { return []; }
}

// ---------- FCM HTTP v1 with service-account OAuth (WebCrypto RS256) ----------
let cachedToken = null; // {value, exp}
function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp > now + 60) return cachedToken.value;
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), ch => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${header}.${claim}`));
  const jwt = `${header}.${claim}.${b64url(sig)}`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
  });
  if (!r.ok) throw new Error(`oauth ${r.status}`);
  const d = await r.json();
  cachedToken = { value: d.access_token, exp: now + (d.expires_in || 3600) };
  return cachedToken.value;
}
async function sendFcm(env, n) {
  const token = await accessToken(env);
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: {
      topic: n.topic,
      notification: { title: n.title, body: n.body },
      data: { tag: n.tag },
      android: { priority: 'high', ttl: '3600s', collapse_key: n.tag,
        notification: { channel_id: n.topic === 'golara_goals' ? 'goals' : n.topic === 'golara_news' ? 'news' : 'matches', tag: n.tag } }
    } })
  });
  if (!r.ok) console.log('fcm fail', r.status, await r.text());
  return r.ok;
}

// ---------- main run ----------
async function run(env) {
  const [matches, news] = await Promise.all([fetchMatches(), fetchNews()]);
  const stateRaw = await env.STATE.get('state');
  const prev = stateRaw ? JSON.parse(stateRaw) : null;
  const curr = compact(matches);
  const notes = [
    ...diffMatches(prev && prev.matches, curr),
    ...diffNews(prev && prev.newsIds, news)
  ];
  for (const n of notes.slice(0, 20)) await sendFcm(env, n);
  const next = JSON.stringify({ matches: curr, newsIds: news.map(i => i.id) });
  if (next !== stateRaw) await env.STATE.put('state', next); // write only on change
  return { matches: curr.length, news: news.length, sent: notes.length, baseline: !prev };
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true, app: 'golara-push' });
    if (url.pathname === '/run' || url.pathname === '/test') {
      if (!env.ADMIN_TOKEN || req.headers.get('x-admin-token') !== env.ADMIN_TOKEN)
        return new Response('unauthorized', { status: 401 });
      if (url.pathname === '/test') {
        const ok = await sendFcm(env, { topic: 'golara_news', tag: `test-${Date.now()}`,
          title: '🔔 GOLARA', body: 'إشعار تجريبي: الإشعارات الفورية تعمل' });
        return Response.json({ ok });
      }
      return Response.json(await run(env));
    }
    return new Response('GOLARA push sender', { status: 200 });
  }
};
