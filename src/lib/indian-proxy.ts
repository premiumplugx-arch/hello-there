/**
 * Indian IP Proxy Pool & Relay Helpers (from conversation 816a2e3e / js-proxy)
 */

export const INDIAN_PROXY_SOURCES = [
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/IN/data.txt',
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt',
] as const;

export const CURATED_INDIAN_PROXIES = [
  '20.235.56.94:8080',
  '103.179.46.49:6789',
  '106.51.185.233:8080',
  '103.244.243.155:3128',
  '103.163.244.105:83',
  '45.127.56.194:83',
  '45.249.77.145:83',
  '103.148.39.10:83',
] as const;

let cachedProxyPool: { list: string[]; at: number } = { list: [], at: 0 };

export async function getIndianProxyList(force = false): Promise<string[]> {
  const now = Date.now();
  if (!force && cachedProxyPool.list.length > 0 && now - cachedProxyPool.at < 10 * 60_000) {
    return cachedProxyPool.list;
  }

  const seen = new Set<string>(CURATED_INDIAN_PROXIES);
  const results = await Promise.allSettled(
    INDIAN_PROXY_SOURCES.map(async (src) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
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
    }),
  );

  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const ip of r.value) seen.add(ip);
    }
  }

  const list = Array.from(seen);
  cachedProxyPool = { list, at: now };
  return list;
}

/**
 * Fetch an upstream JioTV CDN resource directly or through a PHP jiombffmpeg relay if configured.
 */
export async function fetchWithOptionalRelay(
  url: string,
  headers: Record<string, string>,
  relayApiBase?: string,
  via?: string,
): Promise<Response> {
  if (relayApiBase && /^https?:\/\//i.test(relayApiBase) && via && via !== 'direct') {
    const qs = new URLSearchParams({
      api: 'proxy_url',
      url,
      via,
      ...(headers['Cookie'] ? { cookie: headers['Cookie'] } : {}),
      ...(headers['User-Agent'] ? { ua: headers['User-Agent'] } : {}),
    });
    return fetch(`${relayApiBase.replace(/\/+$/, '')}?${qs.toString()}`);
  }
  return fetch(url, { headers });
}
