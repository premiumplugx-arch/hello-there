/**
 * Indian IP Proxy Pool, Health Racer & Native HTTP CONNECT+TLS Tunnel
 * Sources from conversation 816a2e3e (proxifly IN, databay IN, geonode IN + curated relays).
 * Works natively in BOTH Cloudflare Workers (`cloudflare:sockets`) and Node (`node:net` + `node:tls`).
 */

export const INDIAN_PROXY_SOURCES = [
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/IN/data.txt',
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt',
] as const;

export const GEONODE_IN_API =
  'https://proxylist.geonode.com/api/proxy-list?country=IN&limit=80&page=1&sort_by=lastChecked&sort_type=desc';

export const CURATED_INDIAN_PROXIES = [
  '20.235.56.94:8080',
  '103.103.8.222:8080',
  '103.178.176.9:8080',
  '103.179.46.49:6789',
  '106.51.185.233:8080',
  '103.244.243.155:3128',
  '103.163.244.105:83',
  '45.127.56.194:83',
] as const;

let cachedProxyPool: { list: string[]; at: number } = { list: [], at: 0 };
let healthyIndianCache: Array<{ ip: string; ms: number; at: number }> = [];
let edgeRequiresIndianTunnel = false;

export async function getIndianProxyList(force = false): Promise<string[]> {
  const now = Date.now();
  if (!force && cachedProxyPool.list.length > 0 && now - cachedProxyPool.at < 10 * 60_000) {
    return cachedProxyPool.list;
  }

  const seen = new Set<string>(CURATED_INDIAN_PROXIES);

  const textFetches = INDIAN_PROXY_SOURCES.map(async (src) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(src, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) return [];
      const txt = await res.text();
      return txt
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^http:\/\//i, ''))
        .filter((l) => /^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(l));
    } finally {
      clearTimeout(timer);
    }
  });

  const geonodeFetch = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(GEONODE_IN_API, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: Array<{ ip?: string; port?: string }> };
      const out: string[] = [];
      for (const row of data.data ?? []) {
        if (row.ip && row.port) {
          const cand = `${row.ip.trim()}:${String(row.port).trim()}`;
          if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(cand)) out.push(cand);
        }
      }
      return out;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  })();

  const results = await Promise.allSettled([...textFetches, geonodeFetch]);
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const ip of r.value) seen.add(ip);
    }
  }

  const list = Array.from(seen);
  cachedProxyPool = { list, at: now };
  return list;
}

// ── Byte & HTTP/1.1 framing helpers ──────────────────────────────────────────

function concatUint8(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function decodeChunkedBody(raw: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const td = new TextDecoder();
  let pos = 0;
  while (pos < raw.length) {
    let lineEnd = -1;
    for (let i = pos; i < raw.length - 1; i++) {
      if (raw[i] === 13 && raw[i + 1] === 10) {
        lineEnd = i;
        break;
      }
    }
    if (lineEnd === -1) break;
    const sizeStr = td.decode(raw.subarray(pos, lineEnd)).split(';')[0]?.trim() ?? '';
    const chunkSize = parseInt(sizeStr, 16);
    if (Number.isNaN(chunkSize) || chunkSize <= 0) break;
    const dataStart = lineEnd + 2;
    const dataEnd = Math.min(raw.length, dataStart + chunkSize);
    parts.push(raw.subarray(dataStart, dataEnd));
    pos = dataEnd + 2; // skip trailing \r\n
  }
  return concatUint8(parts);
}

function parseHttpResponse(raw: Uint8Array): { status: number; headers: Headers; body: Uint8Array } {
  const hdrEnd = findHeaderEnd(raw);
  if (hdrEnd < 0) {
    throw new Error('Malformed HTTP response from proxy tunnel');
  }
  const td = new TextDecoder();
  const headerBlock = td.decode(raw.subarray(0, hdrEnd));
  const lines = headerBlock.split('\r\n');
  const statusLine = lines[0] ?? 'HTTP/1.1 502 Bad Gateway';
  const status = parseInt(/\s(\d{3})/.exec(statusLine)?.[1] ?? '502', 10);

  const headers = new Headers();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const idx = line.indexOf(':');
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      headers.append(k, v);
    }
  }

  let body = raw.subarray(hdrEnd + 4);
  const te = (headers.get('transfer-encoding') || '').toLowerCase();
  if (te.includes('chunked')) {
    body = decodeChunkedBody(body);
    headers.delete('transfer-encoding');
  }
  return { status, headers, body };
}

function buildHttpRequestBytes(targetUrl: URL, reqHeaders: Record<string, string>): Uint8Array {
  const path = (targetUrl.pathname || '/') + (targetUrl.search || '');
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${targetUrl.host}`,
    `Connection: close`,
    `Accept: */*`,
    `Accept-Encoding: identity`,
  ];
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (!v) continue;
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'connection' || lk === 'accept-encoding') continue;
    lines.push(`${k}: ${v}`);
  }
  return new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n');
}

async function readUntilHeaders(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(200, deadline - Date.now());
    const readRes = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((_, rej) =>
        setTimeout(() => rej(new Error('CONNECT timeout')), remaining),
      ),
    ]);
    if (readRes.value) {
      chunks.push(readRes.value);
      const merged = concatUint8(chunks);
      if (findHeaderEnd(merged) >= 0) return merged;
    }
    if (readRes.done) break;
  }
  throw new Error('CONNECT header incomplete');
}

async function readAllBytes(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(200, deadline - Date.now());
    const readRes = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((_, rej) =>
        setTimeout(() => rej(new Error('Tunnel read timeout')), remaining),
      ),
    ]);
    if (readRes.value) chunks.push(readRes.value);
    if (readRes.done) break;
  }
  return concatUint8(chunks);
}

/**
 * Open an HTTP CONNECT -> TLS tunnel using Cloudflare Workers `cloudflare:sockets` OR Node `net`+`tls`.
 */
async function tunnelHttpsViaProxy(
  targetUrl: URL,
  reqHeaders: Record<string, string>,
  proxyAddr: string,
  timeoutMs = 6500,
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const [proxyHost, portStr] = proxyAddr.split(':');
  const proxyPort = Number(portStr || 8080);
  if (!proxyHost || !proxyPort) throw new Error('Invalid proxy');

  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const connectPayload = new TextEncoder().encode(
    `CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${targetUrl.hostname}:${targetPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`,
  );
  const httpPayload = buildHttpRequestBytes(targetUrl, reqHeaders);

  // 1. Try Cloudflare Workers `cloudflare:sockets`
  try {
    const modName = 'cloudflare:' + 'sockets';
    const cfSockets = (await import(/* @vite-ignore */ modName)) as {
      connect: (
        addr: { hostname: string; port: number },
        opts?: { secureTransport?: string; allowHalfOpen?: boolean },
      ) => any;
    };
    if (typeof cfSockets?.connect === 'function') {
      const sock = cfSockets.connect(
        { hostname: proxyHost, port: proxyPort },
        { secureTransport: targetUrl.protocol === 'https:' ? 'starttls' : 'off', allowHalfOpen: false },
      );
      try {
        const w1 = sock.writable.getWriter();
        await w1.write(connectPayload);
        w1.releaseLock();

        const r1 = sock.readable.getReader();
        const connRaw = await readUntilHeaders(r1, Math.min(4000, timeoutMs));
        const connLine = new TextDecoder().decode(connRaw.subarray(0, 64));
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(connLine)) {
          r1.releaseLock();
          throw new Error(`Proxy CONNECT rejected: ${connLine.split('\r\n')[0]}`);
        }
        r1.releaseLock();

        const ioSock = targetUrl.protocol === 'https:' ? sock.startTls() : sock;
        const w2 = ioSock.writable.getWriter();
        await w2.write(httpPayload);
        w2.releaseLock();

        const r2 = ioSock.readable.getReader();
        const rawResp = await readAllBytes(r2, timeoutMs);
        r2.releaseLock();
        try { await ioSock.close(); } catch {}
        return parseHttpResponse(rawResp);
      } catch (err) {
        try { await sock.close(); } catch {}
        throw err;
      }
    }
  } catch (e: any) {
    // Only fall through to node:net if cloudflare:sockets module isn't present
    const msg = String(e?.message || e || '');
    if (msg.includes('Proxy CONNECT') || msg.includes('timeout') || msg.includes('Malformed HTTP')) {
      throw e;
    }
  }

  // 2. Fallback: Node `node:net` + `node:tls` (vite dev / preview / Vitest)
  const netMod = await import(/* @vite-ignore */ 'node:' + 'net');
  const tlsMod = await import(/* @vite-ignore */ 'node:' + 'tls');

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rawSocket.destroy();
      reject(new Error('Node proxy tunnel timeout'));
    }, timeoutMs);

    const rawSocket = netMod.connect({ host: proxyHost, port: proxyPort }, () => {
      rawSocket.write(connectPayload);
    });

    rawSocket.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });

    let buf = Buffer.alloc(0);
    const onConnectData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      rawSocket.off('data', onConnectData);

      const firstLine = buf.subarray(0, idx).toString('utf8').split('\r\n')[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) {
        clearTimeout(timer);
        rawSocket.destroy();
        reject(new Error(`Node proxy CONNECT failed: ${firstLine}`));
        return;
      }

      const ioStream =
        targetUrl.protocol === 'https:'
          ? tlsMod.connect({ socket: rawSocket, servername: targetUrl.hostname, rejectUnauthorized: false })
          : rawSocket;

      const respChunks: Buffer[] = [];
      ioStream.on('data', (c: Buffer) => respChunks.push(c));
      ioStream.once('end', () => {
        clearTimeout(timer);
        try {
          resolve(parseHttpResponse(new Uint8Array(Buffer.concat(respChunks))));
        } catch (err) {
          reject(err);
        }
      });
      ioStream.once('error', (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });
      ioStream.write(httpPayload);
    };

    rawSocket.on('data', onConnectData);
  });
}

function recordHealthyIndian(ip: string, ms: number) {
  const now = Date.now();
  healthyIndianCache = healthyIndianCache.filter((x) => x.ip !== ip && now - x.at < 10 * 60_000);
  healthyIndianCache.unshift({ ip, ms, at: now });
  healthyIndianCache.sort((a, b) => a.ms - b.ms);
  if (healthyIndianCache.length > 8) healthyIndianCache.length = 8;
}

function dropHealthyIndian(ip: string) {
  healthyIndianCache = healthyIndianCache.filter((x) => x.ip !== ip);
}

async function fetchViaIndianTunnelPool(
  url: string,
  headers: Record<string, string>,
  pinnedIp?: string,
): Promise<Response | null> {
  const targetUrl = new URL(url);
  const now = Date.now();
  const cachedIps = healthyIndianCache.filter((x) => now - x.at < 10 * 60_000).map((x) => x.ip);
  const candidates = pinnedIp
    ? [pinnedIp, ...cachedIps.filter((x) => x !== pinnedIp)]
    : [...cachedIps, ...(await getIndianProxyList(false)).filter((x) => !cachedIps.includes(x))];

  // First try cached/pinned quickly in parallel (up to 4), then scan batches of 15
  const tryBatch = async (batch: string[], timeoutMs: number): Promise<Response | null> => {
    if (!batch.length) return null;
    try {
      const winner = await Promise.any(
        batch.map(async (ip) => {
          const t0 = Date.now();
          const res = await tunnelHttpsViaProxy(targetUrl, headers, ip, timeoutMs);
          if (res.status >= 200 && res.status < 400 && res.body.length > 0) {
            recordHealthyIndian(ip, Date.now() - t0);
            const h = new Headers(res.headers);
            h.set('X-Proxy-Via', ip);
            return new Response(res.body as unknown as BodyInit, { status: res.status, headers: h });
          }
          dropHealthyIndian(ip);
          throw new Error(`HTTP ${res.status}`);
        }),
      );
      return winner;
    } catch {
      return null;
    }
  };

  // Fast path: pinned or known healthy
  if (pinnedIp || cachedIps.length) {
    const fast = await tryBatch(candidates.slice(0, 4), 6000);
    if (fast) return fast;
  }

  // Scan pool batches
  for (let i = 0; i < Math.min(candidates.length, 75); i += 15) {
    const hit = await tryBatch(candidates.slice(i, i + 15), 5500);
    if (hit) return hit;
  }
  return null;
}

/**
 * Geo-aware JioTV CDN fetch:
 *  1. If explicit PHP relay URL provided -> use PHP relay
 *  2. If explicit Indian IP pinned (`1.2.3.4:8080`) or `via=indian` -> HTTP CONNECT+TLS tunnel via Indian IP pool
 *  3. If `via=auto`:
 *     - Skip failing direct retries once edge geo-block (450/451/403) has been detected; go straight to Indian tunnel
 *     - Otherwise try direct `fetch`; on 450/451/403 automatically failover to Indian IP tunnel!
 */
export async function fetchWithOptionalRelay(
  url: string,
  headers: Record<string, string>,
  relayApiBase?: string,
  via?: string,
): Promise<Response> {
  if (relayApiBase && /^https?:\/\//i.test(relayApiBase) && via !== 'direct') {
    const qs = new URLSearchParams({
      api: 'proxy_url',
      url,
      via: via || 'indian',
      ...(headers['Cookie'] ? { cookie: headers['Cookie'] } : {}),
      ...(headers['User-Agent'] ? { ua: headers['User-Agent'] } : {}),
    });
    return fetch(`${relayApiBase.replace(/\/+$/, '')}?${qs.toString()}`);
  }

  if (via === 'direct') {
    return fetch(url, { headers });
  }

  if (via && /^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(via)) {
    const tunneled = await fetchViaIndianTunnelPool(url, headers, via);
    if (tunneled) return tunneled;
    return fetch(url, { headers });
  }

  if (via === 'indian' || edgeRequiresIndianTunnel) {
    const tunneled = await fetchViaIndianTunnelPool(url, headers);
    if (tunneled) return tunneled;
    return fetch(url, { headers });
  }

  const direct = await fetch(url, { headers });
  if (direct.status === 450 || direct.status === 451 || direct.status === 403) {
    edgeRequiresIndianTunnel = true;
    const tunneled = await fetchViaIndianTunnelPool(url, headers);
    if (tunneled) return tunneled;
  }
  return direct;
}

export async function debugIndianTunnel(url: string, headers: Record<string, string>, proxyAddr: string) {
  const steps: string[] = [];
  const t0 = Date.now();
  try {
    const targetUrl = new URL(url);
    const [proxyHost, portStr] = proxyAddr.split(':');
    const proxyPort = Number(portStr || 8080);
    const modName = 'cloudflare:' + 'sockets';
    let cfSockets: any = null;
    try {
      cfSockets = await import(/* @vite-ignore */ modName);
      steps.push(`cfSockets keys=${Object.keys(cfSockets || {}).join(',')}`);
    } catch (e: any) {
      steps.push(`cfSockets import err=${e?.message || e}`);
    }

    if (cfSockets && typeof cfSockets.connect === 'function') {
      const sock = cfSockets.connect(
        { hostname: proxyHost, port: proxyPort },
        { secureTransport: 'starttls', allowHalfOpen: false },
      );
      try {
        const w1 = sock.writable.getWriter();
        await w1.write(
          new TextEncoder().encode(
            `CONNECT ${targetUrl.hostname}:443 HTTP/1.1\r\nHost: ${targetUrl.hostname}:443\r\nProxy-Connection: Keep-Alive\r\n\r\n`,
          ),
        );
        w1.releaseLock();
        steps.push(`CONNECT written (${Date.now() - t0}ms)`);
        const r1 = sock.readable.getReader();
        const connRaw = await readUntilHeaders(r1, 5000);
        r1.releaseLock();
        steps.push(`CONNECT resp=${new TextDecoder().decode(connRaw).split('\r\n')[0]} (${Date.now() - t0}ms)`);
        const ioSock = sock.startTls({ expectedServerHostname: targetUrl.hostname });
        steps.push(`startTls called (${Date.now() - t0}ms)`);
        const w2 = ioSock.writable.getWriter();
        await w2.write(buildHttpRequestBytes(targetUrl, headers));
        w2.releaseLock();
        const r2 = ioSock.readable.getReader();
        const rawResp = await readAllBytes(r2, 5000);
        r2.releaseLock();
        const parsed = parseHttpResponse(rawResp);
        steps.push(`HTTP=${parsed.status} bodyLen=${parsed.body.length} (${Date.now() - t0}ms)`);
        return { ok: true, steps };
      } catch (e: any) {
        steps.push(`cfSockets runtime err=${e?.message || e}`);
        try { await sock.close(); } catch {}
      }
    }
    const res = await tunnelHttpsViaProxy(targetUrl, headers, proxyAddr, 6000);
    steps.push(`fallback ok HTTP=${res.status} len=${res.body.length}`);
    return { ok: true, steps };
  } catch (e: any) {
    steps.push(`fatal=${e?.message || e} (${Date.now() - t0}ms)`);
    return { ok: false, steps };
  }
}

export function getHealthyIndianCache() {
  return healthyIndianCache;
}
