/**
 * Indian IP Proxy Pool, Health Racer & Native HTTP Forward Proxy + CONNECT/TLS Fallback
 * Sources from conversation 816a2e3e (proxifly IN, databay IN, geonode IN + curated relays).
 *
 * Plain HTTP forward proxy (`GET http://... HTTP/1.1` over TCP) avoids Cloudflare `workerd` #6903
 * (`startTls` SNI bug) and eliminates TLS handshake latency; `jiotvmblive.cdn.jio.com` serves
 * both manifests and fMP4 segments directly over HTTP 200 through Indian proxies.
 */

export const INDIAN_PROXY_SOURCES = [
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/IN/data.txt',
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt',
] as const;

export const GEONODE_IN_API =
  'https://proxylist.geonode.com/api/proxy-list?country=IN&limit=80&page=1&sort_by=lastChecked&sort_type=desc';

export const CURATED_INDIAN_PROXIES = [
  '20.235.56.94:8080',
  '103.178.176.9:8080',
  '103.103.8.222:8080',
  'socks5://47.247.129.142:1080',
  '103.179.46.49:6789',
  '106.51.185.233:8080',
  '103.244.243.155:3128',
  '103.163.244.105:83',
] as const;

let cachedProxyPool: { list: string[]; at: number } = { list: [], at: 0 };
let healthyIndianCache: Array<{ ip: string; ms: number; at: number }> = [];
let edgeRequiresIndianTunnel = false;
const proxyModeCache = new Map<string, 'plain' | 'connect' | 'socks5'>();
const deadProxyUntil = new Map<string, number>();

function isProxyOnCooldown(ip: string, now = Date.now()): boolean {
  return (deadProxyUntil.get(ip) ?? 0) > now;
}

function markProxyDead(ip: string, ttlMs = 90_000): void {
  deadProxyUntil.set(ip, Date.now() + ttlMs);
  dropHealthyIndian(ip);
}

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
    pos = dataEnd + 2;
  }
  return concatUint8(parts);
}

function parseHttpResponse(raw: Uint8Array): { status: number; headers: Headers; body: Uint8Array } {
  const hdrEnd = findHeaderEnd(raw);
  if (hdrEnd < 0) {
    throw new Error('Malformed HTTP response from proxy');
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

function buildForwardProxyRequest(targetUrl: URL, reqHeaders: Record<string, string>): Uint8Array {
  // Forward proxy takes full http:// URL in request-line (plain TCP -> zero startTls SNI bug!)
  const httpTarget = `http://${targetUrl.host}${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
  const lines = [
    `GET ${httpTarget} HTTP/1.1`,
    `Host: ${targetUrl.host}`,
    `Connection: close`,
    `Proxy-Connection: close`,
    `Accept: */*`,
    `Accept-Encoding: identity`,
  ];
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (!v) continue;
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'connection' || lk === 'proxy-connection' || lk === 'accept-encoding') continue;
    lines.push(`${k}: ${v}`);
  }
  return new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n');
}

function buildOriginHttpRequest(targetUrl: URL, reqHeaders: Record<string, string>): Uint8Array {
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
        setTimeout(() => rej(new Error('Header read timeout')), remaining),
      ),
    ]);
    if (readRes.value) {
      chunks.push(readRes.value);
      const merged = concatUint8(chunks);
      if (findHeaderEnd(merged) >= 0) return merged;
    }
    if (readRes.done) break;
  }
  throw new Error('Header read incomplete');
}

async function readAllBytes(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  let totalLen = 0;
  let hdrEnd = -1;
  let expectedTotal = -1;
  let isChunked = false;
  const tailBuf = new Uint8Array(16);
  let tailLen = 0;

  while (Date.now() < deadline) {
    const remaining = Math.max(150, deadline - Date.now());
    let readRes: ReadableStreamReadResult<Uint8Array>;
    try {
      readRes = await Promise.race([
        reader.read(),
        new Promise<ReadableStreamReadResult<Uint8Array>>((_, rej) =>
          setTimeout(() => rej(new Error('Socket read timeout')), remaining),
        ),
      ]);
    } catch (e) {
      // If we already received full headers + body before idle close timeout, return what we have!
      if (hdrEnd >= 0 && totalLen > hdrEnd + 4) {
        return concatUint8(chunks);
      }
      throw e;
    }

    if (readRes.value) {
      const v = readRes.value;
      chunks.push(v);
      totalLen += v.length;

      // Track last up to 16 bytes for O(1) chunked EOF check
      if (v.length >= 16) {
        tailBuf.set(v.subarray(v.length - 16));
        tailLen = 16;
      } else {
        const keep = Math.min(tailLen, 16 - v.length);
        if (keep > 0) tailBuf.copyWithin(0, tailLen - keep, tailLen);
        tailBuf.set(v, keep);
        tailLen = keep + v.length;
      }

      if (hdrEnd < 0) {
        const merged = concatUint8(chunks);
        hdrEnd = findHeaderEnd(merged);
        if (hdrEnd >= 0) {
          const hdrTxt = new TextDecoder().decode(merged.subarray(0, hdrEnd));
          const clM = /^content-length:\s*(\d+)/im.exec(hdrTxt);
          if (clM?.[1]) expectedTotal = hdrEnd + 4 + Number(clM[1]);
          isChunked = /^transfer-encoding:.*chunked/im.test(hdrTxt);
        }
      }

      if (expectedTotal > 0 && totalLen >= expectedTotal) {
        break;
      }
      if (isChunked && hdrEnd >= 0 && tailLen >= 5) {
        const tailStr = new TextDecoder().decode(tailBuf.subarray(0, tailLen));
        if (tailStr.endsWith('\r\n0\r\n\r\n') || tailStr === '0\r\n\r\n') {
          break;
        }
      }
    }
    if (readRes.done) break;
  }
  return concatUint8(chunks);
}

/**
 * Send plain HTTP forward proxy request over raw TCP (`cloudflare:sockets` or `node:net`).
 * Zero TLS handshake needed -> works cleanly inside Cloudflare Workers & bypasses workerd #6903.
 */
async function plainForwardViaProxy(
  targetUrl: URL,
  reqHeaders: Record<string, string>,
  proxyAddr: string,
  timeoutMs = 5500,
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const [proxyHost, portStr] = proxyAddr.split(':');
  const proxyPort = Number(portStr || 8080);
  if (!proxyHost || !proxyPort) throw new Error('Invalid proxy');
  const reqBytes = buildForwardProxyRequest(targetUrl, reqHeaders);

  // 1. Try Cloudflare Workers `cloudflare:sockets` raw TCP
  let cfErrMsg = '';
  try {
    const modName = 'cloudflare:' + 'sockets';
    const cfSockets = (await import(/* @vite-ignore */ modName)) as {
      connect: (addr: { hostname: string; port: number }, opts?: { secureTransport?: string }) => any;
    };
    if (typeof cfSockets?.connect === 'function') {
      const sock = cfSockets.connect({ hostname: proxyHost, port: proxyPort });
      try {
        const w = sock.writable.getWriter();
        await w.write(reqBytes);
        w.releaseLock();
        const r = sock.readable.getReader();
        const raw = await readAllBytes(r, timeoutMs);
        r.releaseLock();
        try { await sock.close(); } catch {}
        return parseHttpResponse(raw);
      } catch (e: any) {
        try { await sock.close(); } catch {}
        cfErrMsg = String(e?.message || e);
        throw new Error(`cfSockets: ${cfErrMsg}`);
      }
    }
  } catch (e: any) {
    if (cfErrMsg) throw e;
  }

  // 2. Fallback: Node `node:net` raw TCP
  const netMod = await import(/* @vite-ignore */ 'node:' + 'net');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rawSocket.destroy();
      reject(new Error('Node proxy timeout'));
    }, timeoutMs);

    const rawSocket = netMod.connect({ host: proxyHost, port: proxyPort }, () => {
      rawSocket.write(reqBytes);
    });
    const chunks: Buffer[] = [];
    rawSocket.on('data', (c: Buffer) => chunks.push(c));
    rawSocket.once('end', () => {
      clearTimeout(timer);
      try {
        resolve(parseHttpResponse(new Uint8Array(Buffer.concat(chunks))));
      } catch (err) {
        reject(err);
      }
    });
    rawSocket.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Fallback HTTPS CONNECT + TLS tunnel when plain HTTP forward proxy returns 301/302 or fails.
 */
async function connectTlsViaProxy(
  targetUrl: URL,
  reqHeaders: Record<string, string>,
  proxyAddr: string,
  timeoutMs = 6500,
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const [proxyHost, portStr] = proxyAddr.split(':');
  const proxyPort = Number(portStr || 8080);
  if (!proxyHost || !proxyPort) throw new Error('Invalid proxy');

  const targetPort = Number(targetUrl.port || 443);
  const connectPayload = new TextEncoder().encode(
    `CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${targetUrl.hostname}:${targetPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`,
  );
  const httpPayload = buildOriginHttpRequest(targetUrl, reqHeaders);

  let cfErrMsg = '';
  try {
    const modName = 'cloudflare:' + 'sockets';
    const cfSockets = (await import(/* @vite-ignore */ modName)) as {
      connect: (addr: { hostname: string; port: number }, opts?: { secureTransport?: string; allowHalfOpen?: boolean }) => any;
    };
    if (typeof cfSockets?.connect === 'function') {
      const sock = cfSockets.connect(
        { hostname: proxyHost, port: proxyPort },
        { secureTransport: 'starttls', allowHalfOpen: false },
      );
      try {
        const w1 = sock.writable.getWriter();
        await w1.write(connectPayload);
        w1.releaseLock();
        const r1 = sock.readable.getReader();
        const connRaw = await readUntilHeaders(r1, Math.min(4000, timeoutMs));
        r1.releaseLock();
        const connLine = new TextDecoder().decode(connRaw.subarray(0, 64));
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(connLine)) {
          throw new Error(`CONNECT rejected: ${connLine.split('\r\n')[0]}`);
        }
        const ioSock = sock.startTls({ expectedServerHostname: targetUrl.hostname });
        const w2 = ioSock.writable.getWriter();
        await w2.write(httpPayload);
        w2.releaseLock();
        const r2 = ioSock.readable.getReader();
        const rawResp = await readAllBytes(r2, timeoutMs);
        r2.releaseLock();
        try { await ioSock.close(); } catch {}
        return parseHttpResponse(rawResp);
      } catch (err: any) {
        try { await sock.close(); } catch {}
        cfErrMsg = String(err?.message || err);
        throw new Error(`cfSockets CONNECT: ${cfErrMsg}`);
      }
    }
  } catch (e: any) {
    if (cfErrMsg) throw e;
  }

  const netMod = await import(/* @vite-ignore */ 'node:' + 'net');
  const tlsMod = await import(/* @vite-ignore */ 'node:' + 'tls');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rawSocket.destroy();
      reject(new Error('Node CONNECT timeout'));
    }, timeoutMs);
    const rawSocket = netMod.connect({ host: proxyHost, port: proxyPort }, () => rawSocket.write(connectPayload));
    rawSocket.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      rawSocket.off('data', onData);
      const firstLine = buf.subarray(0, idx).toString('utf8').split('\r\n')[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) {
        clearTimeout(timer); rawSocket.destroy(); reject(new Error(`Node CONNECT failed: ${firstLine}`)); return;
      }
      const io = tlsMod.connect({ socket: rawSocket, servername: targetUrl.hostname, rejectUnauthorized: false });
      const respChunks: Buffer[] = [];
      io.on('data', (c: Buffer) => respChunks.push(c));
      io.once('end', () => {
        clearTimeout(timer);
        try { resolve(parseHttpResponse(new Uint8Array(Buffer.concat(respChunks)))); } catch (e) { reject(e); }
      });
      io.once('error', (e: Error) => { clearTimeout(timer); reject(e); });
      io.write(httpPayload);
    };
    rawSocket.on('data', onData);
  });
}

function parseProxySpec(proxyAddr: string): { isSocks5: boolean; host: string; port: number } {
  const isSocks5 = /^socks5h?:\/\//i.test(proxyAddr) || /:1080$/i.test(proxyAddr);
  const clean = proxyAddr.replace(/^(?:https?|socks5h?):\/\//i, '');
  const [host = '', portStr = '8080'] = clean.split(':');
  return { isSocks5, host, port: Number(portStr || 8080) };
}

/**
 * Native SOCKS5 (no-auth, domain ATYP=0x03) -> plain HTTP/1.1 port 80 over raw TCP (`cloudflare:sockets` or `node:net`).
 */
async function socks5PlainViaProxy(
  targetUrl: URL,
  reqHeaders: Record<string, string>,
  proxyAddr: string,
  timeoutMs = 7500,
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const { host: proxyHost, port: proxyPort } = parseProxySpec(proxyAddr);
  if (!proxyHost || !proxyPort) throw new Error('Invalid SOCKS5 proxy');

  const hostBytes = new TextEncoder().encode(targetUrl.hostname);
  const targetPort = 80;
  const greeting = new Uint8Array([0x05, 0x01, 0x00]);
  const connectReq = new Uint8Array(4 + 1 + hostBytes.length + 2);
  connectReq[0] = 0x05;
  connectReq[1] = 0x01; // CONNECT
  connectReq[2] = 0x00;
  connectReq[3] = 0x03; // DOMAINNAME
  connectReq[4] = hostBytes.length;
  connectReq.set(hostBytes, 5);
  connectReq[5 + hostBytes.length] = (targetPort >> 8) & 0xff;
  connectReq[6 + hostBytes.length] = targetPort & 0xff;

  const httpPayload = buildOriginHttpRequest(targetUrl, reqHeaders);

  let cfErrMsg = '';
  try {
    const modName = 'cloudflare:' + 'sockets';
    const cfSockets = (await import(/* @vite-ignore */ modName)) as {
      connect: (addr: { hostname: string; port: number }) => any;
    };
    if (typeof cfSockets?.connect === 'function') {
      const sock = cfSockets.connect({ hostname: proxyHost, port: proxyPort });
      try {
        const w = sock.writable.getWriter();
        const r = sock.readable.getReader();
        await w.write(greeting);
        const gRes = await Promise.race([
          r.read(),
          new Promise<ReadableStreamReadResult<Uint8Array>>((_, rej) => setTimeout(() => rej(new Error('SOCKS5 greet timeout')), 4000)),
        ]);
        if (!gRes.value || gRes.value[0] !== 0x05 || gRes.value[1] !== 0x00) {
          throw new Error('SOCKS5 auth rejected');
        }
        await w.write(connectReq);
        const cRes = await Promise.race([
          r.read(),
          new Promise<ReadableStreamReadResult<Uint8Array>>((_, rej) => setTimeout(() => rej(new Error('SOCKS5 connect timeout')), 4000)),
        ]);
        if (!cRes.value || cRes.value[0] !== 0x05 || cRes.value[1] !== 0x00) {
          throw new Error(`SOCKS5 connect status=${cRes.value?.[1] ?? 'eof'}`);
        }
        await w.write(httpPayload);
        w.releaseLock();
        const raw = await readAllBytes(r, timeoutMs);
        r.releaseLock();
        try { await sock.close(); } catch {}
        return parseHttpResponse(raw);
      } catch (e: any) {
        try { await sock.close(); } catch {}
        cfErrMsg = String(e?.message || e);
        throw new Error(`cfSocks5: ${cfErrMsg}`);
      }
    }
  } catch (e: any) {
    if (cfErrMsg) throw e;
  }

  const netMod = await import(/* @vite-ignore */ 'node:' + 'net');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { rawSocket.destroy(); reject(new Error('Node SOCKS5 timeout')); }, timeoutMs);
    const rawSocket = netMod.connect({ host: proxyHost, port: proxyPort }, () => rawSocket.write(greeting));
    let stage = 0;
    const chunks: Buffer[] = [];
    rawSocket.on('data', (c: Buffer) => {
      if (stage === 0) {
        if (c[0] !== 0x05 || c[1] !== 0x00) { clearTimeout(timer); rawSocket.destroy(); reject(new Error('Node SOCKS5 auth failed')); return; }
        stage = 1;
        rawSocket.write(connectReq);
      } else if (stage === 1) {
        if (c[0] !== 0x05 || c[1] !== 0x00) { clearTimeout(timer); rawSocket.destroy(); reject(new Error(`Node SOCKS5 connect failed: ${c[1]}`)); return; }
        stage = 2;
        rawSocket.write(httpPayload);
      } else {
        chunks.push(c);
      }
    });
    rawSocket.once('end', () => {
      clearTimeout(timer);
      try { resolve(parseHttpResponse(new Uint8Array(Buffer.concat(chunks)))); } catch (e) { reject(e); }
    });
    rawSocket.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
  });
}

async function proxyFetchSingle(
  targetUrl: URL,
  reqHeaders: Record<string, string>,
  proxyAddr: string,
  timeoutMs: number,
): Promise<{ status: number; headers: Headers; body: Uint8Array }> {
  const spec = parseProxySpec(proxyAddr);
  if (spec.isSocks5) {
    proxyModeCache.set(proxyAddr, 'socks5');
    return socks5PlainViaProxy(targetUrl, reqHeaders, proxyAddr, Math.max(timeoutMs, 5000));
  }

  const knownMode = proxyModeCache.get(proxyAddr);
  if (knownMode === 'connect') {
    return connectTlsViaProxy(targetUrl, reqHeaders, proxyAddr, timeoutMs);
  }

  // Try fast zero-TLS plain HTTP forward proxy first (works cleanly on JioTV & bypasses workerd #6903)
  try {
    const plainTimeout = knownMode === 'plain' ? timeoutMs : Math.min(timeoutMs, 2400);
    const plain = await plainForwardViaProxy(targetUrl, reqHeaders, proxyAddr, plainTimeout);
    if (plain.status >= 200 && plain.status < 300 && plain.body.length > 0) {
      proxyModeCache.set(proxyAddr, 'plain');
      return plain;
    }
  } catch {
    // fall through to CONNECT+TLS if proxy only supports CONNECT or upstream insists on HTTPS
  }
  const conn = await connectTlsViaProxy(targetUrl, reqHeaders, proxyAddr, timeoutMs);
  if (conn.status >= 200 && conn.status < 300 && conn.body.length > 0) {
    proxyModeCache.set(proxyAddr, 'connect');
  }
  return conn;
}

function recordHealthyIndian(ip: string, ms: number) {
  const now = Date.now();
  deadProxyUntil.delete(ip);
  const prev = healthyIndianCache.find((x) => x.ip === ip && now - x.at < 10 * 60_000);
  const smoothedMs = prev ? Math.round(prev.ms * 0.6 + ms * 0.4) : ms;
  healthyIndianCache = healthyIndianCache.filter((x) => x.ip !== ip && now - x.at < 10 * 60_000);
  healthyIndianCache.push({ ip, ms: smoothedMs, at: now });
  healthyIndianCache.sort((a, b) => a.ms - b.ms);
  if (healthyIndianCache.length > 12) healthyIndianCache.length = 12;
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
  const cachedIps = healthyIndianCache
    .filter((x) => now - x.at < 10 * 60_000 && !isProxyOnCooldown(x.ip, now))
    .map((x) => x.ip);

  const trySingle = async (ip: string, timeoutMs: number): Promise<Response> => {
    const t0 = Date.now();
    try {
      const res = await proxyFetchSingle(targetUrl, headers, ip, timeoutMs);
      if (res.status >= 200 && res.status < 300 && res.body.length > 0) {
        recordHealthyIndian(ip, Date.now() - t0);
        const h = new Headers(res.headers);
        h.set('X-Proxy-Via', ip);
        return new Response(res.body as unknown as BodyInit, { status: res.status, headers: h });
      }
      markProxyDead(ip, 45_000);
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      markProxyDead(ip, 60_000);
      throw err;
    }
  };

  const tryBatch = async (batch: string[], timeoutMs: number): Promise<Response | null> => {
    if (!batch.length) return null;
    try {
      return await Promise.any(batch.map((ip) => trySingle(ip, timeoutMs)));
    } catch {
      return null;
    }
  };

  // Phase 1: Hedged fast-path — try primary immediately; if >650ms or fails, race top backups concurrently!
  const candidates = Array.from(
    new Set<string>([
      ...(pinnedIp && !isProxyOnCooldown(pinnedIp, now) ? [pinnedIp] : []),
      ...cachedIps,
      ...CURATED_INDIAN_PROXIES.filter((ip) => !isProxyOnCooldown(ip, now)),
    ]),
  );

  if (candidates.length > 0) {
    const primary = candidates[0]!;
    const backups = candidates.slice(1, 5);
    if (backups.length === 0) {
      const single = await tryBatch([primary], 3500);
      if (single) return single;
    } else {
      let primaryDone = false;
      const primaryPromise = trySingle(primary, 3500).then((r) => {
        primaryDone = true;
        return r;
      });
      const hedgedBackupPromise = (async (): Promise<Response> => {
        await Promise.race([
          primaryPromise.catch(() => undefined),
          new Promise<void>((res) => setTimeout(res, 650)),
        ]);
        if (primaryDone) throw new Error('Primary already succeeded');
        const hit = await tryBatch(backups, 3500);
        if (hit) return hit;
        throw new Error('Backups failed');
      })();
      try {
        return await Promise.any([primaryPromise, hedgedBackupPromise]);
      } catch {
        // Fall through to Phase 2
      }
    }
  }

  // Phase 2: Full Indian pool scan (skipping proxies currently on cooldown)
  const poolIps = await getIndianProxyList(false);
  const tried = new Set(candidates);
  let rest = poolIps.filter((x) => !tried.has(x) && !isProxyOnCooldown(x, now));
  if (rest.length === 0) {
    deadProxyUntil.clear();
    rest = poolIps.filter((x) => !tried.has(x));
  }
  for (let i = 0; i < Math.min(rest.length, 72); i += 24) {
    const hit = await tryBatch(rest.slice(i, i + 24), 3500);
    if (hit) return hit;
  }
  return null;
}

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

  if (via && /^(?:socks5h?:\/\/)?\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/i.test(via)) {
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
    try {
      const plain = await plainForwardViaProxy(targetUrl, headers, proxyAddr, 5500);
      steps.push(`plainForward HTTP=${plain.status} bodyLen=${plain.body.length} (${Date.now() - t0}ms)`);
      if (plain.status >= 200 && plain.status < 300) return { ok: true, mode: 'plainForward', steps };
    } catch (e: any) {
      steps.push(`plainForward err=${e?.message || e} (${Date.now() - t0}ms)`);
    }
    try {
      const conn = await connectTlsViaProxy(targetUrl, headers, proxyAddr, 5500);
      steps.push(`connectTls HTTP=${conn.status} bodyLen=${conn.body.length} (${Date.now() - t0}ms)`);
      return { ok: conn.status >= 200 && conn.status < 300, mode: 'connectTls', steps };
    } catch (e: any) {
      steps.push(`connectTls err=${e?.message || e} (${Date.now() - t0}ms)`);
    }
    return { ok: false, steps };
  } catch (e: any) {
    steps.push(`fatal=${e?.message || e}`);
    return { ok: false, steps };
  }
}

export function getHealthyIndianCache() {
  return healthyIndianCache;
}
