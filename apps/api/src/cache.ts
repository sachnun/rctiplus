import { Context, Effect, Layer } from "effect";

export type CacheEntry = { value: unknown; at: number; sizeBytes: number };

export type CacheSnapshot<T> = {
  readonly value: T;
  readonly stale: boolean;
  readonly ageMs: number;
};

const L1_CAP_BYTES = 96 * 1024 * 1024;
const L2_MAX_BYTES = 4 * 1024 * 1024;

function estimateBytes(value: unknown): number {
  if (value instanceof Uint8Array) return value.byteLength + 64;
  if (typeof value === "string") return value.length + 64;
  if (value === null || typeof value !== "object") return 64;
  let total = 256;
  for (const field of Object.values(value as Record<string, unknown>)) {
    if (field instanceof Uint8Array) total += field.byteLength;
    else if (typeof field === "string") total += field.length;
    else if (field !== null && typeof field === "object") total += 1024;
    else total += 64;
  }
  return total;
}

function createL1(): {
  get(key: string): CacheEntry | undefined;
  set(key: string, entry: CacheEntry): void;
  delete(key: string): boolean;
} {
  const map = new Map<string, CacheEntry>();
  let bytes = 0;

  return {
    get(key) {
      const entry = map.get(key);
      if (entry === undefined) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    set(key, entry) {
      const previous = map.get(key);
      if (previous !== undefined) {
        bytes -= previous.sizeBytes;
        map.delete(key);
      }
      const sizeBytes = estimateBytes(entry.value);
      bytes += sizeBytes;
      map.set(key, { value: entry.value, at: entry.at, sizeBytes });
      while (bytes > L1_CAP_BYTES && map.size > 0) {
        const oldest = map.entries().next();
        if (oldest.done) break;
        bytes -= oldest.value[1].sizeBytes;
        map.delete(oldest.value[0]);
      }
    },
    delete(key) {
      const previous = map.get(key);
      if (previous === undefined) return false;
      bytes -= previous.sizeBytes;
      return map.delete(key);
    },
  };
}

export class Cache extends Context.Service<
  Cache,
  {
    get<T>(key: string, ttlMs: number): Effect.Effect<T | undefined>;
    getWithStale<T>(key: string, ttlMs: number): Effect.Effect<CacheSnapshot<T> | undefined>;
    set(key: string, value: unknown): Effect.Effect<void>;
    delete(key: string): Effect.Effect<void>;
    getWithStaleP<T>(key: string, ttlMs: number): Promise<CacheSnapshot<T> | undefined>;
    setP(key: string, value: unknown): Promise<void>;
    once<T>(key: string, run: () => Promise<T>): Promise<T>;
  }>()("rctiplus/Cache") {
  static readonly layer = Layer.sync(
    Cache,
    () => {
      const l1 = createL1();
      const inflight = new Map<string, Promise<unknown>>();

      type CacheStorageLike = {
        default?: {
          match(key: string): Promise<Response | undefined>;
          put(key: string, response: Response): Promise<void>;
          delete(key: string): Promise<boolean>;
        };
      };
      const l2 =
        typeof caches === "undefined"
          ? undefined
          : (caches as unknown as CacheStorageLike).default;
      const l2Available = typeof l2?.match === "function";

      const l2Url = (key: string): string =>
        `https://rctiplus-cache.internal/${encodeURIComponent(key)}`;

      const toBase64 = (bytes: Uint8Array): string => {
        let binary = "";
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      };

      const fromBase64 = (text: string): Uint8Array => {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
      };

      const revive = (_key: string, value: unknown): unknown => {
        if (value === null || typeof value !== "object") return value;
        const bin = (value as Record<string, unknown>).__bin__;
        if (typeof bin === "string") return fromBase64(bin);
        return value;
      };

      const l2Read = async (key: string): Promise<CacheEntry | undefined> => {
        if (!l2Available || !l2) return undefined;
        const hit = await l2.match(l2Url(key)).catch(() => undefined);
        if (!hit) return undefined;
        const text = await hit.text().catch(() => "");
        try {
          const parsed = JSON.parse(text, revive) as { at?: number; value?: unknown };
          if (typeof parsed.at !== "number") return undefined;
          return { value: parsed.value, at: parsed.at, sizeBytes: estimateBytes(parsed.value) };
        } catch {
          return undefined;
        }
      };

      const l2Write = async (key: string, entry: CacheEntry): Promise<void> => {
        if (!l2Available || !l2) return;
        if (entry.sizeBytes > L2_MAX_BYTES) return;
        try {
          const body = JSON.stringify({ at: entry.at, value: entry.value }, (_k, v) => {
            if (v instanceof Uint8Array) return { __bin__: toBase64(v) };
            return v;
          });
          await l2.put(
            l2Url(key),
            new Response(body, {
              headers: {
                "content-type": "application/json",
                "cache-control": "public, max-age=86400",
              },
            })
          );
        } catch {
          return undefined;
        }
      };

      const l2Delete = async (key: string): Promise<void> => {
        if (!l2Available || !l2) return;
        try {
          await l2.delete(l2Url(key));
        } catch {
          return undefined;
        }
      };

      const getWithStaleP = <T>(key: string, ttlMs: number): Promise<CacheSnapshot<T> | undefined> => {
        const local = l1.get(key);
        if (local) {
          const ageMs = Date.now() - local.at;
          return Promise.resolve({ value: local.value as T, stale: ageMs >= ttlMs, ageMs });
        }
        return l2Read(key).then((entry) => {
          if (!entry) return undefined;
          l1.set(key, entry);
          const ageMs = Date.now() - entry.at;
          return { value: entry.value as T, stale: ageMs >= ttlMs, ageMs };
        });
      };

      const setP = async (key: string, value: unknown): Promise<void> => {
        const entry: CacheEntry = { value, at: Date.now(), sizeBytes: estimateBytes(value) };
        l1.set(key, entry);
        await l2Write(key, entry);
      };

      const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
        const existing = inflight.get(key) as Promise<T> | undefined;
        if (existing) return existing;
        const promise = run().finally(() => inflight.delete(key));
        inflight.set(key, promise);
        return promise;
      };

      const swallow = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<A | undefined> =>
        Effect.orElseSucceed(effect, () => undefined);

      const getWithStale = Effect.fnUntraced(function* <T>(key: string, ttlMs: number) {
        return yield* swallow(
          Effect.tryPromise({ try: () => getWithStaleP<T>(key, ttlMs), catch: () => undefined })
        );
      });

      const get = Effect.fnUntraced(function* <T>(key: string, ttlMs: number) {
        const snap = yield* getWithStale<T>(key, ttlMs);
        return snap && !snap.stale ? snap.value : undefined;
      });

      const set = Effect.fnUntraced(function* (key: string, value: unknown) {
        yield* swallow(Effect.tryPromise({ try: () => setP(key, value), catch: () => undefined }));
      });

      const remove = Effect.fnUntraced(function* (key: string) {
        l1.delete(key);
        yield* swallow(Effect.tryPromise({ try: () => l2Delete(key), catch: () => undefined }));
      });

      return Cache.of({
        get,
        getWithStale,
        set,
        delete: remove,
        getWithStaleP,
        setP,
        once,
      });
    }
  );
}
