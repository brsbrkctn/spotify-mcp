const PING_TIMEOUT_MS = 28_000;
const RETRY_DELAY_MS = 2_000;

/**
 * Sleep helper for transient retry backoff.
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Send a keep-alive health check to the target URL with timeout and single retry.
 * Always reads or cancels the response body to avoid leaked connections.
 * @param {string} targetUrl
 */
async function pingWithRetry(targetUrl) {
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: {
          "User-Agent": "SpotifyMCP-Cloudflare-KeepAlive/1.0",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });

      const bodyText = await response.text();
      const durationMs = Date.now() - startedAt;

      if (response.ok) {
        console.log(
          JSON.stringify({
            event: "keepalive_ok",
            attempt,
            status: response.status,
            durationMs,
            body: bodyText.slice(0, 256),
          })
        );
        return { ok: true, status: response.status, durationMs };
      }

      console.error(
        JSON.stringify({
          event: "keepalive_http_error",
          attempt,
          status: response.status,
          durationMs,
          body: bodyText.slice(0, 256),
        })
      );

      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      console.error(
        JSON.stringify({
          event: "keepalive_exception",
          attempt,
          durationMs,
          error: err instanceof Error ? err.message : String(err),
        })
      );

      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  return { ok: false };
}

export default {
  async scheduled(controller, env, ctx) {
    const targetUrl = env.TARGET_URL || "https://spotify-mcp-si6r.onrender.com/health";
    ctx.waitUntil(
      pingWithRetry(targetUrl).then((result) => {
        console.log(
          JSON.stringify({
            event: "cron_completed",
            cron: controller.cron,
            scheduledTime: new Date(controller.scheduledTime).toISOString(),
            ok: result.ok,
          })
        );
      })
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
