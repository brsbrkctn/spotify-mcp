# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.6.2] - 2026-12-06

### Fixed & Hardened
- **Upstream Request Timeouts (`index.js`)**: Configured a global 10s Axios default timeout alongside explicit 6s `/health` and 10s Spotify API timeouts to eliminate silent socket hangs.
- **Auth & Token Lifecycle Resilience (`index.js`)**: Added boot-load coalescing (`tokenLoadPromise`), concurrent token refresh locking (`refreshPromise`), `invalid_grant` token clearing, and clear `401` retry failure reporting.
- **SSE & Process Stability (`index.js`)**: Added `try/catch` guards to `/mcp` and `/messages`, `sessionId` validation on `POST /messages` (preserving Poke.ai unauthenticated POST compatibility), `res.on("close")` cleanup, 25s SSE heartbeat comments (`: keepalive`), graceful `SIGTERM`/`SIGINT` shutdown, and `unhandledRejection`/`uncaughtException` protection.
- **Deep Health & Worker Verification (`keep-alive-worker/`, `/health`)**: Added `?strict=true` (`503` on Supabase outage) and `hasSession` status to `/health`, sanitized error details, bumped Worker timeout to `30s` (62s total recovery window), and updated `spotify-mcp-keepalive` to inspect `supabase === "connected"` and surface Cron failures to Cloudflare observability.

## [1.6.1] - 2026-12-06

### Added & Fixed
- **Primary Cloudflare Workers Cron Keep-Alive (`keep-alive-worker/`)**: Deployed an autonomous Cloudflare Worker (`spotify-mcp-keepalive`) with a strict `*/10 * * * *` Cron Trigger, structured observability logging/tracing, 28s request timeout, and automatic retry on transient upstream errors. Unlike GitHub Actions `schedule` workflows (which are frequently delayed 7–18 hours under queue load) or cron-job.org (which auto-disables after consecutive transient HTTP errors), Cloudflare Cron Triggers run reliably every 10 minutes at the edge.

## [1.6.0] - 2026-11-22

### Added
- **Full-Spectrum OAuth Permissions**: Expanded Spotify OAuth scopes to include `ugc-image-upload`, `user-top-read`, `user-read-recently-played`, `user-follow-read`, `user-follow-modify`, `playlist-read-collaborative`, `user-read-private`, `user-read-email`, and `user-read-playback-position`.
- **Custom Playlist Cover Upload (`upload_playlist_cover`)**: Implemented tool to upload base64-encoded JPEG image covers to any playlist.
- **Top Tracks & Artists Analytics (`get_top_artists_and_tracks`)**: Implemented tool to query user's top tracks and artists over `short_term`, `medium_term`, and `long_term` periods.
- **Recently Played History (`get_recently_played`)**: Implemented tool to inspect the user's recently played track timeline.
- **Precise Track Seeking (`seek_to_position`)**: Added playback scrubbing tool supporting both `position_ms` and `position_seconds`.
- **Playlist Details Editor (`change_playlist_details`)**: Added ability to rename, change descriptions, and toggle public/collaborative status on existing playlists.
- **Artist & User Following (`follow_artists_or_users`, `unfollow_artists_or_users`, `get_followed_artists`)**: Added complete follow/unfollow and following list management tools.
- **Follow Status Checker (`check_user_follows`)**: Added verification tool for artists, users, and playlist followers.
- **User Profile Inspector (`get_user_profile`)**: Added endpoint tool to retrieve subscription type, email, country, and follower counts.
- **Documentation**: Comprehensive updates to `README.md` reflecting all 32 registered tools and expanded OAuth scopes.

## [1.5.7] - 2026-11-22

### Added
- **ugc-image-upload Scope**: Added `ugc-image-upload` to Spotify OAuth authorization scopes array, enabling custom playlist cover image upload via the Spotify Web API.

## [1.5.6] - 2026-11-21

### Fixed
- **Token Refresh in /debug Endpoint**: Updated `/debug` to call `await getValidToken()` instead of reading `userTokens.access_token` directly, ensuring automatic token refresh if the access token has expired.

## [1.5.5] - 2026-11-21

### Added
- **Secondary Keep-Alive Scheduled GitHub Action**: Added a GitHub Actions workflow (`.github/workflows/keep-alive.yml`) scheduled to ping the `/health` endpoint every 10 minutes. Serves as an automated failover monitor alongside cron-job.org to keep Render containers warm and prevent Supabase dormancy.

## [1.5.4] - 2026-11-03

### Security
- **Backend Service Role Key Support**: Added first-class support for `SUPABASE_SERVICE_ROLE_KEY` in environment variables. This allows the backend to access token persistence with Row Level Security (RLS) fully enabled on the `spotify_auth` table, closing public `anon` exposure and complying with Supabase security advisories.

## [1.5.3] - 2026-09-30

### Added
- **Health Check & Keep-Alive Endpoint**: Added an unauthenticated `/health` endpoint that returns server uptime and automatically pings Supabase (`spotify_auth` table). This allows automated cron pingers (such as cron-job.org) to keep the Render container warm (preventing cold start 502/timeouts) and prevent the Supabase database from going dormant/paused.

## [1.5.2] - 2026-08-18

### Security
- **Secured /debug Endpoint**: Added `authMiddleware` protection to the `/debug` endpoint to prevent unauthorized exposure of user profile details on public deployments.
- **Dynamic Playlist Debugging**: Replaced hardcoded test playlist ID in `/debug` with dynamic `playlist_id` query parameter parsing.

### Documentation
- **Updated README.md**: Added comprehensive list of all 22 available MCP tools and fully documented Supabase environment variables (`SUPABASE_URL`, `SUPABASE_ANON_KEY`).

## [1.5.1] - 2026-07-12

### Fixed
- **Response Size Optimization (Payload Reduction)**: Significantly optimized the returned track items JSON payload inside `get_playlist_tracks` (and simulated `/debug` loop) by stripping out heavy, unused metadata (like `album` images, `available_markets`, `external_ids`, and `popularity`). This reduces the response size for 186 tracks from 500KB to 20KB, preventing HTTP gateway truncation and LLM JSON parsing crashes (e.g. "Unexpected end of JSON input").

## [1.5.0] - 2026-07-12

### Fixed
- **Spotify API /items Response Schema Alignment**: Modified `get_playlist_tracks` to parse track details from the new `"item"` key instead of the legacy `"track"` key. In Spotify's February 2026 `/items` API response, playlist tracks are returned under the `"item"` key, which caused the strict validation filter to drop all tracks (returning 0 songs).
- **Backward Compatibility Map**: Added a mapping layer to duplicate track details under both the new `"item"` and legacy `"track"` keys inside the returned items array. This ensures full compatibility with older LLM clients that are hardcoded to look for the `"track"` key.

## [1.4.9] - 2026-07-12

### Added
- **Diagnostic /debug Simulator**: Updated `/debug` endpoint to simulate the `get_playlist_tracks` pagination and filtering logic, displaying active server version and direct API results to help isolate why the client receives 0 tracks.

## [1.4.8] - 2026-07-12

### Fixed
- **Robust Playlist Tracks Fetching**: Refactored `get_playlist_tracks` to always fetch all playlist tracks from index 0 up to 500, ignoring potential client-side parameters like `limit: null` or `offset: null` that were coerced by ChatGPT's Custom Action manager. This resolves the empty results (`items: [], total: 0`) bug and adds detailed server-side logs to trace pagination progress.

## [1.4.7] - 2026-07-12

### Added
- **Automatic Background Pagination & Strict Filtering**: Implemented a background loop inside the `get_playlist_tracks` tool to automatically fetch all playlist tracks (up to 500 items) in a single call, strictly filtering out tracks missing valid IDs or URIs (`item.track.id` and `item.track.uri`). This resolves client-side pagination index shifting and duplication issues (fetching 250+ records on a 186-track list).

## [1.4.6] - 2026-07-12

### Added
- **Null Track Filtering**: Filtered out invalid or deleted placeholder tracks (`item.track === null`) inside `get_playlist_tracks` output. This prevents ChatGPT/AI models from receiving broken playlist entries that lack Spotify URIs and cannot be deleted via the API, saving token context and avoiding duplicate delete errors.

## [1.4.5] - 2026-07-12

### Fixed
- **Spotify API DELETE items Payload Update**: Updated the request body payload key from `"tracks"` to `"items"` in `remove_from_playlist` (hitting `DELETE /playlists/{id}/items`). Under Spotify's February 2026 API changes, the request payload schema for deleting playlist items was updated to expect the `"items"` key, returning a 400 "No uris provided" error when the legacy `"tracks"` key was passed.

## [1.4.4] - 2026-07-12

### Added
- **Playlist Pagination Descriptions**: Added detailed parameter descriptions, minimums, maximums, and default values for `limit` and `offset` in the `get_playlist_tracks` tool schema. This guides AI models (like ChatGPT) to successfully paginate and read playlists with more than 100 tracks.

## [1.4.3] - 2026-07-12

### Fixed
- **Spotify API /items Endpoint Migration**: Updated playlist modification and retrieval endpoints from `/tracks` to `/items` (e.g. `POST /playlists/{id}/items`, `GET /playlists/{id}/items`, `DELETE /playlists/{id}/items`). Spotify's February 2026 API changes deprecated and removed the legacy `/tracks` paths for Development Mode apps, causing all playlist reads/writes to return 403 Forbidden.

## [1.4.2] - 2026-07-12

### Added
- **Diagnostic /debug Route**: Added a `/debug` endpoint to query active token scopes, logged-in user profile, and ownership of the target playlist, aiding in troubleshooting 403 Forbidden Spotify errors.

## [1.4.1] - 2026-07-12

### Fixed
- **Authentication Callback Logging**: Enhanced error logging and Redirect URI output inside the `/callback` route. This helps trace exact callback redirections and diagnose potential environment variable mismatches (like Render using Vercel's callback URL) or API errors.

## [1.4.0] - 2026-07-12

### Fixed
- **Refresh Token Preservation**: Modified `saveTokens()` to explicitly fall back to `userTokens.refresh_token` if the new token object doesn't include a `refresh_token` key. This prevents Spotify token refreshes (which omit the refresh_token in their responses) from overwriting the stored refresh token with `undefined` in the database, preserving long-term API authorization scopes.

## [1.3.9] - 2026-07-12

### Added
- **get_playlist_tracks Tool**: Added a new tool to fetch and list the tracks inside a specific playlist, allowing AI assistants to read playlist contents.

## [1.3.8] - 2026-07-12

### Fixed
- **POST /messages Stream Consumption (Hanging Connection)**: Fixed a bug where incoming requests to `/messages` hung indefinitely and caused connection timeouts in clients (like Poke.ai). Enforcing `express.json()` globally consumed the request stream before the MCP SDK could read it via `getRawBody()`. Resolved by passing the already parsed `req.body` as the third parameter to `transport.handlePostMessage()`, bypassing raw body stream reading.

## [1.3.7] - 2026-07-12

### Fixed
- **Reconnection State Reset**: Fixed a crash occurring when a client refreshed the connection or reconnected. The MCP `Server` instance threw an `Already connected to a transport` error and crashed because the previous transport was not closed, and the server's internal `_transport` reference was not cleared. Resolved by closing the previous transport and resetting `server._transport = undefined` when a new GET request is made to `/mcp`.

## [1.3.6] - 2026-07-12

### Changed
- **Endpoint Route Rename**: Renamed the `/sse` GET endpoint to `/mcp` to resolve compatibility issues with Poke.ai's routing layer. The MCP server can now be accessed via the `/mcp` route.

## [1.3.5] - 2026-07-12

### Fixed
- **SSE Handshake Crash (Headers Already Sent)**: Removed manual `res.flushHeaders()` and duplicate stream headers inside the `GET /sse` route. Calling `flushHeaders()` before `server.connect(transport)` sent response headers prematurely, causing Node.js to crash with an `ERR_HTTP_HEADERS_SENT` error when the MCP SDK attempted to invoke `writeHead()`. Keep-alive and Content-Type headers are now correctly managed by the SDK, while still custom-merging the `X-Accel-Buffering` configuration.

## [1.3.4] - 2026-07-12

### Fixed
- **POST /messages Authentication Bypass**: Removed `authMiddleware` from the `POST /messages` route. Enforcing auth on `/messages` caused connection failures for clients like Poke.ai because MCP clients send JSON-RPC payloads without propagating the initial SSE query parameters or custom headers. Security is still fully maintained as the route requires an active transport session initialized via the protected `GET /sse` endpoint.

## [1.3.3] - 2026-07-12

### Fixed
- **Startup Blocking (Cold Start)**: Made `loadTokens()` call non-blocking during server start, binding the Express server to `$PORT` immediately. This resolves Render's 502 Bad Gateway/cold start timeouts by satisfying the port-binding health check instantly.

## [1.3.2] - 2026-07-12

### Fixed
- **SSE Buffering on Reverse Proxies**: Added standard response streaming headers (`Cache-Control`, `Connection`, `X-Accel-Buffering`) and called `res.flushHeaders()` to prevent Vercel or Nginx from buffering the initial SSE handshake response, resolving 20s connection timeouts.

## [1.3.1] - 2026-07-12

### Fixed
- **Query Parameter Authentication**: Fixed connection failures for clients (like browser-based `EventSource`) that do not support setting custom headers during SSE handshake. Added support for passing the API Key via query parameters (`api_key`, `apiKey`, or `token`).

## [1.3.0] - 2026-07-12

### Added
- **Supabase Integration**: Added support for persisting Spotify OAuth credentials to a Supabase database. This solves the token expiration issue on ephemeral/diskless hosting platforms like Vercel.
- **Dynamic Dual-Storage (Fallback)**: The server automatically detects if `SUPABASE_URL` and `SUPABASE_ANON_KEY` environment variables are set. If present, it uses Supabase REST endpoints for state persistence. If absent, it transparently falls back to using the local `.spotify-tokens.json` file on disk.

## [1.2.0] - 2026-07-12

### Added
- **Stdio Transport**: Added support for standard input/output transport using `StdioServerTransport` from `@modelcontextprotocol/sdk`. Enabled by starting the server with `--stdio` or setting `TRANSPORT=stdio`.
- **Dual Transport Mode**: The server can now bind to `StdioServerTransport` for MCP clients while simultaneously running the Express HTTP server in the background to handle the Spotify OAuth callback flow.
- **Stdio-Safe Logging**: Introduced a custom logging system that redirects logs to `stderr` in stdio mode to prevent corruption of the stdout channel used by JSON-RPC.
- **Auto-Refresh and Request Retry**: Implemented automatic token refresh when tokens expire during active tool calls. If a request fails with a `401 Unauthorized` status, the server automatically attempts to refresh the access token and retries the request once before reporting an error.
- **No Active Device Interception**: Intercepts Spotify API errors when there is no active playback device and returns a user-friendly troubleshooting message.
- **Validation Constraints**: Added input validation constraints in `get_recommendations` (ensuring at least one seed is provided, and total seeds do not exceed Spotify's limit of 5).
- **Vercel Serverless Support**: Modified server initialization to export the Express app default and avoid `app.listen()` inside Vercel environment (`process.env.VERCEL`), allowing seamless deployment as Vercel Serverless Functions.

### Changed
- **`search` Tool Schema**: Improved type definitions with an enum of valid search types (`album`, `artist`, `playlist`, `track`, `show`, `episode`, `audiobook`) and documented parameters.
- **`get_recommendations` Tool Schema**: Documented seeds and maximum items to guide LLM calls.
- **Security Middleware**: Enhanced `authMiddleware` API key extraction to accept both `Bearer <key>` and raw `<key>` formats.

## [1.1.0]

### Added
- Security middleware with `API_KEY` verification.
- Graceful in-memory fallback for read-only environments.

## [1.0.0]

### Added
- Initial release of the Spotify Model Context Protocol server.
