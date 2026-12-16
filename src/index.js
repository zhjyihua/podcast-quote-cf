// 播客金句短视频工具 — Cloudflare Worker.
// Static frontend: Workers Assets (public/index.html).
// API:
//   POST /api/resolve {url} | GET /api/resolve?url=
//     Resolve a podcast link to episode audio metadata or an episode list.
//     Supported: audio direct links (mp3/m4a/wav/ogg/aac), Xiaoyuzhou episode
//     pages, Apple Podcasts episode/show pages, RSS feeds (latest 15).
//   GET /api/audio?url=<encoded audio url>
//     Range-capable audio proxy (avoids CORS). SSRF-guarded, rate-limited,
//     size-capped, audio content-types only.
//   GET /api/health
// No secrets, no storage: transcription and rendering happen in the browser.

const MAX_AUDIO_BYTES = 400 * 1024 * 1024; // 400 MB hard cap per audio file
const MAX_TEXT_BYTES = 16 * 1024 * 1024; // cap for HTML/RSS fetches
const RESOLVE_TIMEOUT_MS = 20000;
const AUDIO_TIMEOUT_MS = 60000;
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|oga|aac|flac|opus|mp4)(\?|#|$)/i;

// ---------- helpers ----------
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
const fail = (status, code, message) => json({ ok: false, error: code, message }, status);

function clientIp(req) {
  return req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
}
// Best-effort per-IP rate limit (per isolate), same pattern as sibling projects.
const rl = new Map();
function rateLimited(bucket, ip, limit, windowMs) {
  const key = bucket + ':' + ip;
  const now = Date.now();
  const arr = (rl.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  rl.set(key, arr);
  if (rl.size > 4096) rl.clear();
  return arr.length > limit;
}

// ---------- SSRF guard ----------
function isPrivateIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.intranet')) return true;
  if (h === 'metadata.google.internal') return true;
  if (isPrivateIpv4(h)) return true;
  if (h.includes(':')) {
    // IPv6 literal: loopback, link-local, unique-local, unspecified
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (/^f[cd]/.test(h)) return true;
    if (h.startsWith('::ffff:')) return isPrivateIpv4(h.slice(7));
    return false;
  }
  // Bare integer / hex host encodings of IPs (e.g. 2130706433, 0x7f000001)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  return false;
}
function validatePublicUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw { status: 400, code: 'invalid_url', message: '链接格式不正确，请粘贴完整的 http(s) 链接。' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw { status: 400, code: 'invalid_url', message: '只支持 http / https 链接。' };
  }
  if (u.username || u.password) {
    throw { status: 400, code: 'blocked_url', message: '链接中不能包含账号密码，已拒绝。' };
  }
  if (isPrivateHost(u.hostname)) {
    throw { status: 400, code: 'blocked_url', message: '该链接指向内网或本机地址，出于安全原因已拒绝。' };
  }
  return u;
}

// Fetch with manual redirect handling; every hop is SSRF-validated.
async function safeFetch(rawUrl, { method = 'GET', headers = {}, timeoutMs = RESOLVE_TIMEOUT_MS } = {}) {
  let url = validatePublicUrl(rawUrl);
  for (let hop = 0; hop <= 5; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url.toString(), { method, headers, redirect: 'manual', signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      throw { status: 502, code: 'fetch_failed', message: '请求目标站点失败（网络错误或超时），请稍后重试或换一个链接。' };
    }
    clearTimeout(timer);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      url = validatePublicUrl(new URL(loc, url).toString());
      continue;
    }
    return res;
  }
  throw { status: 502, code: 'fetch_failed', message: '链接重定向次数过多，解析失败。' };
}

async function fetchTextLimited(rawUrl, headers) {
  const res = await safeFetch(rawUrl, { headers });
  if (!res.ok) {
    throw { status: 502, code: 'upstream_error', message: `目标站点返回 HTTP ${res.status}，解析失败。链接可能已失效或需要登录。` };
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_TEXT_BYTES) {
    throw { status: 502, code: 'too_large', message: '目标页面过大，解析失败。' };
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), contentType: res.headers.get('content-type') || '', finalUrl: res.url || rawUrl };
}

// ---------- text / XML utilities ----------
function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&amp;/g, '&');
}
function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function tagText(block, name) {
  const re = new RegExp(`<${name.replace(':', '\\:')}(?:\\s[^>]*)?>([\\s\\S]*?)</${name.replace(':', '\\:')}>`, 'i');
  const m = block.match(re);
  return m ? stripTags(m[1]) : '';
}
function tagAttr(block, name, attr) {
  const re = new RegExp(`<${name.replace(':', '\\:')}\\b[^>]*\\b${attr}\\s*=\\s*"([^"]*)"`, 'i');
  const m = block.match(re) || block.match(new RegExp(`<${name.replace(':', '\\:')}\\b[^>]*\\b${attr}\\s*=\\s*'([^']*)'`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}
function parseDuration(v) {
  if (v == null) return null;
  if (typeof v === 'number' && isFinite(v)) return Math.round(v);
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(+s);
  const parts = s.split(':').map((x) => parseInt(x, 10));
  if (parts.some((n) => isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
function metaContent(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${prop}["'][^>]*content\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = html.match(re) || html.match(new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']*)["'][^>]*(?:property|name)\\s*=\\s*["']${prop}["']`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}

// ---------- RSS ----------
function parseRss(xml) {
  const channelMatch = xml.match(/<channel\b[^>]*>([\s\S]*?)<\/channel>/i);
  const channelHead = channelMatch ? channelMatch[1].split(/<item\b/i)[0] : xml.split(/<item\b/i)[0];
  const podcastName = tagText(channelHead, 'title');
  let coverUrl = tagAttr(channelHead, 'itunes:image', 'href') || tagAttr(channelHead, 'media:thumbnail', 'url');
  if (!coverUrl) {
    const imgBlock = channelHead.match(/<image\b[^>]*>([\s\S]*?)<\/image>/i);
    if (imgBlock) coverUrl = tagText(imgBlock[1], 'url');
  }
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) && items.length < 15) {
    const b = m[1];
    const audioUrl = tagAttr(b, 'enclosure', 'url') || tagAttr(b, 'media:content', 'url');
    if (!audioUrl) continue;
    items.push({
      title: tagText(b, 'title') || '未命名单集',
      audioUrl,
      durationSec: parseDuration(tagText(b, 'itunes:duration')),
      pubDate: tagText(b, 'pubDate'),
      coverUrl: tagAttr(b, 'itunes:image', 'href') || coverUrl || '',
      guid: tagText(b, 'guid'),
    });
  }
  return { podcastName, coverUrl, episodes: items };
}
function looksLikeRss(text, contentType) {
  return /xml|rss|atom/i.test(contentType || '') || /^\s*(<\?xml|<rss|<feed)/i.test(text || '') || /<rss[\s>]/i.test((text || '').slice(0, 4000));
}

// ---------- Xiaoyuzhou ----------
function parseXiaoyuzhou(html, pageUrl) {
  const m = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  let pageProps = null;
  if (m) {
    try {
      pageProps = JSON.parse(m[1])?.props?.pageProps || null;
    } catch { /* fall through to regex fallbacks */ }
  }
  const ep = pageProps?.episode;
  if (ep) {
    const audioUrl = ep.media?.source?.url || ep.enclosure?.url || ep.mediaUrl || '';
    const pod = ep.podcast || {};
    if (audioUrl) {
      return {
        ok: true, type: 'episode', source: 'xiaoyuzhou',
        title: ep.title || '未命名单集',
        podcastName: pod.title || '',
        coverUrl: ep.image?.picUrl || pod.image?.picUrl || '',
        durationSec: parseDuration(ep.duration),
        audioUrl, pageUrl,
      };
    }
    throw { status: 422, code: 'parse_failed', message: '小宇宙单集页已打开，但未找到音频地址：该单集可能是付费/私密内容，或页面结构已更新。' };
  }
  const pod = pageProps?.podcast;
  if (pod) {
    // Podcast homepage: list episodes; audio is resolved per-episode on click.
    const eps = Array.isArray(pageProps.episodes) ? pageProps.episodes : (Array.isArray(pod.episodes) ? pod.episodes : []);
    const list = eps.slice(0, 15).map((e) => ({
      title: e.title || '未命名单集',
      audioUrl: '',
      pageUrl: e.eid ? `https://www.xiaoyuzhoufm.com/episode/${e.eid}` : '',
      durationSec: parseDuration(e.duration),
      pubDate: e.pubDate || '',
      coverUrl: e.image?.picUrl || pod.image?.picUrl || '',
      needsResolve: true,
    })).filter((e) => e.pageUrl);
    if (list.length) {
      return { ok: true, type: 'list', source: 'xiaoyuzhou', podcastName: pod.title || '', coverUrl: pod.image?.picUrl || '', episodes: list, pageUrl };
    }
    throw { status: 422, code: 'parse_failed', message: '这是小宇宙播客主页，未能列出单集。请打开具体某一集，粘贴单集链接再试。' };
  }
  // Regex fallback: CDN audio URL + og meta.
  const cdn = html.match(/https:\/\/media\.xyzcdn\.net\/[^"'\\ ]+\.(?:m4a|mp3)/i);
  if (cdn) {
    return {
      ok: true, type: 'episode', source: 'xiaoyuzhou',
      title: metaContent(html, 'og:title') || '小宇宙单集',
      podcastName: '', coverUrl: metaContent(html, 'og:image'),
      durationSec: null, audioUrl: cdn[0], pageUrl,
    };
  }
  throw { status: 422, code: 'parse_failed', message: '未能从小宇宙页面解析出音频：链接可能已失效、单集已下架，或页面结构已更新。请确认链接能在浏览器打开后重试。' };
}

// ---------- Apple Podcasts ----------
async function resolveApple(url) {
  const idMatch = url.pathname.match(/\/id(\d+)/);
  const episodeId = url.searchParams.get('i');
  if (!idMatch && !episodeId) {
    throw { status: 422, code: 'unsupported', message: 'Apple Podcasts 链接缺少播客 ID，请粘贴完整的单集或播客主页链接。' };
  }
  const lookup = async (id, entity) => {
    const res = await safeFetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=${entity}&limit=1`, { headers: { 'User-Agent': DESKTOP_UA } });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.results?.[0] || null;
  };
  let podcastName = '', coverUrl = '', feedUrl = '';
  if (idMatch) {
    const show = await lookup(idMatch[1], 'podcast');
    if (show) {
      podcastName = show.collectionName || show.trackName || '';
      coverUrl = show.artworkUrl600 || show.artworkUrl100 || '';
      feedUrl = show.feedUrl || '';
    }
  }
  let episodeInfo = null;
  if (episodeId) {
    episodeInfo = await lookup(episodeId, 'podcastEpisode');
    if (episodeInfo && !podcastName) {
      podcastName = episodeInfo.collectionName || '';
      coverUrl = episodeInfo.artworkUrl600 || coverUrl;
      feedUrl = feedUrl || episodeInfo.feedUrl || '';
    }
  }
  if (episodeInfo?.episodeUrl) {
    return {
      ok: true, type: 'episode', source: 'apple',
      title: episodeInfo.trackName || 'Apple Podcasts 单集',
      podcastName, coverUrl: episodeInfo.artworkUrl600 || coverUrl,
      durationSec: episodeInfo.trackTimeMillis ? Math.round(episodeInfo.trackTimeMillis / 1000) : null,
      audioUrl: episodeInfo.episodeUrl, pageUrl: url.toString(),
    };
  }
  if (!feedUrl) {
    throw { status: 422, code: 'parse_failed', message: 'Apple Podcasts 未返回该播客的 RSS 地址，无法解析音频。可能是地区限制或链接已失效。' };
  }
  const { text } = await fetchTextLimited(feedUrl, { 'User-Agent': DESKTOP_UA });
  const rss = parseRss(text);
  podcastName = podcastName || rss.podcastName;
  coverUrl = coverUrl || rss.coverUrl;
  if (episodeId) {
    const hit = rss.episodes.find((e) =>
      (e.guid && e.guid.includes(episodeId)) ||
      (episodeInfo?.trackName && e.title === episodeInfo.trackName) ||
      (episodeInfo?.episodeUrl && e.audioUrl === episodeInfo.episodeUrl));
    if (hit) {
      return { ok: true, type: 'episode', source: 'apple', title: hit.title, podcastName, coverUrl: hit.coverUrl || coverUrl, durationSec: hit.durationSec, audioUrl: hit.audioUrl, pageUrl: url.toString() };
    }
    // Episode not in latest 15: hand back the list so the user can pick.
    return { ok: true, type: 'list', source: 'apple', podcastName, coverUrl, episodes: rss.episodes, pageUrl: url.toString(), note: '未在最近 15 集里定位到该单集，请从列表里手动选择。' };
  }
  if (!rss.episodes.length) {
    throw { status: 422, code: 'parse_failed', message: '该播客的 RSS 里没有找到可播放的单集音频。' };
  }
  return { ok: true, type: 'list', source: 'apple', podcastName, coverUrl, episodes: rss.episodes, pageUrl: url.toString() };
}

// ---------- direct audio ----------
async function probeAudio(urlStr) {
  let res;
  try {
    res = await safeFetch(urlStr, { method: 'HEAD', headers: { 'User-Agent': DESKTOP_UA } });
  } catch {
    // Some CDNs reject HEAD outright; fall back to a 1-byte range GET.
    res = await safeFetch(urlStr, { headers: { 'User-Agent': DESKTOP_UA, Range: 'bytes=0-0' } });
  }
  if (res.status === 405 || res.status === 501) {
    res = await safeFetch(urlStr, { headers: { 'User-Agent': DESKTOP_UA, Range: 'bytes=0-0' } });
  }
  if (!res.ok && res.status !== 206) {
    throw { status: 502, code: 'upstream_error', message: `音频链接返回 HTTP ${res.status}，可能已失效或需要登录。` };
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const len = +(res.headers.get('content-length') || 0);
  if (len > MAX_AUDIO_BYTES) {
    throw { status: 413, code: 'too_large', message: '音频文件超过 400MB 上限，暂不支持处理这么大的文件。' };
  }
  if (!isAudioContentType(ct, urlStr)) {
    throw { status: 422, code: 'not_audio', message: `该链接返回的不是音频（${ct || '未知类型'}）。请粘贴音频直链、小宇宙单集、Apple Podcasts 或 RSS 链接。` };
  }
  const name = decodeURIComponent(new URL(urlStr).pathname.split('/').pop() || '音频单集').replace(/\.(mp3|m4a|wav|ogg|aac|flac)$/i, '');
  return { ok: true, type: 'episode', source: 'direct', title: name || '音频单集', podcastName: '', coverUrl: '', durationSec: null, audioUrl: urlStr, pageUrl: urlStr, sizeBytes: len || null };
}
function isAudioContentType(ct, urlStr) {
  if (!ct) return AUDIO_EXT_RE.test(urlStr);
  if (ct.startsWith('audio/')) return true;
  if (ct === 'application/ogg') return true;
  if (ct === 'application/octet-stream' && AUDIO_EXT_RE.test(urlStr)) return true;
  if (ct === 'video/mp4' && /\.(m4a|mp4)(\?|#|$)/i.test(urlStr)) return true;
  return false;
}

// ---------- resolve ----------
async function handleResolve(req, url) {
  const ip = clientIp(req);
  if (rateLimited('resolve', ip, 30, 60 * 1000)) return fail(429, 'rate_limited', '请求太频繁，请稍等一分钟再试。');
  let raw = url.searchParams.get('url') || '';
  if (req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    raw = body.url || raw;
  }
  if (!raw) return fail(400, 'invalid_url', '请先粘贴链接。');
  try {
    const u = validatePublicUrl(raw);
    const host = u.hostname.toLowerCase();
    // Xiaoyuzhou (incl. xyzfm.link short links after redirect resolution below)
    if (host === 'www.xiaoyuzhoufm.com' || host === 'xiaoyuzhoufm.com') {
      const XYZ_HEADERS = {
        'User-Agent': MOBILE_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://www.xiaoyuzhoufm.com/',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Upgrade-Insecure-Requests': '1',
      };
      const cacheKey = new Request('https://cache.podcast-quote/resolve?u=' + encodeURIComponent(u.toString()));
      try {
        const hit = await caches.default.match(cacheKey);
        if (hit) return json(await hit.json());
      } catch { /* cache is best-effort */ }
      const storeCache = async (data) => {
        try {
          await caches.default.put(cacheKey, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=21600' } }));
        } catch { /* ignore */ }
      };
      try {
        const { text } = await fetchTextLimited(u.toString(), XYZ_HEADERS);
        const data = parseXiaoyuzhou(text, u.toString());
        await storeCache(data);
        return json(data);
      } catch (e) {
        if (e && e.code === 'upstream_error') {
          // Xiaoyuzhou's WAF blocks/rate-limits datacenter IPs. Fall back to
          // public fetch proxies (their networks differ), two rounds with a
          // pause because 429/522 from these proxies is usually transient.
          // The frontend also retries from the user's own network.
          const proxies = [
            { u: `https://api.allorigins.win/raw?url=${encodeURIComponent(u.toString())}` },
            { u: `https://r.jina.ai/${u.toString()}`, jina: true },
            { u: `https://api.allorigins.win/get?url=${encodeURIComponent(u.toString())}`, json: true },
          ];
          let lastErr = e;
          for (let round = 0; round < 2; round++) {
            if (round > 0) await new Promise((r) => setTimeout(r, 1500));
            for (const p of proxies) {
              try {
                const headers = p.jina
                  ? { 'User-Agent': DESKTOP_UA, 'x-respond-with': 'html' }
                  : { 'User-Agent': DESKTOP_UA };
                let { text } = await fetchTextLimited(p.u, headers);
                if (p.json) {
                  try { const j = JSON.parse(text); if (j && j.contents) text = j.contents; } catch { /* keep raw */ }
                }
                const data = parseXiaoyuzhou(text, u.toString());
                await storeCache(data);
                return json(data);
              } catch (pe) {
                lastErr = pe;
              }
            }
          }
          throw lastErr;
        }
        throw e;
      }
    }
    if (host === 'xyzfm.link') {
      const { text, finalUrl } = await fetchTextLimited(u.toString(), { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' });
      return json(parseXiaoyuzhou(text, finalUrl || u.toString()));
    }
    // Apple Podcasts
    if (host === 'podcasts.apple.com' || host === 'itunes.apple.com') {
      return json(await resolveApple(u));
    }
    // Audio direct link by extension
    if (AUDIO_EXT_RE.test(u.pathname)) {
      return json(await probeAudio(u.toString()));
    }
    // Generic fetch: RSS feed or a webpage with og:audio / <audio>
    const { text, contentType } = await fetchTextLimited(u.toString(), { 'User-Agent': DESKTOP_UA, Accept: 'application/rss+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.5' });
    if (looksLikeRss(text, contentType)) {
      const rss = parseRss(text);
      if (!rss.episodes.length) return fail(422, 'parse_failed', 'RSS 里没有找到带音频的单集，请确认这是播客 RSS 链接。');
      return json({ ok: true, type: 'list', source: 'rss', podcastName: rss.podcastName, coverUrl: rss.coverUrl, episodes: rss.episodes, pageUrl: u.toString() });
    }
    if (/text\/html/i.test(contentType) || /<html/i.test(text.slice(0, 2000))) {
      const ogAudio = metaContent(text, 'og:audio') || metaContent(text, 'og:audio:url');
      const audioTag = text.match(/<audio[^>]+src\s*=\s*["']([^"']+)["']/i);
      const xyz = text.match(/https:\/\/media\.xyzcdn\.net\/[^"'\\ ]+\.(?:m4a|mp3)/i);
      const found = ogAudio || (audioTag && audioTag[1]) || (xyz && xyz[0]);
      if (found) {
        const abs = new URL(decodeEntities(found), u).toString();
        validatePublicUrl(abs);
        return json({ ok: true, type: 'episode', source: 'webpage', title: metaContent(text, 'og:title') || '播客单集', podcastName: '', coverUrl: metaContent(text, 'og:image'), durationSec: null, audioUrl: abs, pageUrl: u.toString() });
      }
      return fail(422, 'unsupported', '无法识别这个链接。请粘贴：小宇宙单集链接、Apple Podcasts 链接、播客 RSS 链接，或 mp3/m4a/wav 音频直链。');
    }
    // Last resort: maybe it is audio served without an extension.
    return json(await probeAudio(u.toString()));
  } catch (e) {
    if (e && e.code) return fail(e.status || 400, e.code, e.message);
    return fail(502, 'fetch_failed', '解析失败，请检查链接后重试。');
  }
}

// ---------- audio proxy ----------
async function handleAudio(req, url) {
  const ip = clientIp(req);
  if (rateLimited('audio', ip, 240, 60 * 1000)) return fail(429, 'rate_limited', '下载请求太频繁，请稍等一分钟再试。');
  const raw = url.searchParams.get('url') || '';
  if (!raw) return fail(400, 'invalid_url', '缺少音频地址。');
  let target;
  try {
    target = validatePublicUrl(raw);
  } catch (e) {
    return fail(e.status || 400, e.code || 'invalid_url', e.message);
  }
  const headers = { 'User-Agent': DESKTOP_UA, Accept: 'audio/*,*/*;q=0.5' };
  const range = req.headers.get('range');
  if (range) headers.Range = range;
  let res;
  try {
    res = await safeFetch(target.toString(), { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, timeoutMs: AUDIO_TIMEOUT_MS });
  } catch (e) {
    return fail(e.status || 502, e.code || 'fetch_failed', e.message || '音频下载失败。');
  }
  if (!res.ok && res.status !== 206) {
    return fail(502, 'upstream_error', `音频源站返回 HTTP ${res.status}，下载失败。链接可能已失效。`);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!isAudioContentType(ct, target.toString())) {
    return fail(422, 'not_audio', `该地址返回的不是音频（${ct || '未知类型'}），已拒绝代理。`);
  }
  const total = parseTotalLength(res.headers);
  if (total && total > MAX_AUDIO_BYTES) {
    return fail(413, 'too_large', '音频文件超过 400MB 上限，暂不支持处理这么大的文件。');
  }
  const out = new Headers();
  out.set('Content-Type', ct || 'audio/mpeg');
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'private, max-age=3600');
  const cl = res.headers.get('content-length');
  if (cl) out.set('Content-Length', cl);
  const cr = res.headers.get('content-range');
  if (cr) out.set('Content-Range', cr);
  return new Response(req.method === 'HEAD' ? null : res.body, { status: res.status, headers: out });
}
function parseTotalLength(headers) {
  const cr = headers.get('content-range') || '';
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return +m[1];
  const cl = headers.get('content-length');
  return cl ? +cl : null;
}

// ---------- /api/transcribe ----------
// POST raw 16kHz mono WAV bytes (one slice, <= ~6 min). Returns timestamped
// segments via Workers AI Whisper. The browser slices long episodes itself,
// so this endpoint never fetches URLs (no SSRF surface).
const MAX_TRANSCRIBE_BYTES = 12 * 1024 * 1024;
function toBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}
async function handleTranscribe(req, env) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const jfail = (status, code, message) => json({ ok: false, error: code, message }, status, cors);
  if (!env.AI) return jfail(503, 'ai_unavailable', '服务器转写暂未启用，请改用浏览器转写。');
  if (rateLimited('transcribe', clientIp(req), 40, 60000)) return jfail(429, 'rate_limited', '请求太频繁，请稍后再试。');
  const buf = new Uint8Array(await req.arrayBuffer());
  if (!buf.length) return jfail(400, 'empty', '没有收到音频数据。');
  if (buf.length > MAX_TRANSCRIBE_BYTES) return jfail(413, 'too_large', '音频分片过大，请缩短分片后重试。');
  const b64 = toBase64(buf);
  let out = null;
  let lastErr = '';
  for (const model of ['@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper']) {
    try {
      out = await env.AI.run(model, { audio: b64 });
      if (out) break;
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
  }
  if (!out) return jfail(502, 'transcribe_failed', '服务器转写失败：' + lastErr.slice(0, 200));
  let segments = [];
  if (Array.isArray(out.segments) && out.segments.length) {
    segments = out.segments
      .map((s) => ({ start: +(s.start || 0), end: +(s.end != null ? s.end : (s.start || 0) + 5), text: String(s.text || '').trim() }))
      .filter((s) => s.text);
  } else if (out.text && String(out.text).trim()) {
    segments = [{ start: 0, end: 0, text: String(out.text).trim() }];
  }
  return json({ ok: true, segments, text: String(out.text || '') }, 200, cors);
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/health') return json({ ok: true, service: 'podcast-quote-tool' });
    if (url.pathname === '/api/resolve' && (req.method === 'GET' || req.method === 'POST')) return handleResolve(req, url);
    if (url.pathname === '/api/audio' && (req.method === 'GET' || req.method === 'HEAD')) return handleAudio(req, url);
    if (url.pathname === '/api/transcribe' && (req.method === 'POST' || req.method === 'OPTIONS')) return handleTranscribe(req, env);
    if (url.pathname.startsWith('/api/')) return fail(404, 'not_found', '接口不存在。');
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('Not found', { status: 404 });
  },
};
