/*
  harper-steam-news: Harper & Lyre's Steam news, for the site's news scroll.

    GET /?count=6&maxlength=500  → Steam's GetNewsForApp JSON (cached 15 minutes)

  When Steam fails, the site gets the last good copy this isolate saw, or a
  502 with { error } (the site already shows its fallback for that), and
  Mailroom gets one alert per isolate per 30 minutes, so an outage can't
  flood #site-alerts.
*/

const STEAM_NEWS = 'https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/';
const APP_ID = 3579710;
const MAILBOX = 'harperandlyre-website';
const ALERT_EVERY_MS = 30 * 60 * 1000;

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

// Per-isolate memory: a fallback copy and the alert throttle. (The Cache API
// does nothing on workers.dev, so there's no shared store to lean on here.)
const lastGood = new Map();
let lastAlertAt = 0;

function clampInt(value, fallback, min, max) {
	const n = Number.parseInt(value ?? '', 10);
	return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function reply(body, status, cacheControl, extra = {}) {
	return new Response(body, {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl, ...CORS, ...extra },
	});
}

async function alertMailroom(env, error, detail) {
	if (!env.MAILROOM || Date.now() - lastAlertAt < ALERT_EVERY_MS) return;
	lastAlertAt = Date.now();
	try {
		const result = await env.MAILROOM.send(MAILBOX, {
			type: 'steam-news',
			level: 'error',
			title: 'Steam news feed is failing',
			message: `harper-steam-news couldn't load news from Steam, so the site's news scroll is ${detail}.`,
			url: 'https://www.harperandlyre.com/',
			fields: { Error: String(error?.message ?? error), Worker: 'harper-steam-news' },
		});
		if (!result?.ok) {
			lastAlertAt = 0; // not sent: let the next failure try again
			console.warn(JSON.stringify({ msg: 'mailroom refused', error: result?.error }));
		}
	} catch (err) {
		lastAlertAt = 0;
		console.warn(JSON.stringify({ msg: 'mailroom unreachable', error: String(err) }));
	}
}

export default {
	async fetch(request, env, ctx) {
		if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
		if (request.method !== 'GET' && request.method !== 'HEAD') return reply('{"error":"Use GET."}', 405, 'no-store');

		const url = new URL(request.url);
		const count = clampInt(url.searchParams.get('count'), 6, 1, 20);
		const maxLength = clampInt(url.searchParams.get('maxlength'), 500, 0, 5000);
		const key = `${count}:${maxLength}`;
		const steamUrl = `${env.STEAM_NEWS_URL || STEAM_NEWS}?appid=${APP_ID}&count=${count}&maxlength=${maxLength}&format=json`;

		try {
			const res = await fetch(steamUrl, { signal: AbortSignal.timeout(8000) });
			if (!res.ok) throw new Error(`Steam answered HTTP ${res.status}`);
			const data = await res.json();
			if (!Array.isArray(data?.appnews?.newsitems)) throw new Error('Steam sent no news items');
			const body = JSON.stringify(data);
			lastGood.set(key, body);
			return reply(body, 200, 'public, max-age=900');
		} catch (err) {
			console.error(JSON.stringify({ msg: 'steam fetch failed', error: String(err?.message ?? err), count, maxLength }));
			const stale = lastGood.get(key);
			ctx.waitUntil(alertMailroom(env, err, stale ? 'showing an older copy' : 'empty'));
			if (stale) return reply(stale, 200, 'public, max-age=60', { 'X-Steam-News': 'stale' });
			return reply(JSON.stringify({ error: 'Steam news is unavailable right now.' }), 502, 'no-store');
		}
	},
};
