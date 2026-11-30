import { Context, Effect, Layer } from "effect";
import { CONFIG } from "./config.js";

export class TokenManager extends Context.Service<
  TokenManager,
  {
    getHeadersP(): Promise<Record<string, string>>;
  }
>()("rctiplus/TokenManager") {
  static readonly layer = Layer.effect(
    TokenManager,
    Effect.sync(() => {
      let state = { token: CONFIG.fallbackToken, at: 0 };
      let inflight: Promise<string> | undefined;

      const loadFreshToken = async (): Promise<string> => {
        try {
          const res = await fetch(`${CONFIG.siteBase}/tv/rcti`, {
            headers: { "User-Agent": CONFIG.userAgent },
            signal: AbortSignal.timeout(CONFIG.timeouts.token),
          });
          const html = await res.text();
          const fresh = html.match(/visitorsToken\s*=\s*"([^"]+)"/)?.[1];
          if (fresh && fresh.length > 100) state = { token: fresh, at: Date.now() };
        } catch {
          state = { token: state.token, at: state.at };
        }
        return state.token;
      };

      const refresh = async (): Promise<string> => {
        if (Date.now() - state.at < CONFIG.ttl.token) return state.token;
        inflight ??= loadFreshToken().finally(() => {
          inflight = undefined;
        });
        return inflight;
      };

      const getHeadersP = async (): Promise<Record<string, string>> => ({
        Authorization: await refresh(),
        apikey: CONFIG.apiKey,
        Origin: CONFIG.origin,
        Referer: CONFIG.referer,
        "User-Agent": CONFIG.userAgent,
      });

      return TokenManager.of({ getHeadersP });
    })
  );
}
