import { createFileRoute } from '@tanstack/react-router';
import { DEFAULT_CONFIG, fetchChannels, formatIST, normalizeChannels } from '@/lib/iptv-engine';
import { debugIndianTunnel, fetchWithOptionalRelay, getIndianProxyList } from '@/lib/indian-proxy';
import {
  alignAvWindows,
  decryptCencMedia,
  parseClearKeyMap,
  parseMpdXml,
  resolveDashUrl,
  rewriteMpdForProxy,
  stripCencInit,
} from '@/lib/mblive-hls';
import { NormalizedChannel } from '@/lib/types';

function corsHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    ...extra,
  };
}

function channelHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function getParam(u: URL, k: string, def = ''): string {
  return (u.searchParams.get(k) ?? def).trim();
}

async function getNormalizedCatalog(refresh = false, edgeOrigin = 'https://cache.plugx.internal') {
  const { channels, generatedAt } = await fetchChannels(DEFAULT_CONFIG, refresh, edgeOrigin);
  const { norm, groupCounts, earliestExp } = normalizeChannels(channels, generatedAt, DEFAULT_CONFIG);
  return { norm, groupCounts, earliestExp, generatedAt };
}

function findChannel(list: NormalizedChannel[], id: string): NormalizedChannel | undefined {
  return list.find((c) => c.id === id);
}

function getEdgeCache(): Cache | undefined {
  return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

async function serveDashSegment(
  seg: string,
  hdrs: Record<string, string>,
  relay: string,
  via: string,
): Promise<Response> {
  const isInit = !/-\d+\.(?:dash|m4s|mp4)(?:\?|$)/i.test(seg);
  const ttlSec = isInit ? 300 : 45;
  const cache = !relay ? getEdgeCache() : undefined;
  const cacheReq = cache ? new Request(`https://cache.plugx.internal/dash_seg?seg=${encodeURIComponent(seg)}`) : null;

  if (cache && cacheReq) {
    try {
      const hit = await cache.match(cacheReq);
      if (hit) {
        const outHdrs = new Headers(hit.headers);
        outHdrs.set('Access-Control-Allow-Origin', '*');
        outHdrs.set('X-Edge-Cache', 'HIT');
        return new Response(hit.body, { status: hit.status, headers: outHdrs });
      }
    } catch {
      /* ignore cache match errors */
    }
  }

  const up = await fetchWithOptionalRelay(seg, hdrs, relay, via);
  const viaHdr = up.headers.get('X-Proxy-Via');
  const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
  if (!up.ok) return new Response(`DASH seg ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });

  const buf = await up.arrayBuffer();
  const contentType = up.headers.get('content-type') || 'video/mp4';
  const respHeaders = corsHeaders({
    'Content-Type': contentType,
    'Cache-Control': `public, max-age=${ttlSec}`,
    'X-Edge-Cache': 'MISS',
    ...extraVia,
  });

  if (cache && cacheReq && buf.byteLength > 0 && buf.byteLength < 8 * 1024 * 1024) {
    const toStore = new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': `public, max-age=${ttlSec}`,
        ...extraVia,
      },
    });
    void cache.put(cacheReq, toStore).catch(() => {});
  }

  return new Response(buf, { status: 200, headers: respHeaders });
}

export const Route = createFileRoute('/api/mblive')({
  server: {
    handlers: {
      OPTIONS: async () => new Response(null, { status: 204, headers: corsHeaders() }),
      GET: async ({ request }) => {
        const reqUrl = new URL(request.url);
        const action = getParam(reqUrl, 'action', 'channels').toLowerCase();
        const cdn = getParam(reqUrl, 'cdn', 'mblive').toLowerCase();
        const via = getParam(reqUrl, 'via', 'auto');
        const relay = getParam(reqUrl, 'relay', '');
        const refresh = getParam(reqUrl, 'refresh') === '1';
        const apiBase = `${reqUrl.origin}/api/mblive`;

        if (action === 'proxies' || action === 'probe_proxies') {
          const list = await getIndianProxyList(refresh || action === 'probe_proxies');
          return Response.json(
            {
              success: true,
              count: list.length,
              proxies: list.slice(0, 60),
              sources: [
                'proxifly/free-proxy-list (IN)',
                'databay-labs/free-proxy-list (IN)',
                'geonode IN',
                'curated 816a2e3e relays',
              ],
            },
            { headers: corsHeaders() },
          );
        }

        const id = getParam(reqUrl, 'id');
        const segParamCk = getParam(reqUrl, 'ck');
        const segParamKey = getParam(reqUrl, 'k');

        // Zero-catalog fast path for `dash_seg` when cookie is carried inline in URL
        if (action === 'dash_seg' && segParamCk !== '') {
          const seg = getParam(reqUrl, 'seg');
          if (!seg) return new Response('Missing seg', { status: 400, headers: corsHeaders() });
          const segHdrs: Record<string, string> = {
            'User-Agent': 'Premium Plugx',
            Cookie: segParamCk,
          };
          return serveDashSegment(seg, segHdrs, relay, via);
        }

        // Zero-catalog fast path for `seg` when cookie/key are carried directly in the URL
        if (action === 'seg' && segParamCk !== '') {
          const u = getParam(reqUrl, 'u');
          const init = getParam(reqUrl, 'init') === '1';
          if (!u) return new Response('Missing u', { status: 400, headers: corsHeaders() });
          const segHdrs: Record<string, string> = {
            'User-Agent': 'Premium Plugx',
            Cookie: segParamCk,
          };
          const up = await fetchWithOptionalRelay(u, segHdrs, relay, via);
          const viaHdr = up.headers.get('X-Proxy-Via');
          const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
          if (!up.ok) return new Response(`Seg ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });
          const bin = new Uint8Array(await up.arrayBuffer());
          const cleanKey = segParamKey.replace(/[^0-9a-f]/gi, '').toLowerCase();

          if (init) {
            const out = cleanKey.length === 32 || getParam(reqUrl, 'enc') === '1' ? stripCencInit(bin) : bin;
            return new Response(out as unknown as BodyInit, {
              headers: corsHeaders({ 'Content-Type': 'video/mp4', 'Cache-Control': 'max-age=300', ...extraVia }),
            });
          }

          const out = cleanKey.length === 32 ? await decryptCencMedia(bin, cleanKey) : bin;
          return new Response(out as unknown as BodyInit, {
            headers: corsHeaders({ 'Content-Type': 'video/iso.segment', 'Cache-Control': 'no-store', ...extraVia }),
          });
        }

        // Zero-catalog fast paths for `seg` and `hls` track playlists when params are inline
        const trackParam = getParam(reqUrl, 'track');
        const inlineMpd = getParam(reqUrl, 'mpd');
        const inlineKeys = getParam(reqUrl, 'keys');
        if (action === 'hls' && trackParam && inlineMpd && segParamCk) {
          const inlineCh: NormalizedChannel = {
            id,
            name: id,
            group: 'General',
            logo: '',
            manifest: 'mpd',
            type: 'dash',
            url: inlineMpd,
            cookie: segParamCk,
            clearkey: inlineKeys,
            exp: null,
          };
          const rep = getParam(reqUrl, 'rep');
          const viaQ = via !== 'auto' ? `&via=${encodeURIComponent(via)}` : '';
          const relayQ = relay ? `&relay=${encodeURIComponent(relay)}` : '';
          const idEnc = encodeURIComponent(id);
          const hdrsInline: Record<string, string> = { 'User-Agent': 'Premium Plugx', Cookie: segParamCk };
          const up = await fetchWithOptionalRelay(inlineCh.url, hdrsInline, relay, via);
          const viaHdr = up.headers.get('X-Proxy-Via');
          const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
          const effViaQ = via !== 'auto' ? viaQ : (viaHdr ? `&via=${encodeURIComponent(viaHdr)}` : '');
          if (!up.ok) return new Response(`Upstream ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });
          const mpd = parseMpdXml(await up.text(), inlineCh.url);
          const aTrack = mpd.audio[0];
          const refV = mpd.video[0];
          if (!mpd.success || !refV) return new Response('MPD parse error', { status: 502, headers: corsHeaders(extraVia) });

          const pool = trackParam === 'a' ? mpd.audio : mpd.video;
          const sel = (rep ? pool.find((t) => t.id === rep) : undefined) || pool[0];
          if (!sel) return new Response('Track not found', { status: 404, headers: corsHeaders(extraVia) });

          const { vTail, aTail, seq } = alignAvWindows(refV.segments, aTrack?.segments || [], 6);
          const segs = trackParam === 'a' ? aTail : sel.id === refV.id ? vTail : sel.segments.slice(-vTail.length);
          const targetDur = Math.max(2, ...segs.map((s) => Math.ceil(s.dur)));
          const kidQ = sel.kid ? `&kid=${encodeURIComponent(sel.kid)}` : '';
          const ckMap = parseClearKeyMap(inlineCh.clearkey);
          const resolvedKey = (sel.kid && ckMap[sel.kid]) || Object.values(ckMap)[0] || '';
          const keyFastQ = resolvedKey ? `&k=${resolvedKey}&enc=1` : '';
          const ckFastQ = `&ck=${encodeURIComponent(segParamCk)}`;

          const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${targetDur}`, `#EXT-X-MEDIA-SEQUENCE:${seq}`];
          if (sel.init) {
            lines.push(
              `#EXT-X-MAP:URI="${apiBase}?action=seg&id=${idEnc}&init=1${kidQ}${keyFastQ}${ckFastQ}${effViaQ}${relayQ}&u=${encodeURIComponent(sel.init)}"`,
            );
          }
          for (const s of segs) {
            lines.push(`#EXTINF:${s.dur.toFixed(3)},`);
            lines.push(`${apiBase}?action=seg&id=${idEnc}&init=0${kidQ}${keyFastQ}${ckFastQ}${effViaQ}${relayQ}&u=${encodeURIComponent(s.url)}`);
          }
          return new Response(lines.join('\n') + '\n', {
            headers: corsHeaders({ 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store', ...extraVia }),
          });
        }

        const { norm, groupCounts, earliestExp, generatedAt } = await getNormalizedCatalog(refresh, reqUrl.origin);

        if (action === 'channels') {
          const q = getParam(reqUrl, 'q').toLowerCase();
          const group = getParam(reqUrl, 'group');
          const hdOnly = getParam(reqUrl, 'hd') === '1';

          const mbliveList = norm.filter((c) => channelHost(c.url) === 'jiotvmblive.cdn.jio.com');
          const sourceList = cdn === 'all' ? norm : mbliveList;

          const groups: Record<string, number> = {};
          const filtered = sourceList.filter((c) => {
            groups[c.group] = (groups[c.group] ?? 0) + 1;
            if (group && c.group.toLowerCase() !== group.toLowerCase()) return false;
            if (hdOnly && !/\bHD\b/i.test(c.name)) return false;
            if (q && !c.name.toLowerCase().includes(q) && !c.id.toLowerCase().includes(q) && !c.group.toLowerCase().includes(q)) {
              return false;
            }
            return true;
          });

          const indianPool = await getIndianProxyList(false);

          return Response.json(
            {
              success: true,
              source: DEFAULT_CONFIG.apis[0],
              cdn,
              total_raw: norm.length,
              mblive_total: mbliveList.length,
              count: filtered.length,
              cookie_exp: earliestExp,
              cookie_exp_ist: earliestExp ? formatIST(earliestExp) : 'Unknown',
              generated_ist: formatIST(generatedAt),
              indian_proxies: {
                total_pool: indianPool.length,
              },
              groups: Object.keys(groups).length ? groups : groupCounts,
              channels: filtered.map((c) => ({
                ...c,
                host: channelHost(c.url),
                is_mblive: channelHost(c.url) === 'jiotvmblive.cdn.jio.com',
                is_hd: /\bHD\b/i.test(c.name),
                hls_url: `${apiBase}?action=hls&id=${encodeURIComponent(c.id)}`,
                dash_proxy_url: `${apiBase}?action=mpd&id=${encodeURIComponent(c.id)}`,
              })),
            },
            { headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
          );
        }

        if (action === 'm3u8' || action === 'playlist') {
          const mode = getParam(reqUrl, 'mode', 'hls').toLowerCase(); // hls | dash | proxy_dash
          const group = getParam(reqUrl, 'group');
          const q = getParam(reqUrl, 'q').toLowerCase();
          const hdOnly = getParam(reqUrl, 'hd') === '1';
          const dl = getParam(reqUrl, 'dl') === '1';

          const list = norm.filter((c) => {
            if (cdn === 'mblive' && channelHost(c.url) !== 'jiotvmblive.cdn.jio.com') return false;
            if (group && c.group.toLowerCase() !== group.toLowerCase()) return false;
            if (hdOnly && !/\bHD\b/i.test(c.name)) return false;
            if (q && !c.name.toLowerCase().includes(q) && !c.id.toLowerCase().includes(q)) return false;
            return true;
          });

          const viaQ = via !== 'auto' ? `&via=${encodeURIComponent(via)}` : '';
          const relayQ = relay ? `&relay=${encodeURIComponent(relay)}` : '';
          const lines: string[] = [
            '#EXTM3U x-tvg-url="https://avkb.short.gy/jioepg.xml.gz"',
            `# JioTVMBLive | Mode: ${mode} | CDN: ${cdn} | Channels: ${list.length}`,
          ];

          for (const c of list) {
            const name = c.name.replace(/[\r\n]/g, ' ');
            lines.push(
              `#EXTINF:-1 tvg-id="${c.id.replace(/"/g, '')}" tvg-name="${name.replace(/"/g, "'")}" tvg-logo="${c.logo.replace(/"/g, '')}" group-title="${c.group.replace(/"/g, "'")}",${name}`,
            );
            if (mode === 'dash') {
              lines.push('#KODIPROP:inputstream=inputstream.adaptive');
              lines.push(`#KODIPROP:inputstream.adaptive.manifest_type=${c.manifest}`);
              if (c.clearkey) {
                lines.push('#KODIPROP:inputstream.adaptive.license_type=clearkey');
                lines.push(`#KODIPROP:inputstream.adaptive.license_key=${c.clearkey}`);
              }
              lines.push('#EXTVLCOPT:http-user-agent=Premium Plugx');
              const sep = c.url.includes('?') ? '&' : '?';
              lines.push(c.cookie && !c.url.includes('__hdnea__') ? `${c.url}${sep}${c.cookie}` : c.url);
            } else if (mode === 'proxy_dash') {
              if (c.clearkey) {
                lines.push('#KODIPROP:inputstream=inputstream.adaptive');
                lines.push('#KODIPROP:inputstream.adaptive.manifest_type=mpd');
                lines.push('#KODIPROP:inputstream.adaptive.license_type=clearkey');
                lines.push(`#KODIPROP:inputstream.adaptive.license_key=${c.clearkey}`);
              }
              lines.push(`${apiBase}?action=mpd&id=${encodeURIComponent(c.id)}${viaQ}${relayQ}`);
            } else {
              lines.push(`${apiBase}?action=hls&id=${encodeURIComponent(c.id)}${viaQ}${relayQ}`);
            }
          }

          return new Response(lines.join('\n') + '\n', {
            headers: corsHeaders({
              'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
              'Cache-Control': 'no-store',
              ...(dl ? { 'Content-Disposition': `attachment; filename="jiotvmblive_${mode}.m3u8"` } : {}),
            }),
          });
        }

        const ch = id ? findChannel(norm, id) : undefined;
        if (!ch && action !== 'proxy_url') {
          return new Response('Channel not found', { status: 404, headers: corsHeaders() });
        }

        const hdrs: Record<string, string> = {
          'User-Agent': 'Premium Plugx',
          ...(ch?.cookie ? { Cookie: ch.cookie } : {}),
        };

        if (action === 'debug_tunnel' && ch) {
          const d = await debugIndianTunnel(ch.url, hdrs, via !== 'auto' ? via : '20.235.56.94:8080');
          return Response.json(d, { headers: corsHeaders() });
        }

        if (action === 'hls' && ch) {
          const track = getParam(reqUrl, 'track');
          const rep = getParam(reqUrl, 'rep');
          const viaQ = via !== 'auto' ? `&via=${encodeURIComponent(via)}` : '';
          const relayQ = relay ? `&relay=${encodeURIComponent(relay)}` : '';
          const idEnc = encodeURIComponent(ch.id);

          const up = await fetchWithOptionalRelay(ch.url, hdrs, relay, via);
          const viaHdr = up.headers.get('X-Proxy-Via');
          const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
          const effViaQ = via !== 'auto' ? viaQ : (viaHdr ? `&via=${encodeURIComponent(viaHdr)}` : '');
          if (!up.ok) return new Response(`Upstream ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });
          const body = await up.text();

          if (ch.url.toLowerCase().includes('.m3u8')) {
            const pq = new URL(ch.url).search;
            const rewritten = body
              .split(/\r?\n/)
              .map((line) => {
                const t = line.trim();
                if (!t) return line;
                const wrap = (rel: string) => {
                  let abs = resolveDashUrl(ch.url, rel);
                  if (pq && !abs.includes('?')) abs += pq;
                  return `${apiBase}?action=proxy_url&id=${idEnc}${effViaQ}${relayQ}&u=${encodeURIComponent(abs)}`;
                };
                if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
                return wrap(t);
              })
              .join('\n');
            return new Response(rewritten, {
              headers: corsHeaders({ 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store', ...extraVia }),
            });
          }

          const mpd = parseMpdXml(body, ch.url);
          if (!mpd.success || !mpd.video.length) {
            return new Response('MPD parse error', { status: 502, headers: corsHeaders(extraVia) });
          }

          const aTrack = mpd.audio[0];
          const refV = mpd.video[0];
          if (!refV) {
            return new Response('Video track missing', { status: 502, headers: corsHeaders(extraVia) });
          }
          if (!track) {
            const out = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
            const mpdInlineQ = `&mpd=${encodeURIComponent(ch.url)}${ch.cookie ? `&ck=${encodeURIComponent(ch.cookie)}` : ''}${ch.clearkey ? `&keys=${encodeURIComponent(ch.clearkey)}` : ''}`;
            let audioAttr = '';
            if (aTrack) {
              const lang = aTrack.lang || 'hi';
              out.push(
                `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio (${lang})",LANGUAGE="${lang}",DEFAULT=YES,AUTOSELECT=YES,URI="${apiBase}?action=hls&id=${idEnc}&track=a&rep=${encodeURIComponent(aTrack.id)}${mpdInlineQ}${effViaQ}${relayQ}"`,
              );
              audioAttr = ',AUDIO="aud"';
            }
            for (const vt of mpd.video.slice(0, 3)) {
              const resAttr = vt.width && vt.height ? `,RESOLUTION=${vt.width}x${vt.height}` : '';
              const codecs = [vt.codecs || 'avc1.4d401f', aTrack?.codecs || ''].filter(Boolean).join(',');
              out.push(`#EXT-X-STREAM-INF:BANDWIDTH=${vt.bw}${resAttr},CODECS="${codecs}"${audioAttr}`);
              out.push(`${apiBase}?action=hls&id=${idEnc}&track=v&rep=${encodeURIComponent(vt.id)}${mpdInlineQ}${effViaQ}${relayQ}`);
            }
            return new Response(out.join('\n') + '\n', {
              headers: corsHeaders({ 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store', ...extraVia }),
            });
          }

          const pool = track === 'a' ? mpd.audio : mpd.video;
          const sel = (rep ? pool.find((t) => t.id === rep) : undefined) || pool[0];
          if (!sel) return new Response('Track not found', { status: 404, headers: corsHeaders(extraVia) });

          const { vTail, aTail, seq } = alignAvWindows(refV.segments, aTrack?.segments || [], 6);
          const segs = track === 'a' ? aTail : sel.id === refV.id ? vTail : sel.segments.slice(-vTail.length);
          const targetDur = Math.max(2, ...segs.map((s) => Math.ceil(s.dur)));
          const kidQ = sel.kid ? `&kid=${encodeURIComponent(sel.kid)}` : '';
          const ckMap = parseClearKeyMap(ch.clearkey);
          const resolvedKey = (sel.kid && ckMap[sel.kid]) || Object.values(ckMap)[0] || '';
          const keyFastQ = resolvedKey ? `&k=${resolvedKey}&enc=1` : '';
          const ckFastQ = ch.cookie ? `&ck=${encodeURIComponent(ch.cookie)}` : '';

          const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${targetDur}`, `#EXT-X-MEDIA-SEQUENCE:${seq}`];
          if (sel.init) {
            lines.push(
              `#EXT-X-MAP:URI="${apiBase}?action=seg&id=${idEnc}&init=1${kidQ}${keyFastQ}${ckFastQ}${effViaQ}${relayQ}&u=${encodeURIComponent(sel.init)}"`,
            );
          }
          for (const s of segs) {
            lines.push(`#EXTINF:${s.dur.toFixed(3)},`);
            lines.push(`${apiBase}?action=seg&id=${idEnc}&init=0${kidQ}${keyFastQ}${ckFastQ}${effViaQ}${relayQ}&u=${encodeURIComponent(s.url)}`);
          }
          return new Response(lines.join('\n') + '\n', {
            headers: corsHeaders({ 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store', ...extraVia }),
          });
        }

        if (action === 'seg' && ch) {
          const u = getParam(reqUrl, 'u');
          const init = getParam(reqUrl, 'init') === '1';
          const kid = getParam(reqUrl, 'kid').replace(/-/g, '').toLowerCase();
          if (!u) return new Response('Missing u', { status: 400, headers: corsHeaders() });

          const up = await fetchWithOptionalRelay(u, hdrs, relay, via);
          const viaHdr = up.headers.get('X-Proxy-Via');
          const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
          if (!up.ok) return new Response(`Seg ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });
          const bin = new Uint8Array(await up.arrayBuffer());
          const ckMap = parseClearKeyMap(ch.clearkey);

          if (init) {
            const out = Object.keys(ckMap).length ? stripCencInit(bin) : bin;
            return new Response(out as unknown as BodyInit, {
              headers: corsHeaders({ 'Content-Type': 'video/mp4', 'Cache-Control': 'max-age=300', ...extraVia }),
            });
          }

          const keyHex = (kid && ckMap[kid]) || Object.values(ckMap)[0] || '';
          const out = keyHex ? await decryptCencMedia(bin, keyHex) : bin;
          return new Response(out as unknown as BodyInit, {
            headers: corsHeaders({ 'Content-Type': 'video/iso.segment', 'Cache-Control': 'no-store', ...extraVia }),
          });
        }

        if (action === 'mpd' && ch) {
          const cache = !relay && !refresh ? getEdgeCache() : undefined;
          const mpdCacheReq = cache
            ? new Request(`https://cache.plugx.internal/mpd?id=${encodeURIComponent(ch.id)}&via=${encodeURIComponent(via)}`)
            : null;
          if (cache && mpdCacheReq) {
            try {
              const hit = await cache.match(mpdCacheReq);
              if (hit) {
                const h = new Headers(hit.headers);
                h.set('Access-Control-Allow-Origin', '*');
                h.set('X-Edge-Cache', 'HIT');
                return new Response(hit.body, { status: hit.status, headers: h });
              }
            } catch {
              /* ignore */
            }
          }

          const up = await fetchWithOptionalRelay(ch.url, hdrs, relay, via);
          const viaHdr = up.headers.get('X-Proxy-Via');
          const extraVia: Record<string, string> = viaHdr ? { 'X-Proxy-Via': viaHdr } : {};
          const effVia = via !== 'auto' ? via : viaHdr || via;
          if (!up.ok) return new Response(`MPD ${up.status}`, { status: up.status, headers: corsHeaders(extraVia) });
          const rewritten = rewriteMpdForProxy(await up.text(), ch.url, apiBase, ch.id, effVia, ch.cookie);

          if (cache && mpdCacheReq) {
            void cache
              .put(
                mpdCacheReq,
                new Response(rewritten, {
                  status: 200,
                  headers: { 'Content-Type': 'application/dash+xml; charset=utf-8', 'Cache-Control': 'public, max-age=1', ...extraVia },
                }),
              )
              .catch(() => {});
          }

          return new Response(rewritten, {
            headers: corsHeaders({ 'Content-Type': 'application/dash+xml; charset=utf-8', 'Cache-Control': 'no-store', ...extraVia }),
          });
        }

        if (action === 'dash_seg' && ch) {
          const seg = getParam(reqUrl, 'seg');
          if (!seg) return new Response('Missing seg', { status: 400, headers: corsHeaders() });
          return serveDashSegment(seg, hdrs, relay, via);
        }

        if (action === 'proxy_url') {
          const u = getParam(reqUrl, 'u');
          if (!/^https?:\/\//i.test(u)) return new Response('Invalid u', { status: 400, headers: corsHeaders() });
          const up = await fetchWithOptionalRelay(u, hdrs, relay, via);
          if (!up.ok) return new Response(`Proxy ${up.status}`, { status: up.status, headers: corsHeaders() });
          return new Response(up.body, {
            headers: corsHeaders({ 'Content-Type': up.headers.get('content-type') || 'application/octet-stream' }),
          });
        }

        return new Response('Unknown action', { status: 400, headers: corsHeaders() });
      },
    },
  },
});
