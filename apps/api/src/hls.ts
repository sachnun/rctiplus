import { Context, Effect, Layer } from "effect";
import { background } from "./background.js";
import { CONFIG, type ChannelSlug } from "./config.js";
import { Cache } from "./cache.js";
import { ProxyError } from "./errors.js";
import { RctiApi } from "./rctiplus.js";
import { liveUrl } from "./urls.js";

export type ProxiedBody = {
  body: string | Uint8Array | ReadableStream<Uint8Array> | null;
  headers: Record<string, string>;
  status?: number;
};

export type QualityFilter =
  | { readonly mode: "best" }
  | { readonly mode: "max-height"; readonly height: number };

type Variant = { inf: string; url: string; height: number };

export function parseVariants(body: string): Variant[] {
  const lines = body.split("\n");
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const inf = (lines[i] ?? "").trim();
    if (!inf.startsWith("#EXT-X-STREAM-INF:")) continue;
    const url = (lines[i + 1] ?? "").trim();
    if (!url || url.startsWith("#")) continue;
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(inf);
    variants.push({ inf, url, height: res ? Number(res[2]) : 0 });
  }
  return variants;
}

export function dedupeMaster(body: string): string {
  const lines = body.split("\n");
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const inf = (lines[i] ?? "").trim();
    if (!inf.startsWith("#EXT-X-STREAM-INF:")) {
      out.push(lines[i] ?? "");
      continue;
    }
    const url = (lines[i + 1] ?? "").trim();
    if (!url || url.startsWith("#")) {
      out.push(lines[i] ?? "");
      continue;
    }
    const res = /RESOLUTION=(\d+x\d+)/.exec(inf)?.[1] ?? "";
    const bandwidth = /BANDWIDTH=(\d+)/.exec(inf)?.[1] ?? "";
    const key = `${res}|${bandwidth}`;
    i += 1;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lines[i - 1] ?? "", lines[i] ?? "");
  }
  return out.join("\n");
}

export function filterMaster(body: string, filter: QualityFilter): string {
  const variants = parseVariants(body);
  if (variants.length === 0) return body;
  const pool =
    filter.mode === "best" ? variants : variants.filter((v) => v.height <= filter.height);
  if (pool.length === 0) return body;
  const keep = pool.reduce((a, b) => (b.height > a.height ? b : a));
  return ["#EXTM3U", "#EXT-X-VERSION:3", keep.inf, keep.url].join("\n");
}

export type AssetRequest = {
  range?: string | null;
  ifNoneMatch?: string | null;
  ifModifiedSince?: string | null;
};

type PlaylistData = {
  body: string;
  lastModified?: string;
  etag?: string;
  cacheControl?: string;
  expires?: string;
};

const ASSET_EXTENSIONS = ["ts", "m4s", "mp4", "m4a", "aac", "key", "m3u8"] as const;

export function assetPath(target: string): string {
  let suffix = "";
  try {
    const path = new URL(target).pathname;
    const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
    if (ext && (ASSET_EXTENSIONS as readonly string[]).includes(ext)) suffix = `.${ext}`;
  } catch {
    suffix = "";
  }
  return `/h/${b64(target)}${suffix}`;
}

export function assetTarget(encoded: string): string {
  return unb64(encoded.replace(/\.(?:ts|m4s|mp4|m4a|aac|key|m3u8)$/i, ""));
}

export function b64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64(input: string): string {
  const binary = atob(input.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function parseRange(header: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || size === 0) return null;
  const [, a, b] = match;
  let start: number;
  let end: number;
  if (a === "") {
    const suffix = Number(b);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Number(b);
    if (!Number.isFinite(start) || start < 0 || start >= size) return null;
    if (!Number.isFinite(end) || end < start) return null;
    end = Math.min(end, size - 1);
  }
  return [start, end];
}

export function looksLikePlaylist(buffer: Uint8Array): boolean {
  const head = buffer.subarray(0, 7);
  if (head.length < 7) return false;
  return (
    head[0] === 0x23 &&
    head[1] === 0x45 &&
    head[2] === 0x58 &&
    head[3] === 0x54 &&
    head[4] === 0x4d &&
    head[5] === 0x33 &&
    head[6] === 0x55
  );
}

export function isNotModified(
  cond: AssetRequest,
  data: Pick<PlaylistData, "etag" | "lastModified">
): boolean {
  const inm = cond.ifNoneMatch;
  if (inm && data.etag) {
    if (inm === "*") return true;
    return inm.split(",").map((t) => t.trim()).includes(data.etag);
  }
  const ims = cond.ifModifiedSince;
  if (ims && data.lastModified) {
    const t = Date.parse(ims);
    const lm = Date.parse(data.lastModified);
    if (Number.isFinite(t) && Number.isFinite(lm)) {
      return Math.floor(t / 1000) >= Math.floor(lm / 1000);
    }
  }
  return false;
}

export function channelForHost(hostname: string): ChannelSlug | null {
  const hit = CONFIG.cdnChannelHosts.find(([host]) => hostname.startsWith(host));
  return hit ? hit[1] : null;
}

export function channelForUrl(url: string): ChannelSlug | null {
  try {
    const parsed = new URL(url);
    const fromHost = channelForHost(parsed.hostname);
    if (fromHost) return fromHost;
    const fromPath = CONFIG.livePathRe.exec(parsed.pathname)?.[1];
    if (!fromPath) return null;
    const id = CONFIG.channels[fromPath as ChannelSlug];
    return id === undefined ? null : (fromPath as ChannelSlug);
  } catch {
    return null;
  }
}

export function hasSignedToken(url: string): boolean {
  try {
    const parsed = new URL(url);
    return CONFIG.tokenQueryKeys.some((key) => parsed.searchParams.has(key));
  } catch {
    return false;
  }
}

export class CdnProxy extends Context.Service<
  CdnProxy,
  {
    rewritePlaylist(body: string, baseUrl: string): string;
    serveMaster(
      url: string,
      opts?: { filter?: QualityFilter } & AssetRequest
    ): Effect.Effect<ProxiedBody, ProxyError>;
    handleAsset(url: string, opts?: AssetRequest): Effect.Effect<ProxiedBody, ProxyError>;
    selfHeal(url: string): Effect.Effect<string | null>;
  }
>()("rctiplus/CdnProxy") {
  static readonly layer = Layer.effect(
    CdnProxy,
    Effect.gen(function* () {
      const cache = yield* Cache;
      const api = yield* RctiApi;

      const cdnFetchRaw = (url: string): Promise<Response> =>
        fetch(url, {
          headers: {
            Referer: CONFIG.referer,
            Origin: CONFIG.origin,
            "User-Agent": CONFIG.userAgent,
            Accept: "*/*",
          },
          redirect: "follow",
          signal: AbortSignal.timeout(CONFIG.timeouts.cdn),
        });

      const asProxyError = (error: unknown): ProxyError =>
        error instanceof ProxyError ? error : ProxyError.from("CDN unreachable");

      const rewritePlaylist = (body: string, baseUrl: string): string =>
        body
          .split("\n")
          .map((line) => {
            const trimmed = line.trim();
            if (trimmed === "" || trimmed.startsWith("#")) return line;
            return assetPath(new URL(trimmed, baseUrl).toString());
          })
          .join("\n");

      const playlistHeaders = (data: PlaylistData): Record<string, string> => {
        const headers: Record<string, string> = {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": data.cacheControl ?? "no-cache, max-age=1",
          "Access-Control-Allow-Origin": "*",
        };
        if (data.lastModified) headers["Last-Modified"] = data.lastModified;
        if (data.etag) headers["ETag"] = data.etag;
        if (data.expires) headers["Expires"] = data.expires;
        return headers;
      };

      const readPlaylist = (res: Response, body: string): PlaylistData => ({
        body,
        lastModified: res.headers.get("last-modified") ?? undefined,
        etag: res.headers.get("etag") ?? undefined,
        cacheControl: res.headers.get("cache-control") ?? undefined,
        expires: res.headers.get("expires") ?? undefined,
      });

      const MAX_STALE_FACTOR = 12;

      const loadPlaylistFresh = (url: string): Promise<PlaylistData> =>
        (async () => {
          const res = await cdnFetchRaw(url);
          if (!res.ok) throw ProxyError.from(`CDN ${res.status}`, res.status);
          const body = await res.text().catch(() => {
            throw ProxyError.from("CDN body unreadable");
          });
          if (!body.startsWith("#EXTM3U")) throw ProxyError.from("not an HLS playlist");
          const data = readPlaylist(res, body);
          await cache.setP(`cdn:${url}`, data);
          return data;
        })();

      const loadPlaylist = (url: string, ttlMs: number): Effect.Effect<PlaylistData, ProxyError> =>
        Effect.tryPromise({
          try: async () => {
            const snap = await cache.getWithStaleP<PlaylistData>(`cdn:${url}`, ttlMs);
            if (snap && !snap.stale) return snap.value;
            const refresh = () => cache.once(`fresh:${url}`, () => loadPlaylistFresh(url));
            if (snap && snap.ageMs <= ttlMs * MAX_STALE_FACTOR) {
              background(refresh().catch(() => undefined));
              return snap.value;
            }
            return refresh();
          },
          catch: asProxyError,
        });

      const servePlaylist = (data: PlaylistData, url: string, opts: AssetRequest): ProxiedBody => {
        const headers = playlistHeaders(data);
        if (isNotModified(opts, data)) return { body: null, headers, status: 304 };
        return { body: rewritePlaylist(data.body, url), headers };
      };

      const serveMaster = Effect.fnUntraced(function* (
        url: string,
        opts: { filter?: QualityFilter } & AssetRequest = {}
      ) {
        const data = yield* loadPlaylist(url, CONFIG.ttl.live);
        const headers = playlistHeaders(data);
        if (isNotModified(opts, data)) return { body: null, headers, status: 304 };

        const master = dedupeMaster(data.body);
        const body = opts.filter ? filterMaster(master, opts.filter) : master;
        return { body: rewritePlaylist(body, url), headers } satisfies ProxiedBody;
      });

      const serveRange = (
        buf: Uint8Array,
        base: Record<string, string>,
        range?: string | null
      ): ProxiedBody => {
        const parsed = range ? parseRange(range, buf.length) : null;
        if (parsed) {
          const [start, end] = parsed;
          return {
            body: buf.subarray(start, end + 1),
            headers: {
              ...base,
              "Content-Length": String(end - start + 1),
              "Content-Range": `bytes ${start}-${end}/${buf.length}`,
            },
            status: 206,
          };
        }
        return { body: buf, headers: { ...base, "Content-Length": String(buf.length) } };
      };

      const SEGMENT_CACHE_CAP = 8 * 1024 * 1024;

      type SegmentData = { body: Uint8Array; contentType: string };

      const isPlaylistUrl = (url: string): boolean => {
        try {
          return /\.m3u8$/i.test(new URL(url).pathname);
        } catch {
          return false;
        }
      };

      type AssetData =
        | { kind: "playlist"; data: PlaylistData }
        | { kind: "segment"; data: SegmentData };

      const loadAsset = (url: string): Promise<AssetData> =>
        cache.once(`segfresh:${url}`, async (): Promise<AssetData> => {
          const snap = await cache.getWithStaleP<SegmentData>(`seg:${url}`, CONFIG.ttl.segment);
          if (snap) return { kind: "segment", data: snap.value };

          const res = await cdnFetchRaw(url);
          if (!res.ok) throw ProxyError.from(`CDN ${res.status}`, res.status);
          const buffer = new Uint8Array(await res.arrayBuffer());
          if (!buffer.length) throw ProxyError.from("empty upstream body");
          if (looksLikePlaylist(buffer)) {
            const text = new TextDecoder().decode(buffer);
            const data = readPlaylist(res, text);
            await cache.setP(`cdn:${url}`, data);
            return { kind: "playlist", data };
          }
          const data: SegmentData = {
            body: buffer,
            contentType: res.headers.get("content-type") || "application/octet-stream",
          };
          if (buffer.length <= SEGMENT_CACHE_CAP) await cache.setP(`seg:${url}`, data);
          return { kind: "segment", data };
        });

      const handleAsset = Effect.fnUntraced(function* (
        url: string,
        opts: AssetRequest = {}
      ) {
        if (isPlaylistUrl(url)) {
          const data = yield* loadPlaylist(url, CONFIG.ttl.playlist);
          return servePlaylist(data, url, opts);
        }

        const loaded = yield* Effect.tryPromise({
          try: () => loadAsset(url),
          catch: asProxyError,
        });
        if (loaded.kind === "playlist") return servePlaylist(loaded.data, url, opts);
        const segment = loaded.data;
        const baseHeaders: Record<string, string> = {
          "Content-Type": segment.contentType,
          "Cache-Control": "public, max-age=31536000, immutable",
          "Access-Control-Allow-Origin": "*",
          "Accept-Ranges": "bytes",
        };
        return serveRange(segment.body, baseHeaders, opts.range);
      });

      const selfHeal = Effect.fnUntraced(function* (url: string) {
        if (!/\.m3u8/i.test(url) || !hasSignedToken(url)) return null;
        const channel = channelForUrl(url);
        if (!channel) return null;
        yield* api.invalidateLive(CONFIG.channels[channel]);
        return liveUrl(channel);
      });

      return CdnProxy.of({ rewritePlaylist, serveMaster, handleAsset, selfHeal });
    })
  );
}
