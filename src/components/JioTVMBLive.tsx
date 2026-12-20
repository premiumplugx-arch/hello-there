import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  Expand,
  Film,
  Filter,
  Globe,
  Heart,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shield,
  Terminal,
  Tv,
  Wifi,
  X,
  Zap,
} from 'lucide-react';

export interface JioMBChannel {
  id: string;
  name: string;
  group: string;
  logo: string;
  host?: string;
  url: string;
  cookie: string;
  clearkey: string;
  manifest?: 'mpd' | 'hls';
  is_mblive?: boolean;
  is_hd?: boolean;
  dash_proxy_url?: string;
}

interface MBLiveCatalogResponse {
  success: boolean;
  source?: string;
  count: number;
  mblive_total: number;
  total_raw: number;
  cookie_exp_ist: string;
  generated_ist?: string;
  indian_proxies?: {
    total_pool: number;
  };
  groups: Record<string, number>;
  channels: JioMBChannel[];
}

const SHAKA_CDN_URL = 'https://cdnjs.cloudflare.com/ajax/libs/shaka-player/4.16.3/shaka-player.compiled.js';

const DIRECT_CORS_HOSTS = new Set([
  'nw18live.cdn.jio.com',
  'times-ott-live.akamaized.net',
  'samitaorigin.tangotv.in',
  'mumt04.tangotv.in',
  'live-dangal.akamaized.net',
  'live-dangal2.akamaized.net',
]);

const DIRECT_LOVABLE_HOSTS = new Set(['jiotvbpkmob.cdn.jio.com']);

function urlHostname(uri: string): string {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function supportsDirectCors(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' && DIRECT_CORS_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isDirectCapable(uri: string): boolean {
  const h = urlHostname(uri);
  return supportsDirectCors(uri) || DIRECT_LOVABLE_HOSTS.has(h);
}

type StreamSystem = 'worldwide' | 'indian';

interface ShakaPlayerInstance {
  attach: (video: HTMLVideoElement) => Promise<void>;
  configure: (config: Record<string, unknown>) => void;
  load: (uri: string) => Promise<void>;
  destroy: () => Promise<void> | void;
  seekRange: () => { start: number; end: number };
  getNetworkingEngine?: () => {
    registerRequestFilter: (fn: (type: unknown, request: { uris: string[] }) => void) => void;
  } | null;
  addEventListener: (event: string, listener: (ev: { detail?: { code?: number; message?: string; data?: unknown[] } }) => void) => void;
}

interface ShakaNamespace {
  Player: (new () => ShakaPlayerInstance) & { isBrowserSupported?: () => boolean };
  polyfill?: { installAll?: () => void };
}

declare global {
  interface Window {
    shaka?: ShakaNamespace;
  }
}

type StretchMode = 'fit' | 'fill' | 'cover' | 'zoom' | 'zoom-lg';
type AspectFrame = '16:9' | '21:9' | '4:3';

const STRETCH_MODES: Array<{
  mode: StretchMode;
  label: string;
  title: string;
  videoClass: string;
}> = [
  { mode: 'fit', label: 'Fit', title: 'Original aspect ratio (contain)', videoClass: 'jmb-video-fit' },
  { mode: 'fill', label: 'Stretch', title: 'Stretch video to fill player frame', videoClass: 'jmb-video-fill' },
  { mode: 'cover', label: 'Cover', title: 'Crop edges to fill frame without distortion', videoClass: 'jmb-video-cover' },
  { mode: 'zoom', label: 'Zoom 1.25x', title: 'Zoom 1.25x', videoClass: 'jmb-video-zoom' },
  { mode: 'zoom-lg', label: 'Zoom 1.5x', title: 'Zoom 1.5x', videoClass: 'jmb-video-zoom-lg' },
];

const ASPECT_FRAMES: Array<{ mode: AspectFrame; label: string; cls: string }> = [
  { mode: '16:9', label: '16:9', cls: 'aspect-video' },
  { mode: '21:9', label: '21:9 Wide', cls: 'aspect-[21/9]' },
  { mode: '4:3', label: '4:3', cls: 'aspect-[4/3]' },
];

interface JioTVMBLiveProps {
  /** Uses same-origin Nitro /api/mblive by default inside Lovable, or point to jiombffmpeg PHP api.php */
  defaultBackend?: 'edge' | 'php';
  phpApiUrl?: string;
}

function loadScriptOnce(src: string, globalKey: 'shaka'): Promise<ShakaNamespace> {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'));
  if (window[globalKey]) return Promise.resolve(window[globalKey]);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-jmb="${globalKey}"]`) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => {
        if (window[globalKey]) resolve(window[globalKey]);
        else reject(new Error(`${globalKey} unavailable after load`));
      });
      existing.addEventListener('error', reject);
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.dataset['jmb'] = globalKey;
    s.onload = () => {
      if (window[globalKey]) resolve(window[globalKey]);
      else reject(new Error(`${globalKey} unavailable after load`));
    };
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

export function JioTVMBLive({
  defaultBackend = 'edge',
  phpApiUrl = 'http://localhost/jiombffmpeg/api.php',
}: JioTVMBLiveProps) {
  const [backendMode, setBackendMode] = useState<'edge' | 'php'>(defaultBackend);
  const [phpUrl, setPhpUrl] = useState<string>(phpApiUrl);
  const [relayUrl, setRelayUrl] = useState<string>('');
  const [showSettings, setShowSettings] = useState<boolean>(false);

  const [channels, setChannels] = useState<JioMBChannel[]>([]);
  const [groups, setGroups] = useState<Record<string, number>>({});
  const [stats, setStats] = useState({ count: 0, mblive: 0, total: 0, cookieExp: '--' });
  const [proxyPoolCount, setProxyPoolCount] = useState<number>(0);

  const [streamSystem, setStreamSystem] = useState<StreamSystem>(() => {
    try {
      const saved = localStorage.getItem('jmb_stream_system');
      return saved === 'indian' || saved === 'worldwide' ? saved : 'worldwide';
    } catch {
      return 'worldwide';
    }
  });
  const [cdnFilter, setCdnFilter] = useState<'mblive' | 'direct' | 'all'>(() =>
    streamSystem === 'indian' ? 'direct' : 'mblive',
  );
  const [selectedGroup, setSelectedGroup] = useState<string>('ALL');
  const [search, setSearch] = useState<string>('');
  const [hdOnly, setHdOnly] = useState<boolean>(false);
  const [favOnly, setFavOnly] = useState<boolean>(false);
  const viaMode = streamSystem === 'worldwide' ? 'indian' : 'direct';
  const [m3uMode, setM3uMode] = useState<'dash' | 'proxy_dash'>('dash');
  const [stretchMode, setStretchMode] = useState<StretchMode>(() => {
    try {
      const saved = localStorage.getItem('jmb_stretch_mode') as StretchMode | null;
      return saved && STRETCH_MODES.some((m) => m.mode === saved) ? saved : 'fit';
    } catch {
      return 'fit';
    }
  });
  const [aspectFrame, setAspectFrame] = useState<AspectFrame>('16:9');
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('jmb_favs') || '[]') as string[];
    } catch {
      return [];
    }
  });

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [activeChannel, setActiveChannel] = useState<JioMBChannel | null>(null);
  const [playerStatus, setPlayerStatus] = useState<string>('Idle');
  const [copiedKey, setCopiedKey] = useState<string>('');
  const [showPlaylistModal, setShowPlaylistModal] = useState<boolean>(false);

  const playerStageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shakaRef = useRef<ShakaPlayerInstance | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const playNonceRef = useRef<number>(0);

  const activeBase = useMemo(() => {
    if (backendMode === 'php') return phpUrl.replace(/\/+$/, '');
    return typeof window !== 'undefined' ? `${window.location.origin}/api/mblive` : '/api/mblive';
  }, [backendMode, phpUrl]);

  const actionParam = backendMode === 'php' ? 'api' : 'action';

  const apiCdnParam = cdnFilter === 'direct' ? 'all' : cdnFilter;

  const fetchFeed = async (forceRefresh = false) => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({
        [actionParam]: 'channels',
        cdn: apiCdnParam,
        via: viaMode,
        ...(forceRefresh ? { refresh: '1' } : {}),
      });
      const res = await fetch(`${activeBase}?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as MBLiveCatalogResponse;
      if (!data.success) throw new Error('Backend returned failure');

      setChannels(data.channels || []);
      setGroups(data.groups || {});
      setStats({
        count: data.count || 0,
        mblive: data.mblive_total || 0,
        total: data.total_raw || 0,
        cookieExp: data.cookie_exp_ist || '--',
      });
      if (data.indian_proxies) {
        setProxyPoolCount(data.indian_proxies.total_pool || 0);
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(`Failed loading JioTVMBLive feed from ${activeBase}: ${msg}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchFeed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBase, apiCdnParam]);

  useEffect(() => {
    void loadScriptOnce(SHAKA_CDN_URL, 'shaka').catch(() => {});
  }, []);

  const cleanupPlayers = async () => {
    if (stallTimerRef.current !== null) {
      window.clearInterval(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (shakaRef.current) {
      const p = shakaRef.current;
      shakaRef.current = null;
      try {
        await p.destroy();
      } catch {
        /* ignore */
      }
    }
    if (videoRef.current) {
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
  };

  useEffect(() => () => { void cleanupPlayers(); }, []);

  useEffect(() => {
    try {
      localStorage.setItem('jmb_stretch_mode', stretchMode);
    } catch {
      /* ignore */
    }
  }, [stretchMode]);

  useEffect(() => {
    try {
      localStorage.setItem('jmb_stream_system', streamSystem);
    } catch {
      /* ignore */
    }
  }, [streamSystem]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    if (!activeChannel) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        cycleStretchMode();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void toggleFullscreen();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeChannel]);

  const cycleStretchMode = () => {
    setStretchMode((prev) => {
      const idx = STRETCH_MODES.findIndex((m) => m.mode === prev);
      return STRETCH_MODES[(idx + 1) % STRETCH_MODES.length]?.mode ?? 'fit';
    });
  };

  const toggleFullscreen = async () => {
    const el = playerStageRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      /* ignore */
    }
  };

  const snapLiveEdge = () => {
    const v = videoRef.current;
    const p = shakaRef.current;
    if (!v || !p) return;
    try {
      const rng = p.seekRange();
      if (rng?.end && Number.isFinite(rng.end)) {
        v.currentTime = Math.max(rng.start, rng.end - 2);
        void v.play().catch(() => {});
      }
    } catch {
      /* ignore */
    }
  };

  const buildChannelUrls = (ch: JioMBChannel, forceProxyFallback = false) => {
    const effectiveVia = forceProxyFallback ? 'indian' : viaMode;
    const relayQ = backendMode === 'edge' && relayUrl.trim() ? `&relay=${encodeURIComponent(relayUrl.trim())}` : '';
    const viaQ = `&via=${encodeURIComponent(effectiveVia)}`;
    const idEnc = encodeURIComponent(ch.id);
    const ckParam = ch.cookie ? encodeURIComponent(ch.cookie) : '';
    const uaParam = encodeURIComponent('Premium Plugx');
    const isDirectHls = ch.manifest === 'hls' || ch.url.toLowerCase().includes('.m3u8');
    const canBrowserDirect =
      !forceProxyFallback &&
      streamSystem === 'indian' &&
      backendMode === 'edge' &&
      !relayUrl.trim() &&
      supportsDirectCors(ch.url);
    const directUrl =
      ch.cookie && !ch.url.includes('__hdnea__')
        ? `${ch.url}${ch.url.includes('?') ? '&' : '?'}${ch.cookie}`
        : ch.url;
    const proxiedUrl = `${activeBase}?${actionParam}=${isDirectHls ? 'hls' : 'mpd'}&id=${idEnc}${viaQ}${relayQ}`;
    return {
      dashProxy: canBrowserDirect ? directUrl : proxiedUrl,
      isBrowserDirect: canBrowserDirect,
      kodi: `${ch.url}?|${ckParam ? `Cookie=${ckParam}&` : ''}User-Agent=${uaParam}${
        ch.clearkey ? `&drmScheme=clearkey&drmLicense=${ch.clearkey}` : ''
      }`,
      ffmpeg: `ffmpeg -user_agent "Premium Plugx" ${
        ch.cookie ? `-headers "Cookie: ${ch.cookie}\\r\\n" ` : ''
      }${ch.clearkey ? `-cenc_decryption_key ${(ch.clearkey.split(',')[0] ?? '').split(':')[1] ?? ''} ` : ''}-i "${
        ch.url
      }" -c copy -f mp4 stream.mp4`,
    };
  };

  const startPlayback = async (ch: JioMBChannel, attempt = 0, forceProxyFallback = false) => {
    const nonce = ++playNonceRef.current;
    await cleanupPlayers();
    if (playNonceRef.current !== nonce || !videoRef.current) return;

    const urls = buildChannelUrls(ch, forceProxyFallback);
    const modeTag = forceProxyFallback
      ? 'Auto Proxy (Direct 450)'
      : streamSystem === 'indian'
        ? urls.isBrowserDirect
          ? 'Indian Direct (Browser)'
          : 'Indian Direct (No Proxy)'
        : 'Worldwide (Proxy)';
    setPlayerStatus(
      attempt > 0
        ? `Reconnecting ${modeTag} (${ch.name}, ${attempt}/2)...`
        : `Loading ${modeTag} (${ch.name})...`,
    );

    try {
      const shaka = await loadScriptOnce(SHAKA_CDN_URL, 'shaka');
      if (playNonceRef.current !== nonce || !videoRef.current) return;

      shaka.polyfill?.installAll?.();
      if (shaka.Player.isBrowserSupported && !shaka.Player.isBrowserSupported()) {
        setPlayerStatus('Browser does not support MSE/DASH playback');
        return;
      }

      const video = videoRef.current;
      const player = new shaka.Player();
      await player.attach(video);
      if (playNonceRef.current !== nonce) {
        try {
          await player.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      shakaRef.current = player;

      if (urls.isBrowserDirect && ch.cookie) {
        const net = player.getNetworkingEngine?.();
        const ckPair = ch.cookie.trim();
        net?.registerRequestFilter((_type, request) => {
          const uri = request.uris[0] ?? '';
          if (!uri || !/^https?:\/\//i.test(uri)) return;
          if (!uri.includes('__hdnea__=') && !uri.includes('hdnea=')) {
            request.uris[0] = `${uri}${uri.includes('?') ? '&' : '?'}${ckPair}`;
          }
        });
      }

      player.addEventListener('error', (event) => {
        if (playNonceRef.current !== nonce) return;
        const err = event?.detail;
        const msg = err?.message || 'Stream error';
        const httpSt = Array.isArray(err?.data) ? Number(err.data[1]) : 0;
        if (
          streamSystem === 'indian' &&
          !forceProxyFallback &&
          (httpSt === 450 || String(msg).includes('450'))
        ) {
          void startPlayback(ch, 0, true);
          return;
        }
        setPlayerStatus(`DASH Error [${err?.code ?? 'ERR'}]: ${msg}`);
      });

      const clearKeys: Record<string, string> = {};
      if (ch.clearkey) {
        ch.clearkey.split(',').forEach((pair) => {
          const [rawK, rawV] = pair.split(':');
          const k = (rawK ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
          const v = (rawV ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
          if (k.length === 32 && v.length === 32) clearKeys[k] = v;
        });
      }

      const shakaCfg: Record<string, unknown> = {
        streaming: {
          lowLatencyMode: false,
          autoLowLatencyMode: false,
          bufferingGoal: 12,
          rebufferingGoal: 2,
          bufferBehind: 12,
          jumpLargeGaps: true,
          smallGapLimit: 0.5,
          stallEnabled: true,
          stallThreshold: 5,
          stallSkip: 0.1,
          retryParameters: {
            timeout: 12000,
            maxAttempts: 5,
            baseDelay: 250,
            backoffFactor: 1.5,
            fuzzFactor: 0.3,
          },
        },
        manifest: {
          dash: {
            ignoreMinBufferTime: true,
            autoCorrectDrift: true,
          },
        },
        abr: {
          enabled: true,
          defaultBandwidthEstimate: 900000,
          switchInterval: 6,
          bandwidthDowngradeTarget: 0.9,
          bandwidthUpgradeTarget: 0.75,
        },
      };
      if (Object.keys(clearKeys).length > 0) {
        shakaCfg['drm'] = {
          clearKeys,
          preferredKeySystems: ['org.w3.clearkey'],
        };
      }
      player.configure(shakaCfg);

      await player.load(urls.dashProxy);
      if (playNonceRef.current !== nonce || !videoRef.current) return;

      try {
        const rng = player.seekRange();
        if (rng?.end && Number.isFinite(rng.end) && rng.end > rng.start) {
          const target = Math.max(rng.start, rng.end - 3);
          if (videoRef.current.currentTime < rng.start || videoRef.current.currentTime > rng.end - 0.5) {
            videoRef.current.currentTime = target;
          }
        }
      } catch {
        /* ignore */
      }

      setPlayerStatus(`${modeTag} Live • ${ch.name}`);
      videoRef.current.play().catch(() => {
        if (!videoRef.current) return;
        videoRef.current.muted = true;
        videoRef.current.play().catch(() => {});
      });

      let lastPos = -1;
      let stallTicks = 0;
      stallTimerRef.current = window.setInterval(() => {
        if (playNonceRef.current !== nonce || !shakaRef.current || !videoRef.current) return;
        const v = videoRef.current;
        if (v.paused || v.ended) return;
        const pos = v.currentTime;
        if (v.readyState < 3 || Math.abs(pos - lastPos) < 0.05) {
          stallTicks += 1;
          if (stallTicks >= 4) {
            stallTicks = 0;
            try {
              const rng = shakaRef.current.seekRange();
              if (rng?.end && Number.isFinite(rng.end)) {
                v.currentTime = Math.max(rng.start, rng.end - 2.5);
                void v.play().catch(() => {});
              }
            } catch {
              /* ignore */
            }
          }
        } else {
          stallTicks = 0;
        }
        lastPos = pos;
      }, 1000);
    } catch (err: unknown) {
      if (playNonceRef.current !== nonce) return;
      const e = err as { message?: string; code?: string | number; data?: unknown[] } | null;
      const httpSt = Array.isArray(e?.data) ? Number(e.data[1]) : 0;
      if (
        streamSystem === 'indian' &&
        !forceProxyFallback &&
        (httpSt === 450 || String(e?.message || '').includes('450'))
      ) {
        void startPlayback(ch, 0, true);
        return;
      }
      if (attempt < 2) {
        window.setTimeout(() => {
          if (playNonceRef.current === nonce) {
            void startPlayback(ch, attempt + 1, forceProxyFallback);
          }
        }, 900);
        return;
      }
      setPlayerStatus(`DASH Error: ${e?.message || e?.code || 'Playback failed'}`);
    }
  };

  useEffect(() => {
    if (activeChannel) {
      void startPlayback(activeChannel);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChannel, viaMode]);

  const toggleFav = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const next = favorites.includes(id) ? favorites.filter((x) => x !== id) : [...favorites, id];
    setFavorites(next);
    try {
      localStorage.setItem('jmb_favs', JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1600);
    } catch {
      /* ignore */
    }
  };

  const playlistUrl = useMemo(() => {
    const p = new URLSearchParams({
      [actionParam]: 'm3u8',
      mode: m3uMode,
      cdn: apiCdnParam,
      ...(selectedGroup !== 'ALL' ? { group: selectedGroup } : {}),
      ...(hdOnly ? { hd: '1' } : {}),
      via: viaMode,
      ...(backendMode === 'edge' && relayUrl.trim() ? { relay: relayUrl.trim() } : {}),
    });
    return `${activeBase}?${p.toString()}`;
  }, [activeBase, actionParam, m3uMode, apiCdnParam, selectedGroup, hdOnly, viaMode, backendMode, relayUrl]);

  const baseChannels = useMemo(
    () => (cdnFilter === 'direct' ? channels.filter((c) => isDirectCapable(c.url)) : channels),
    [channels, cdnFilter],
  );

  const filteredChannels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return baseChannels.filter((c) => {
      if (selectedGroup !== 'ALL' && c.group !== selectedGroup) return false;
      if (hdOnly && !c.is_hd) return false;
      if (favOnly && !favorites.includes(c.id)) return false;
      if (q && !c.name.toLowerCase().includes(q) && !c.id.toLowerCase().includes(q) && !c.group.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [baseChannels, selectedGroup, hdOnly, favOnly, favorites, search]);

  const sortedGroups = useMemo(() => {
    if (cdnFilter !== 'direct') {
      return Object.entries(groups).sort((a, b) => b[1] - a[1]);
    }
    const counts: Record<string, number> = {};
    for (const c of baseChannels) {
      counts[c.group] = (counts[c.group] ?? 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [cdnFilter, groups, baseChannels]);

  return (
    <div className="space-y-5">
      {/* Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 text-white shadow-lg shadow-sky-500/20">
            <Tv className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white">JioTV MB Live Studio (DASH ClearKey)</h2>
            <p className="text-xs text-slate-400">
              {stats.mblive} jiotvmblive • {stats.total} Total • Route Pool: {proxyPoolCount} • Exp: {stats.cookieExp}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
            <button
              onClick={() => {
                setStreamSystem('worldwide');
                if (cdnFilter === 'direct') {
                  setCdnFilter('mblive');
                  setSelectedGroup('ALL');
                }
              }}
              title="Worldwide mode: routes via Indian proxy pool + edge cache"
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-semibold transition ${
                streamSystem === 'worldwide'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Globe className="h-3.5 w-3.5" /> Worldwide ({proxyPoolCount})
            </button>
            <button
              onClick={() => {
                setStreamSystem('indian');
                if (cdnFilter === 'mblive') {
                  setCdnFilter('direct');
                  setSelectedGroup('ALL');
                }
              }}
              title="Indian Stream mode: direct playback without proxy (auto-falls back on 450)"
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-semibold transition ${
                streamSystem === 'indian'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Wifi className="h-3.5 w-3.5" /> Indian Stream (Direct)
            </button>
          </div>

          <button
            onClick={() => setShowPlaylistModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-sky-600 to-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" /> .M3U8 Playlist
          </button>

          <button
            onClick={() => void fetchFeed(true)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>

          <button
            onClick={() => setShowSettings((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 p-1.5 text-slate-300 hover:border-slate-600"
            title="Indian IP Relay / PHP Backend"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </div>

      {showSettings && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-4 text-xs space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Server className="h-4 w-4 text-sky-400" />
            <span className="font-semibold text-slate-200">Runtime Mode:</span>
            <button
              onClick={() => setBackendMode('edge')}
              className={`rounded-lg px-3 py-1 font-semibold ${backendMode === 'edge' ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'}`}
            >
              Built-in Lovable /api/mblive
            </button>
            <button
              onClick={() => setBackendMode('php')}
              className={`rounded-lg px-3 py-1 font-semibold ${backendMode === 'php' ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'}`}
            >
              External PHP (jiombffmpeg + Indian IP)
            </button>
          </div>
          {backendMode === 'php' ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-slate-400">PHP API URL:</span>
              <input
                value={phpUrl}
                onChange={(e) => setPhpUrl(e.target.value)}
                className="min-w-[260px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Wifi className="h-4 w-4 text-emerald-400" />
              <span className="text-slate-400">Optional Indian PHP Relay URL (jiombffmpeg/api.php):</span>
              <input
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                placeholder="http://localhost/jiombffmpeg/api.php (leave blank for direct edge)"
                className="min-w-[260px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Player */}
      {activeChannel && (() => {
        const activeStretch = STRETCH_MODES.find((m) => m.mode === stretchMode) ?? STRETCH_MODES[0]!;
        const activeAspect = ASPECT_FRAMES.find((f) => f.mode === aspectFrame) ?? ASPECT_FRAMES[0]!;
        const urls = buildChannelUrls(activeChannel);

        return (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/90 p-4 shadow-2xl">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                {activeChannel.logo && (
                  <img src={activeChannel.logo} alt={activeChannel.name} className="h-9 w-9 rounded-lg bg-slate-950 object-contain p-1" />
                )}
                <div>
                  <h3 className="text-sm font-bold text-white">{activeChannel.name}</h3>
                  <p className="text-xs text-sky-400">
                    #{activeChannel.id} • {activeChannel.group} • {playerStatus}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {streamSystem === 'indian' && playerStatus.includes('450') && (
                  <button
                    onClick={() => setStreamSystem('worldwide')}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    <Globe className="h-3.5 w-3.5" /> Switch to Worldwide
                  </button>
                )}
                <span className="rounded-lg border border-indigo-500/40 bg-indigo-600/20 px-2.5 py-1 text-xs font-semibold text-indigo-300">
                  {streamSystem === 'worldwide' ? 'DASH • Worldwide' : 'DASH • Indian Direct'}
                </span>
                <button
                  onClick={snapLiveEdge}
                  title="Sync to live edge"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:border-sky-500 hover:text-sky-300"
                >
                  <Zap className="h-3.5 w-3.5 text-amber-400" /> Live
                </button>
                <button
                  onClick={cycleStretchMode}
                  title="Cycle stretch mode"
                  className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
                >
                  <Expand className="h-3.5 w-3.5" /> {activeStretch.label}
                </button>
                <button
                  onClick={() => void toggleFullscreen()}
                  title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen with Stretch'}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:border-sky-500 hover:text-sky-300"
                >
                  {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                  {isFullscreen ? 'Exit' : 'Full'}
                </button>
                <button
                  onClick={() => { cleanupPlayers(); setActiveChannel(null); }}
                  className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-3">
              <div className="space-y-2.5 lg:col-span-2">
                <div
                  ref={playerStageRef}
                  onDoubleClick={(e) => {
                    if ((e.target as HTMLElement)?.closest('button')) return;
                    void toggleFullscreen();
                  }}
                  className={`group relative overflow-hidden rounded-xl border border-slate-800 bg-black ${
                    isFullscreen ? 'flex h-screen w-screen flex-col rounded-none border-0' : `${activeAspect.cls} w-full`
                  }`}
                >
                  <video
                    ref={videoRef}
                    controls
                    autoPlay
                    playsInline
                    className={`h-full w-full bg-black ${activeStretch.videoClass}`}
                  />

                  {isFullscreen && (
                    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/40 to-transparent px-4 py-3 opacity-0 transition-opacity group-hover:opacity-100">
                      <span className="truncate text-xs font-bold text-white">
                        {activeChannel.name} • {activeStretch.label}
                      </span>
                      <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
                        {STRETCH_MODES.map((m) => (
                          <button
                            key={m.mode}
                            onClick={() => setStretchMode(m.mode)}
                            className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${
                              stretchMode === m.mode
                                ? 'bg-sky-600 text-white'
                                : 'border border-white/20 bg-black/60 text-slate-200 hover:border-sky-400'
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                        <button
                          onClick={snapLiveEdge}
                          className="inline-flex items-center gap-1 rounded-md border border-white/20 bg-black/60 px-2.5 py-1 text-[11px] font-semibold text-amber-300 hover:border-amber-400"
                        >
                          <Zap className="h-3 w-3" /> Live
                        </button>
                        <button
                          onClick={() => void toggleFullscreen()}
                          className="inline-flex items-center gap-1 rounded-md bg-rose-600/90 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-600"
                        >
                          <Minimize2 className="h-3 w-3" /> Exit
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Stretch & Frame Controls */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/90 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 font-semibold text-slate-400">Stretch:</span>
                    {STRETCH_MODES.map((m) => (
                      <button
                        key={m.mode}
                        onClick={() => setStretchMode(m.mode)}
                        title={m.title}
                        className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                          stretchMode === m.mode
                            ? 'bg-sky-600 text-white shadow-sm'
                            : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 font-semibold text-slate-400">Frame:</span>
                    {ASPECT_FRAMES.map((f) => (
                      <button
                        key={f.mode}
                        onClick={() => setAspectFrame(f.mode)}
                        className={`rounded-lg px-2 py-1 font-semibold transition ${
                          aspectFrame === f.mode
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-3 text-xs">
                {[
                  { k: 'dash', label: 'DASH ClearKey (.mpd)', icon: Play, val: urls.dashProxy },
                  { k: 'kodi', label: 'Kodi / OTT ClearKey URL', icon: Shield, val: urls.kodi },
                  { k: 'ffmpeg', label: 'FFmpeg Decrypt CLI', icon: Terminal, val: urls.ffmpeg },
                ].map(({ k, label, icon: Icon, val }) => (
                  <div key={k} className="rounded-xl border border-slate-800 bg-slate-950 p-2.5">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="flex items-center gap-1.5 font-semibold text-slate-300">
                        <Icon className="h-3.5 w-3.5 text-sky-400" /> {label}
                      </span>
                      <button
                        onClick={() => void copyText(k, val)}
                        className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-200"
                      >
                        {copiedKey === k ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        {copiedKey === k ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <div className="max-h-20 overflow-auto break-all font-mono text-[11px] text-sky-300/90">{val}</div>
                  </div>
                ))}
              </div>
            </div>
          </section>
        );
      })()}

      {/* Search & Filter Row */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-slate-800 bg-slate-900/60 p-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search jiotvmblive (Star Gold HD, Zee, Sony, #ID)..."
            className="w-full rounded-xl border border-slate-800 bg-slate-950 py-2 pl-9 pr-3 text-xs text-slate-100 outline-none focus:border-sky-500"
          />
        </div>

        <select
          value={cdnFilter}
          onChange={(e) => {
            setCdnFilter(e.target.value as 'mblive' | 'direct' | 'all');
            setSelectedGroup('ALL');
          }}
          className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-200"
        >
          <option value="mblive">jiotvmblive CDN ({stats.mblive})</option>
          <option value="direct">Direct • No Proxy</option>
          <option value="all">All shoebpl.php ({stats.total})</option>
        </select>

        <button
          onClick={() => setHdOnly((v) => !v)}
          className={`inline-flex items-center gap-1 rounded-xl border px-3 py-2 text-xs font-semibold ${
            hdOnly ? 'border-sky-500 bg-sky-500/20 text-sky-300' : 'border-slate-800 bg-slate-950 text-slate-400'
          }`}
        >
          <Film className="h-3.5 w-3.5" /> HD Only
        </button>

        <button
          onClick={() => setFavOnly((v) => !v)}
          className={`inline-flex items-center gap-1 rounded-xl border px-3 py-2 text-xs font-semibold ${
            favOnly ? 'border-rose-500 bg-rose-500/20 text-rose-300' : 'border-slate-800 bg-slate-950 text-slate-400'
          }`}
        >
          <Heart className="h-3.5 w-3.5" /> Favorites ({favorites.length})
        </button>

        <div className="ml-auto flex items-center gap-1.5 text-xs text-slate-400">
          <Activity className="h-3.5 w-3.5 text-emerald-400" />
          <span>{filteredChannels.length} channels</span>
        </div>
      </div>

      {/* Category Chips */}
      <div className="flex gap-2 overflow-x-auto pb-1">
        <button
          onClick={() => setSelectedGroup('ALL')}
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${
            selectedGroup === 'ALL' ? 'bg-sky-600 text-white' : 'border border-slate-800 bg-slate-900 text-slate-400'
          }`}
        >
          All ({baseChannels.length})
        </button>
        {sortedGroups.map(([grp, cnt]) => (
          <button
            key={grp}
            onClick={() => setSelectedGroup(grp)}
            className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${
              selectedGroup === grp ? 'bg-sky-600 text-white' : 'border border-slate-800 bg-slate-900 text-slate-400'
            }`}
          >
            {grp} ({cnt})
          </button>
        ))}
      </div>

      {/* Grid */}
      <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {filteredChannels.slice(0, 300).map((ch) => {
          const isFav = favorites.includes(ch.id);
          return (
            <div
              key={ch.id}
              onClick={() => setActiveChannel(ch)}
              className="group relative flex cursor-pointer items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-3 transition hover:border-sky-500/60"
            >
              <img
                src={ch.logo}
                alt={ch.name}
                loading="lazy"
                className="h-11 w-11 shrink-0 rounded-lg bg-slate-950 object-contain p-1"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.opacity = '0.2'; }}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-bold text-slate-100 group-hover:text-sky-300">{ch.name}</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
                  <span>#{ch.id}</span>
                  <span>•</span>
                  <span className="truncate">{ch.group}</span>
                  {ch.is_hd && <span className="rounded bg-blue-500/20 px-1.5 py-0.5 font-bold text-blue-300">HD</span>}
                  {ch.is_mblive && <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-bold text-emerald-300">MB</span>}
                  {isDirectCapable(ch.url) && (
                    <span className="rounded bg-teal-500/20 px-1.5 py-0.5 font-bold text-teal-300">DIRECT</span>
                  )}
                </div>
              </div>
              <button
                onClick={(e) => toggleFav(ch.id, e)}
                className={`rounded-md p-1 ${isFav ? 'text-rose-400' : 'text-slate-600 opacity-0 group-hover:opacity-100'}`}
              >
                <Heart className={`h-3.5 w-3.5 ${isFav ? 'fill-current' : ''}`} />
              </button>
            </div>
          );
        })}
      </div>

      {/* Playlist Modal */}
      {showPlaylistModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-xl rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Filter className="h-4 w-4 text-sky-400" />
                <h3 className="text-sm font-bold text-white">JioTVMBLive .M3U8 Playlist Builder</h3>
              </div>
              <button onClick={() => setShowPlaylistModal(false)} className="text-slate-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <select
                value={m3uMode}
                onChange={(e) => setM3uMode(e.target.value as 'dash' | 'proxy_dash')}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="dash">Direct DASH + #KODIPROP ClearKey (Kodi / OTT / TiviMate)</option>
                <option value="proxy_dash">Proxied DASH + #KODIPROP ClearKey</option>
              </select>
              <div className="break-all rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-sky-300">
                {playlistUrl}
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  onClick={() => void copyText('pl', playlistUrl)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-4 py-2 font-semibold text-white"
                >
                  {copiedKey === 'pl' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKey === 'pl' ? 'Copied URL!' : 'Copy Playlist URL'}
                </button>
                <a
                  href={`${playlistUrl}&dl=1`}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 font-semibold text-white"
                >
                  <Download className="h-3.5 w-3.5" /> Download .m3u8
                </a>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default JioTVMBLive;
