/**
 * Web-Standard Pure TypeScript Clear-HLS CENC Decryptor & MPEG-DASH MPD Parser
 * Runs identically in Cloudflare Workers, Nitro, Node 20+, and Browsers.
 */

export interface MpdSegment {
  num: number;
  t: number;
  d: number;
  dur: number;
  utc: number;
  url: string;
}

export interface MpdTrack {
  id: string;
  bw: number;
  width: number;
  height: number;
  codecs: string;
  lang: string;
  kid: string;
  init: string;
  segments: MpdSegment[];
}

export function parseClearKeyMap(clearkey: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (clearkey || '').split(',')) {
    const trimmed = pair.trim();
    const idx = trimmed.indexOf(':');
    if (idx < 0) continue;
    const k = trimmed.slice(0, idx).replace(/[-\s]/g, '').toLowerCase();
    const v = trimmed.slice(idx + 1).replace(/[-\s]/g, '').toLowerCase();
    if (/^[0-9a-f]{32}$/.test(k) && /^[0-9a-f]{32}$/.test(v)) {
      map[k] = v;
    }
  }
  return map;
}

export function resolveDashUrl(base: string, rel: string): string {
  const clean = (rel || '').trim().replace(/&amp;/g, '&');
  if (!clean) return base;
  try {
    return new URL(clean, base).toString();
  } catch {
    return clean;
  }
}

function getAttr(attrsStr: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, 'i').exec(attrsStr);
  return m?.[1] ?? '';
}

function isoDurSec(iso: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i.exec((iso || '').trim());
  if (!m) return 0;
  return (
    Number(m[1] || 0) * 86400 +
    Number(m[2] || 0) * 3600 +
    Number(m[3] || 0) * 60 +
    Number(m[4] || 0)
  );
}

function applyDashTpl(tpl: string, repId: string, bw: number, num: number, t: number): string {
  let out = tpl
    .replace(/\$RepresentationID\$/g, repId)
    .replace(/\$Bandwidth\$/g, String(bw))
    .replace(/\$Time\$/g, String(t));
  out = out.replace(/\$Number(?:%0(\d+)d)?\$/g, (_, pad: string | undefined) => {
    const s = String(num);
    return pad ? s.padStart(Number(pad), '0') : s;
  });
  return out;
}

export function parseMpdXml(
  xmlStr: string,
  mpdUrl: string,
): { success: boolean; video: MpdTrack[]; audio: MpdTrack[]; message?: string } {
  const mpdAttrs = /<MPD\b([^>]*)>/i.exec(xmlStr)?.[1] ?? '';
  const astStr = getAttr(mpdAttrs, 'availabilityStartTime') || '1970-01-01T00:00:00Z';
  const ast = Math.floor(Date.parse(astStr) / 1000) || 0;
  const bufSec = isoDurSec(getAttr(mpdAttrs, 'timeShiftBufferDepth') || 'PT60S') || 60;
  const isDynamic = getAttr(mpdAttrs, 'type').toLowerCase() === 'dynamic';

  const periodMatch = /<Period\b[^>]*>([\s\S]*?)<\/Period>/i.exec(xmlStr);
  const periodBody = periodMatch?.[1];
  if (!periodBody) return { success: false, video: [], audio: [], message: 'No Period' };

  const pBaseMatch = /^[\s\S]*?<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i.exec(periodBody.split(/<AdaptationSet\b/i)[0] ?? '');
  const periodBase = pBaseMatch?.[1] ? resolveDashUrl(mpdUrl, pBaseMatch[1]) : mpdUrl;

  const video: MpdTrack[] = [];
  const audio: MpdTrack[] = [];

  const asetRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let am: RegExpExecArray | null;
  while ((am = asetRe.exec(periodBody)) !== null) {
    const aAttrs = am[1] ?? '';
    const aBody = am[2] ?? '';
    let ctype = getAttr(aAttrs, 'contentType').toLowerCase();
    const mime = getAttr(aAttrs, 'mimeType').toLowerCase();
    const lang = getAttr(aAttrs, 'lang') || 'und';
    if (!ctype) {
      if (mime.includes('video')) ctype = 'video';
      else if (mime.includes('audio')) ctype = 'audio';
    }
    if (ctype !== 'video' && ctype !== 'audio') continue;

    const asetHead = aBody.split(/<Representation\b/i)[0] ?? '';
    const asetBaseM = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i.exec(asetHead);
    const asetBase = asetBaseM?.[1] ? resolveDashUrl(periodBase, asetBaseM[1]) : periodBase;

    const kidMatch = /default_KID\s*=\s*"([^"]+)"/i.exec(asetHead);
    const asetKid = kidMatch?.[1] ? kidMatch[1].replace(/-/g, '').toLowerCase() : '';

    const asetTplM = /<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/i.exec(asetHead);

    const repRe = /<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let rm: RegExpExecArray | null;
    while ((rm = repRe.exec(aBody)) !== null) {
      const rAttrs = rm[1] ?? '';
      const rBody = rm[2] ?? '';
      const repId = getAttr(rAttrs, 'id');
      const bw = Number(getAttr(rAttrs, 'bandwidth') || 0);
      const width = Number(getAttr(rAttrs, 'width') || 0);
      const height = Number(getAttr(rAttrs, 'height') || 0);
      const codecs = getAttr(rAttrs, 'codecs') || getAttr(aAttrs, 'codecs');
      const rKidM = /default_KID\s*=\s*"([^"]+)"/i.exec(rBody);
      const kid = (rKidM?.[1] ? rKidM[1].replace(/-/g, '').toLowerCase() : '') || asetKid;

      const repBaseM = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i.exec(rBody);
      const repBase = repBaseM?.[1] ? resolveDashUrl(asetBase, repBaseM[1]) : asetBase;

      const rTplM = /<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/i.exec(rBody);
      const tplAttrs = (rTplM ?? asetTplM)?.[1] ?? '';
      const tplBody = (rTplM ?? asetTplM)?.[2] ?? '';
      if (!tplAttrs) continue;

      const timescale = Math.max(1, Number(getAttr(tplAttrs, 'timescale') || 1));
      const initTpl = getAttr(tplAttrs, 'initialization');
      const mediaTpl = getAttr(tplAttrs, 'media');
      const startNum = Number(getAttr(tplAttrs, 'startNumber') || 1);
      const durUnits = Number(getAttr(tplAttrs, 'duration') || 0);
      const pto = Number(getAttr(tplAttrs, 'presentationTimeOffset') || 0);

      const initUrl = initTpl
        ? resolveDashUrl(repBase, initTpl.replace(/\$RepresentationID\$/g, repId).replace(/\$Bandwidth\$/g, String(bw)))
        : '';

      const segments: MpdSegment[] = [];
      const sMatches = Array.from(tplBody.matchAll(/<S\b([^>]*)\/?>/gi));
      if (sMatches.length > 0) {
        let curT = 0;
        let idx = 0;
        for (const sm of sMatches) {
          const sAttrs = sm[1] ?? '';
          const tAttr = getAttr(sAttrs, 't');
          if (tAttr) curT = Number(tAttr);
          const d = Number(getAttr(sAttrs, 'd') || 0);
          const r = Number(getAttr(sAttrs, 'r') || 0);
          if (d <= 0) continue;
          const repeats = r >= 0 ? r + 1 : 1;
          for (let k = 0; k < repeats; k++) {
            const num = startNum + idx;
            const rel = applyDashTpl(mediaTpl, repId, bw, num, curT);
            segments.push({
              num,
              t: curT,
              d,
              dur: d / timescale,
              utc: ast + (curT - pto) / timescale,
              url: resolveDashUrl(repBase, rel),
            });
            curT += d;
            idx++;
          }
        }
      } else if (durUnits > 0) {
        const segSec = durUnits / timescale;
        const winCount = Math.max(4, Math.min(12, Math.floor(bufSec / Math.max(0.5, segSec))));
        let firstIdx = 0;
        let lastIdx = winCount - 1;
        if (isDynamic) {
          const elapsed = Math.max(0, Date.now() / 1000 - ast);
          lastIdx = Math.max(0, Math.floor(elapsed / segSec) - 2);
          firstIdx = Math.max(0, lastIdx - winCount + 1);
        }
        for (let idx = firstIdx; idx <= lastIdx; idx++) {
          const num = startNum + idx;
          const tVal = idx * durUnits;
          const rel = applyDashTpl(mediaTpl, repId, bw, num, tVal);
          segments.push({
            num,
            t: tVal,
            d: durUnits,
            dur: segSec,
            utc: ast + idx * segSec,
            url: resolveDashUrl(repBase, rel),
          });
        }
      }

      if (!segments.length) continue;
      const track: MpdTrack = { id: repId, bw, width, height, codecs, lang, kid, init: initUrl, segments };
      if (ctype === 'video') video.push(track);
      else audio.push(track);
    }
  }

  video.sort((a, b) => b.bw - a.bw);
  audio.sort((a, b) => b.bw - a.bw);
  return { success: true, video, audio };
}

export function alignAvWindows(vSegs: MpdSegment[], aSegs: MpdSegment[], count = 8) {
  const vTail = vSegs.slice(-count);
  const firstV = vTail[0];
  if (!firstV) return { vTail: [], aTail: [], seq: 1 };
  const startUtc = firstV.utc;
  const seq = Math.max(1, Math.round(startUtc / Math.max(0.5, firstV.dur || 2)));
  if (!aSegs.length) return { vTail, aTail: [], seq };

  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < aSegs.length; i++) {
    const curA = aSegs[i];
    if (!curA) continue;
    const diff = Math.abs(curA.utc - startUtc);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return { vTail, aTail: aSegs.slice(bestIdx, bestIdx + vTail.length), seq };
}

export function rewriteMpdForProxy(
  xmlStr: string,
  mpdUrl: string,
  apiBase: string,
  chId: string,
  via: string,
  cookie = '',
): string {
  const pBaseM = /<Period\b[^>]*>[\s\S]*?<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i.exec(xmlStr);
  const baseUrl = pBaseM?.[1] ? resolveDashUrl(mpdUrl, pBaseM[1]) : mpdUrl;
  const ckQ = cookie ? `&amp;ck=${encodeURIComponent(cookie)}` : '';

  let out = xmlStr.replace(/<BaseURL\b[^>]*>[\s\S]*?<\/BaseURL>/gi, '');
  out = out.replace(/(initialization|media)\s*=\s*"([^"]+)"/gi, (_, attr: string, rawTpl: string) => {
    const absTpl = resolveDashUrl(baseUrl, rawTpl);
    const enc = encodeURIComponent(absTpl)
      .replace(/%24RepresentationID%24/g, '$RepresentationID$')
      .replace(/%24Time%24/g, '$Time$')
      .replace(/%24Number%24/g, '$Number$')
      .replace(/%24Bandwidth%24/g, '$Bandwidth$')
      .replace(/%24(Number%250\d+d)%24/g, (_m, inner: string) => `$${inner.replace(/%25/g, '%')}$`);
    const url = `${apiBase}?action=dash_seg&amp;id=${encodeURIComponent(chId)}&amp;via=${encodeURIComponent(via)}${ckQ}&amp;seg=${enc}`;
    return `${attr}="${url}"`;
  });
  return out;
}

// ── ISOBMFF + WebCrypto AES-128-CTR Decryptor ────────────────────────────────

function byteAt(b: Uint8Array, o: number): number {
  return b[o] ?? 0;
}
function readU16(b: Uint8Array, o: number): number {
  return (byteAt(b, o) << 8) | byteAt(b, o + 1);
}
function readU32(b: Uint8Array, o: number): number {
  return ((byteAt(b, o) << 24) | (byteAt(b, o + 1) << 16) | (byteAt(b, o + 2) << 8) | byteAt(b, o + 3)) >>> 0;
}
function readU64(b: Uint8Array, o: number): number {
  return readU32(b, o) * 0x100000000 + readU32(b, o + 4);
}
function boxType(b: Uint8Array, o: number): string {
  return String.fromCharCode(byteAt(b, o), byteAt(b, o + 1), byteAt(b, o + 2), byteAt(b, o + 3));
}
function packBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const sz = out.length;
  out[0] = (sz >>> 24) & 0xff;
  out[1] = (sz >>> 16) & 0xff;
  out[2] = (sz >>> 8) & 0xff;
  out[3] = sz & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

interface Mp4Box {
  type: string;
  start: number;
  payload: number;
  end: number;
}

function iterBoxes(b: Uint8Array, start: number, end: number): Mp4Box[] {
  const res: Mp4Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let sz = readU32(b, pos);
    const type = boxType(b, pos + 4);
    let hdr = 8;
    if (sz === 1) {
      if (pos + 16 > end) break;
      sz = readU64(b, pos + 8);
      hdr = 16;
    } else if (sz === 0) {
      sz = end - pos;
    }
    if (sz < hdr || pos + sz > end) break;
    res.push({ type, start: pos, payload: pos + hdr, end: pos + sz });
    pos += sz;
  }
  return res;
}

function findFrma(b: Uint8Array, start: number, end: number): string | null {
  for (const box of iterBoxes(b, start, end)) {
    if (box.type === 'frma' && box.end - box.payload >= 4) {
      return boxType(b, box.payload);
    }
    if (box.type === 'sinf' || box.type === 'schi') {
      const f = findFrma(b, box.payload, box.end);
      if (f) return f;
    }
  }
  return null;
}

function cleanStsdEntries(b: Uint8Array, start: number, end: number): Uint8Array {
  const out: Uint8Array[] = [];
  for (const box of iterBoxes(b, start, end)) {
    if (box.type === 'encv' || box.type === 'enca') {
      const fixedLen = box.type === 'encv' ? 78 : 28;
      if (box.payload + fixedLen > box.end) {
        out.push(b.subarray(box.start, box.end));
        continue;
      }
      const hdr = b.subarray(box.payload, box.payload + fixedLen);
      let orig: string | null = null;
      const children: Uint8Array[] = [];
      for (const cb of iterBoxes(b, box.payload + fixedLen, box.end)) {
        if (cb.type === 'sinf') {
          orig = orig || findFrma(b, cb.payload, cb.end);
          continue;
        }
        children.push(b.subarray(cb.start, cb.end));
      }
      const nextType = orig || (box.type === 'encv' ? 'avc1' : 'mp4a');
      out.push(packBox(nextType, concatBytes([hdr, ...children])));
    } else {
      out.push(b.subarray(box.start, box.end));
    }
  }
  return concatBytes(out);
}

function cleanInitTree(b: Uint8Array, start: number, end: number): Uint8Array {
  const out: Uint8Array[] = [];
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex']);
  for (const box of iterBoxes(b, start, end)) {
    if (box.type === 'pssh' || box.type === 'sinf') continue;
    if (box.type === 'stsd') {
      const head = b.subarray(box.payload, box.payload + 8);
      const inner = cleanStsdEntries(b, box.payload + 8, box.end);
      out.push(packBox('stsd', concatBytes([head, inner])));
      continue;
    }
    if (containers.has(box.type)) {
      out.push(packBox(box.type, cleanInitTree(b, box.payload, box.end)));
      continue;
    }
    out.push(b.subarray(box.start, box.end));
  }
  return concatBytes(out);
}

export function stripCencInit(bin: Uint8Array): Uint8Array {
  return cleanInitTree(bin, 0, bin.length);
}

function hexToArrayBuffer(hex: string): ArrayBuffer {
  const clean = hex.replace(/[^0-9a-f]/gi, '').toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out.buffer as ArrayBuffer;
}

function testSencIvSize(b: Uint8Array, start: number, end: number, count: number, ivSize: number): boolean {
  let cur = start;
  for (let i = 0; i < count; i++) {
    cur += ivSize;
    if (cur + 2 > end) return false;
    const subCnt = readU16(b, cur);
    cur += 2 + subCnt * 6;
    if (cur > end) return false;
  }
  return cur === end;
}

export async function decryptCencMedia(bin: Uint8Array, keyHex: string): Promise<Uint8Array> {
  const cleanKey = (keyHex || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (cleanKey.length !== 32) return bin;

  const out = new Uint8Array(bin);
  const cryptoKey = await crypto.subtle.importKey('raw', hexToArrayBuffer(cleanKey), 'AES-CTR', false, ['decrypt']);
  const boxes = iterBoxes(out, 0, out.length);
  const moofBox = boxes.find((x) => x.type === 'moof');
  const mdatBox = boxes.find((x) => x.type === 'mdat');
  if (!moofBox || !mdatBox) return out;

  for (const mb of iterBoxes(out, moofBox.payload, moofBox.end)) {
    if (mb.type !== 'traf') continue;

    let defaultSampleSize = 0;
    let baseDataOffset = moofBox.start;
    const truns: Array<{ dataOffset: number | null; sizes: number[] }> = [];
    let sencBox: Mp4Box | null = null;

    for (const tb of iterBoxes(out, mb.payload, mb.end)) {
      if (tb.type === 'tfhd') {
        const flags = readU32(out, tb.payload) & 0x00ffffff;
        let off = tb.payload + 8;
        if (flags & 0x01) { baseDataOffset = readU64(out, off); off += 8; }
        if (flags & 0x02) off += 4;
        if (flags & 0x08) off += 4;
        if (flags & 0x10) { defaultSampleSize = readU32(out, off); off += 4; }
      } else if (tb.type === 'trun') {
        const flags = readU32(out, tb.payload) & 0x00ffffff;
        const sampleCount = readU32(out, tb.payload + 4);
        let off = tb.payload + 8;
        let dataOffset: number | null = null;
        if (flags & 0x01) {
          const u = readU32(out, off);
          dataOffset = u >= 0x80000000 ? u - 0x100000000 : u;
          off += 4;
        }
        if (flags & 0x04) off += 4;
        const sizes: number[] = [];
        for (let i = 0; i < sampleCount; i++) {
          if (flags & 0x100) off += 4;
          const sz = flags & 0x200 ? readU32(out, off) : defaultSampleSize;
          if (flags & 0x200) off += 4;
          if (flags & 0x400) off += 4;
          if (flags & 0x800) off += 4;
          sizes.push(sz);
        }
        truns.push({ dataOffset, sizes });
      } else if (tb.type === 'senc') {
        sencBox = tb;
      }
    }

    if (!sencBox || !truns.length) continue;
    const sp = sencBox.payload;
    const sFlags = readU32(out, sp) & 0x00ffffff;
    const sCount = readU32(out, sp + 4);
    if (sCount <= 0) continue;

    const hasSub = Boolean(sFlags & 0x02);
    let ivSize = 8;
    if (!hasSub) {
      if (sencBox.end - (sp + 8) >= sCount * 16) ivSize = 16;
    } else if (!testSencIvSize(out, sp + 8, sencBox.end, sCount, 8) && testSencIvSize(out, sp + 8, sencBox.end, sCount, 16)) {
      ivSize = 16;
    }

    const entries: Array<{ iv: Uint8Array; subs: Array<[number, number]> }> = [];
    let cur = sp + 8;
    for (let i = 0; i < sCount && cur + ivSize <= sencBox.end; i++) {
      const iv = new Uint8Array(16);
      iv.set(out.subarray(cur, cur + ivSize), 0);
      cur += ivSize;
      const subs: Array<[number, number]> = [];
      if (hasSub && cur + 2 <= sencBox.end) {
        const subCnt = readU16(out, cur);
        cur += 2;
        for (let j = 0; j < subCnt && cur + 6 <= sencBox.end; j++) {
          subs.push([readU16(out, cur), readU32(out, cur + 2)]);
          cur += 6;
        }
      }
      entries.push({ iv, subs });
    }

    let sampleIdx = 0;
    let cursor = baseDataOffset;
    for (const trun of truns) {
      if (trun.dataOffset !== null) cursor = baseDataOffset + trun.dataOffset;
      for (const sampleSize of trun.sizes) {
        const entry = entries[sampleIdx++];
        if (!entry || cursor < mdatBox.payload || cursor + sampleSize > mdatBox.end) {
          cursor += sampleSize;
          continue;
        }
        if (!entry.subs.length) {
          const dec = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: 'AES-CTR', counter: entry.iv as BufferSource, length: 64 },
              cryptoKey,
              out.subarray(cursor, cursor + sampleSize) as BufferSource,
            ),
          );
          out.set(dec, cursor);
        } else {
          const ranges: Array<[number, number]> = [];
          let totalEnc = 0;
          let sOff = cursor;
          for (const [clr, enc] of entry.subs) {
            sOff += clr;
            if (enc > 0 && sOff + enc <= cursor + sampleSize) {
              ranges.push([sOff, enc]);
              totalEnc += enc;
            }
            sOff += enc;
          }
          if (totalEnc > 0) {
            const cipherAll = new Uint8Array(totalEnc);
            let p = 0;
            for (const [rOff, rLen] of ranges) {
              cipherAll.set(out.subarray(rOff, rOff + rLen), p);
              p += rLen;
            }
            const plainAll = new Uint8Array(
              await crypto.subtle.decrypt(
                { name: 'AES-CTR', counter: entry.iv as BufferSource, length: 64 },
                cryptoKey,
                cipherAll as BufferSource,
              ),
            );
            p = 0;
            for (const [rOff, rLen] of ranges) {
              out.set(plainAll.subarray(p, p + rLen), rOff);
              p += rLen;
            }
          }
        }
        cursor += sampleSize;
      }
    }
  }
  return stripMoofEncryptionBoxes(out);
}

function writeI32(b: Uint8Array, o: number, val: number): void {
  b[o] = (val >>> 24) & 0xff;
  b[o + 1] = (val >>> 16) & 0xff;
  b[o + 2] = (val >>> 8) & 0xff;
  b[o + 3] = val & 0xff;
}

/**
 * Strip `sidx` and `moof -> traf -> (saiz | saio | senc)` from decrypted segments
 * and shrink `trun.data_offset` accordingly so MSE & VLC treat the fMP4 as pure unencrypted media.
 */
function stripMoofEncryptionBoxes(b: Uint8Array): Uint8Array {
  const topBoxes = iterBoxes(b, 0, b.length);
  const parts: Uint8Array[] = [];

  for (const top of topBoxes) {
    if (top.type === 'sidx') continue; // sidx referenced_size assumed old moof size
    if (top.type !== 'moof') {
      parts.push(b.subarray(top.start, top.end));
      continue;
    }

    const oldMoofSize = top.end - top.start;
    const moofChildren: Uint8Array[] = [];
    for (const mb of iterBoxes(b, top.payload, top.end)) {
      if (mb.type !== 'traf') {
        moofChildren.push(b.subarray(mb.start, mb.end));
        continue;
      }
      const trafChildren: Uint8Array[] = [];
      for (const tb of iterBoxes(b, mb.payload, mb.end)) {
        if (tb.type === 'saiz' || tb.type === 'saio' || tb.type === 'senc') continue;
        trafChildren.push(b.subarray(tb.start, tb.end));
      }
      moofChildren.push(packBox('traf', concatBytes(trafChildren)));
    }

    const cleanMoof = packBox('moof', concatBytes(moofChildren));
    const removed = oldMoofSize - cleanMoof.length;
    if (removed > 0) {
      // Shift every trun.data_offset inside cleanMoof earlier by `removed`
      const mBoxes = iterBoxes(cleanMoof, 8, cleanMoof.length);
      for (const mb of mBoxes) {
        if (mb.type !== 'traf') continue;
        for (const tb of iterBoxes(cleanMoof, mb.payload, mb.end)) {
          if (tb.type !== 'trun') continue;
          const flags = readU32(cleanMoof, tb.payload) & 0x00ffffff;
          if (flags & 0x01) {
            const u = readU32(cleanMoof, tb.payload + 8);
            const curOff = u >= 0x80000000 ? u - 0x100000000 : u;
            writeI32(cleanMoof, tb.payload + 8, curOff - removed);
          }
        }
      }
    }
    parts.push(cleanMoof);
  }
  return concatBytes(parts);
}
