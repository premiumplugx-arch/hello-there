import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  Film,
  Filter,
  Globe,
  Heart,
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
  hls_url?: string;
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
    sample?: string[];
    healthy?: Array<{ ip: string; ms: number }>;
    best?: string;
  };
  groups: Record<string, number>;
  channels: JioMBChannel[];
}

declare global {
  interface Window {
    Hls?: any;
    shaka?: any;
  }
}

interface JioTVMBLiveProps {
  /** Uses same-origin Nitro /api/mblive by default inside Lovable, or point to jiombffmpeg PHP api.php */
  defaultBackend?: 'edge' | 'php';
  phpApiUrl?: string;
}

function loadScriptOnce(src: string, globalKey: 'Hls' | 'shaka'): Promise<any> {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'));
  if (window[globalKey]) return Promise.resolve(window[globalKey]);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-jmb="${globalKey}"]`) as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(window[globalKey]));
      existing.addEventListener('error', reject);
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.dataset['jmb'] = globalKey;
    s.onload = () => resolve(window[globalKey]);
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
  const [indianIps, setIndianIps] = useState<string[]>([]);
  const [proxyPoolCount, setProxyPoolCount] = useState<number>(0);

  const [cdnFilter, setCdnFilter] = useState<'mblive' | 'all'>('mblive');
  const [selectedGroup, setSelectedGroup] = useState<string>('ALL');
  const [search, setSearch] = useState<string>('');
  const [hdOnly, setHdOnly] = useState<boolean>(false);
  const [favOnly, setFavOnly] = useState<boolean>(false);
  const [viaMode, setViaMode] = useState<string>('auto');
  const [engine, setEngine] = useState<'hls' | 'dash'>('hls');
  const [m3uMode, setM3uMode] = useState<'hls' | 'dash' | 'proxy_dash'>('hls');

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

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<any>(null);
  const shakaRef = useRef<any>(null);
  const playNonceRef = useRef<number>(0);

  const activeBase = useMemo(() => {
    if (backendMode === 'php') return phpUrl.replace(/\/+$/, '');
    return typeof window !== 'undefined' ? `${window.location.origin}/api/mblive` : '/api/mblive';
  }, [backendMode, phpUrl]);

  const actionParam = backendMode === 'php' ? 'api' : 'action';

  const fetchFeed = async (forceRefresh = false) => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({
        [actionParam]: 'channels',
        cdn: cdnFilter,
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
        const ips =
          data.indian_proxies.healthy?.map((h) => h.ip) ||
          data.indian_proxies.sample ||
          [];
        setIndianIps(ips);
      }
    } catch (e: any) {
      setError(`Failed loading JioTVMBLive feed from ${activeBase}: ${e?.message || String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchFeed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBase, cdnFilter]);

  const cleanupPlayers = () => {
    if (hlsRef.current) {
      try { hlsRef.current.destroy(); } catch {}
      hlsRef.current = null;
    }
    if (shakaRef.current) {
      try { shakaRef.current.destroy(); } catch {}
      shakaRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
  };

  useEffect(() => () => cleanupPlayers(), []);

  const buildChannelUrls = (ch: JioMBChannel) => {
    const relayQ = backendMode === 'edge' && relayUrl.trim() ? `&relay=${encodeURIComponent(relayUrl.trim())}` : '';
    const viaQ = viaMode !== 'auto' ? `&via=${encodeURIComponent(viaMode)}` : '';
    const idEnc = encodeURIComponent(ch.id);
    const ckParam = ch.cookie ? encodeURIComponent(ch.cookie) : '';
    const uaParam = encodeURIComponent('Premium Plugx');
    return {
      hls: `${activeBase}?${actionParam}=hls&id=${idEnc}${viaQ}${relayQ}`,
      dashProxy: `${activeBase}?${actionParam}=mpd&id=${idEnc}${viaQ}${relayQ}`,
      kodi: `${ch.url}?|${ckParam ? `Cookie=${ckParam}&` : ''}User-Agent=${uaParam}${
        ch.clearkey ? `&drmScheme=clearkey&drmLicense=${ch.clearkey}` : ''
      }`,
      ffmpeg: `ffmpeg -user_agent "Premium Plugx" ${
        ch.cookie ? `-headers "Cookie: ${ch.cookie}\\r\\n" ` : ''
      }${ch.clearkey ? `-cenc_decryption_key ${(ch.clearkey.split(',')[0] ?? '').split(':')[1] ?? ''} ` : ''}-i "${
        ch.url
      }" -c copy -f hls stream.m3u8`,
    };
  };

  const startPlayback = async (ch: JioMBChannel) => {
    const nonce = ++playNonceRef.current;
    cleanupPlayers();
    const video = videoRef.current;
    if (!video) return;

    const urls = buildChannelUrls(ch);

    if (engine === 'dash') {
      setPlayerStatus(`Loading DASH ClearKey (${ch.name})...`);
      try {
        const shaka = await loadScriptOnce(
          'https://cdnjs.cloudflare.com/ajax/libs/shaka-player/4.11.2/shaka-player.compiled.js',
          'shaka',
        );
        if (playNonceRef.current !== nonce || !videoRef.current) return;
        const player = new shaka.Player();
        await player.attach(videoRef.current);
        shakaRef.current = player;

        if (ch.clearkey) {
          const clearKeys: Record<string, string> = {};
          ch.clearkey.split(',').forEach((pair) => {
            const [k, v] = pair.split(':').map((x) => x.trim());
            if (k && v) clearKeys[k] = v;
          });
          player.configure({ drm: { clearKeys } });
        }
        await player.load(urls.dashProxy);
        if (playNonceRef.current !== nonce) return;
        setPlayerStatus(`DASH ClearKey Live • ${ch.name}`);
        videoRef.current?.play().catch(() => {});
      } catch (err: any) {
        if (playNonceRef.current === nonce) {
          setPlayerStatus(`DASH Error: ${err?.message || err?.code || 'Playback failed'}`);
        }
      }
      return;
    }

    setPlayerStatus(`Loading Clear-HLS .m3u8 (${ch.name})...`);
    try {
      const Hls = await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.17/hls.min.js', 'Hls');
      if (playNonceRef.current !== nonce || !videoRef.current) return;
      if (Hls && Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          liveSyncDurationCount: 3,
          manifestLoadingTimeOut: 30000,
          fragLoadingTimeOut: 30000,
        });
        hlsRef.current = hls;
        hls.loadSource(urls.hls);
        hls.attachMedia(videoRef.current);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setPlayerStatus(`Clear-HLS Live • ${ch.name}`);
          videoRef.current?.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (_: any, data: any) => {
          if (data?.fatal) setPlayerStatus(`HLS Error: ${String(data.details)}`);
        });
      } else if (videoRef.current.canPlayType('application/vnd.apple.mpegurl')) {
        videoRef.current.src = urls.hls;
        videoRef.current.play().catch(() => {});
        setPlayerStatus(`Native HLS • ${ch.name}`);
      }
    } catch (err: any) {
      if (playNonceRef.current === nonce) {
        setPlayerStatus(`HLS Loader Error: ${err?.message || String(err)}`);
      }
    }
  };

  useEffect(() => {
    if (activeChannel) {
      void startPlayback(activeChannel);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChannel, engine, viaMode]);

  const toggleFav = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const next = favorites.includes(id) ? favorites.filter((x) => x !== id) : [...favorites, id];
    setFavorites(next);
    try {
      localStorage.setItem('jmb_favs', JSON.stringify(next));
    } catch {}
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1600);
    } catch {}
  };

  const playlistUrl = useMemo(() => {
    const p = new URLSearchParams({
      [actionParam]: 'm3u8',
      mode: m3uMode,
      cdn: cdnFilter,
      ...(selectedGroup !== 'ALL' ? { group: selectedGroup } : {}),
      ...(hdOnly ? { hd: '1' } : {}),
      ...(viaMode !== 'auto' ? { via: viaMode } : {}),
      ...(backendMode === 'edge' && relayUrl.trim() ? { relay: relayUrl.trim() } : {}),
    });
    return `${activeBase}?${p.toString()}`;
  }, [activeBase, actionParam, m3uMode, cdnFilter, selectedGroup, hdOnly, viaMode, backendMode, relayUrl]);

  const filteredChannels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return channels.filter((c) => {
      if (selectedGroup !== 'ALL' && c.group !== selectedGroup) return false;
      if (hdOnly && !c.is_hd) return false;
      if (favOnly && !favorites.includes(c.id)) return false;
      if (q && !c.name.toLowerCase().includes(q) && !c.id.toLowerCase().includes(q) && !c.group.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [channels, selectedGroup, hdOnly, favOnly, favorites, search]);

  const sortedGroups = useMemo(() => Object.entries(groups).sort((a, b) => b[1] - a[1]), [groups]);

  return (
    <div className="space-y-5">
      {/* Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 text-white shadow-lg shadow-sky-500/20">
            <Tv className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white">JioTV MB Live Studio (shoebpl.php)</h2>
            <p className="text-xs text-slate-400">
              {stats.mblive} jiotvmblive • {stats.total} Total • Indian IP Pool: {proxyPoolCount} • Exp: {stats.cookieExp}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs">
            <Globe className="h-3.5 w-3.5 text-emerald-400" />
            <select
              value={viaMode}
              onChange={(e) => setViaMode(e.target.value)}
              className="bg-transparent text-slate-200 outline-none"
            >
              <option value="auto" className="bg-slate-950">Indian Route: Auto</option>
              <option value="indian" className="bg-slate-950">Indian IP Pool ({proxyPoolCount})</option>
              <option value="direct" className="bg-slate-950">Direct Edge</option>
              {indianIps.slice(0, 10).map((ip) => (
                <option key={ip} value={ip} className="bg-slate-950">
                  IN IP: {ip}
                </option>
              ))}
            </select>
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
      {activeChannel && (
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
            <div className="flex items-center gap-2">
              <div className="flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
                <button
                  onClick={() => setEngine('hls')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${engine === 'hls' ? 'bg-sky-600 text-white' : 'text-slate-400'}`}
                >
                  Clear-HLS (.m3u8)
                </button>
                <button
                  onClick={() => setEngine('dash')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${engine === 'dash' ? 'bg-indigo-600 text-white' : 'text-slate-400'}`}
                >
                  DASH ClearKey
                </button>
              </div>
              <button
                onClick={() => { cleanupPlayers(); setActiveChannel(null); }}
                className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <video ref={videoRef} controls autoPlay playsInline className="aspect-video w-full rounded-xl border border-slate-800 bg-black" />
            </div>
            <div className="space-y-3 text-xs">
              {(() => {
                const urls = buildChannelUrls(activeChannel);
                return [
                  { k: 'hls', label: 'Clear-HLS (.m3u8)', icon: Play, val: urls.hls },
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
                ));
              })()}
            </div>
          </div>
        </section>
      )}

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
          onChange={(e) => setCdnFilter(e.target.value as 'mblive' | 'all')}
          className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-200"
        >
          <option value="mblive">jiotvmblive CDN ({stats.mblive})</option>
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
          All ({channels.length})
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
                onChange={(e) => setM3uMode(e.target.value as 'hls' | 'dash' | 'proxy_dash')}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                <option value="hls">Clear-HLS (.m3u8 decrypted — VLC / Safari / Lovable)</option>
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
