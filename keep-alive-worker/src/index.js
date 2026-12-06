const PING_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 2_000;

/**
 * Sleep helper for transient retry backoff.
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Safely parse /health JSON body without throwing on non-JSON responses.
 * @param {string} bodyText
 */
function parseHealthPayload(bodyText) {
  try {
    return JSON.parse(bodyText);
  } catch {
    return null;
  }
}

/**
 * Send a keep-alive health check to the target URL with timeout and single retry.
 * Validates both HTTP status and deep Supabase connectivity in /health JSON.
 * Always reads the response body to avoid leaked connections.
 * @param {string} targetUrl
 */
async function pingWithRetry(targetUrl) {
  const maxAttempts = 2;
  let lastReason = "unknown";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: {
          "User-Agent": "SpotifyMCP-Cloudflare-KeepAlive/1.1",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });

      const bodyText = await response.text();
      const durationMs = Date.now() - startedAt;
      const payload = parseHealthPayload(bodyText);

      if (response.ok && payload?.supabase === "connected") {
        console.log(
          JSON.stringify({
            event: "keepalive_ok",
            attempt,
            status: response.status,
            durationMs,
            uptime: payload.uptime ?? null,
            supabase: payload.supabase,
          })
        );
        return { ok: true, status: response.status, durationMs };
      }

      if (response.ok) {
        lastReason = `supabase_degraded:${payload?.supabase || "invalid_json"}`;
        console.error(
          JSON.stringify({
            event: "keepalive_degraded",
            attempt,
            status: response.status,
            durationMs,
            supabase: payload?.supabase || null,
            body: bodyText.slice(0, 256),
          })
        );
      } else {
        lastReason = `http_${response.status}`;
        console.error(
          JSON.stringify({
            event: "keepalive_http_error",
            attempt,
            status: response.status,
            durationMs,
            body: bodyText.slice(0, 256),
          })
        );
      }

      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      lastReason = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          event: "keepalive_exception",
          attempt,
          durationMs,
          error: lastReason,
        })
      );

      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  return { ok: false, reason: lastReason };
}

export default {
  async scheduled(controller, env, ctx) {
    const targetUrl = env.TARGET_URL || "https://spotify-mcp-si6r.onrender.com/health";
    ctx.waitUntil(
      (async () => {
        const result = await pingWithRetry(targetUrl);
        console.log(
          JSON.stringify({
            event: "cron_completed",
            cron: controller.cron,
            scheduledTime: new Date(controller.scheduledTime).toISOString(),
            ok: result.ok,
            reason: result.reason || null,
          })
        );

        // Throw on final failure so Cloudflare Cron metrics record an accurate error state
        if (!result.ok) {
          throw new Error(`Keep-alive failed after retries: ${result.reason}`);
        }
      })()
    );
  },

  async fetch(request) {
    const url = new URL(request.url);
    return new Response(
      JSON.stringify({
        service: "spotify-mcp-keepalive",
        status: "active",
        path: url.pathname,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  },
};
