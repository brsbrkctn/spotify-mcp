import express from "express";
import dotenv from "dotenv";
import axios from "axios";
import cors from "cors";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

dotenv.config();

// Prevent hung upstream requests (Spotify / Supabase) from blocking Node or keep-alive probes
axios.defaults.timeout = 10000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATH = path.join(__dirname, ".spotify-tokens.json");

const app = express();
app.use(cors());
app.use(express.json());

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI || "http://localhost:3000/callback";
const API_KEY = process.env.API_KEY;

// Supabase environment variables (supports service_role key for secure backend storage and anon key for fallback)
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

// Check if stdio mode is requested via command line argument or environment variable
const useStdio = process.argv.includes("--stdio") || process.env.TRANSPORT === "stdio";

/**
 * Custom Logger
 * In stdio mode, standard output (stdout) is reserved for MCP protocol JSON-RPC messages.
 * Any other output to stdout will break the connection, so we redirect logs to stderr.
 */
const log = (...args) => {
  if (useStdio) {
    console.error("[Spotify MCP]", ...args);
  } else {
    console.log("[Spotify MCP]", ...args);
  }
};

/**
 * Security Middleware
 * Validates requests if API_KEY is set in environment variables.
 * Supports both Bearer scheme and direct API key in Authorization header or x-api-key header.
 */
const authMiddleware = (req, res, next) => {
  if (!API_KEY) return next();

  const authHeader = req.headers["authorization"];
  const xApiKey = req.headers["x-api-key"];
  const queryApiKey = req.query.api_key || req.query.apiKey || req.query.token;
  const providedKey = xApiKey || queryApiKey || (authHeader ? (authHeader.startsWith("Bearer ") ? authHeader.substring(7) : authHeader) : null);

  if (providedKey === API_KEY) {
    next();
  } else {
    res.status(401).json({ error: "Unauthorized: Invalid or missing API Key" });
  }
};

// Global session state
let userTokens = {
  access_token: null,
  refresh_token: null,
  expires_at: null,
};
let tokenLoadPromise = null;
let refreshPromise = null;

/**
 * Loads tokens from Supabase or local disk if available.
 * Coalesces concurrent boot loads and fails gracefully in diskless/read-only environments.
 */
const loadTokens = async () => {
  if (tokenLoadPromise) return tokenLoadPromise;

  tokenLoadPromise = (async () => {
    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        log("[Auth] Connecting to Supabase to load tokens...");
        const response = await axios.get(`${SUPABASE_URL}/rest/v1/spotify_auth`, {
          params: { id: "eq.session" },
          timeout: 8000,
          headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
          },
        });

        if (response.data && response.data.length > 0) {
          const row = response.data[0];
          userTokens = {
            access_token: row.access_token,
            refresh_token: row.refresh_token,
            expires_at: row.expires_at ? Number(row.expires_at) : null,
          };
          log("[Auth] Tokens loaded from Supabase.");

          if (userTokens.refresh_token && (!userTokens.expires_at || Date.now() > userTokens.expires_at)) {
            try {
              await refreshAccessToken();
            } catch (refreshErr) {
              console.warn("[Auth] Initial token refresh failed, will retry on request:", refreshErr.message);
            }
          }
          return;
        } else {
          log("[Auth] No session found in Supabase. A new one will be created upon login.");
        }
      } catch (error) {
        console.warn("[Auth] Could not load tokens from Supabase, falling back to local file:", error.response?.data || error.message);
      }
    }

    // Local file fallback
    try {
      if (fs.existsSync(TOKEN_PATH)) {
        const data = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
        userTokens = data;
        log("[Auth] Tokens loaded from disk.");

        if (userTokens.refresh_token && (!userTokens.expires_at || Date.now() > userTokens.expires_at)) {
          try {
            await refreshAccessToken();
          } catch (refreshErr) {
            console.warn("[Auth] Initial token refresh failed, will retry on request:", refreshErr.message);
          }
        }
      }
    } catch (error) {
      console.warn("[Auth] Could not load tokens from disk:", error.message);
    }
  })().finally(() => {
    tokenLoadPromise = null;
  });

  return tokenLoadPromise;
};

/**
 * Persists tokens to Supabase or disk.
 * Handles read-only file systems without crashing.
 */
const saveTokens = async (tokens) => {
  userTokens = {
    ...userTokens,
    ...tokens,
    refresh_token: tokens.refresh_token || userTokens.refresh_token,
    expires_at: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : userTokens.expires_at,
  };

  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      log("[Auth] Saving tokens to Supabase...");
      await axios.post(
        `${SUPABASE_URL}/rest/v1/spotify_auth`,
        {
          id: "session",
          access_token: userTokens.access_token,
          refresh_token: userTokens.refresh_token,
          expires_at: userTokens.expires_at,
          updated_at: new Date().toISOString(),
        },
        {
          headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates", // Upsert behavior in PostgREST
          },
        }
      );
      log("[Auth] Session persisted to Supabase.");
      return;
    } catch (error) {
      console.warn("[Auth] Failed to persist session to Supabase, falling back to local file:", error.response?.data || error.message);
    }
  }
  
  // Local file fallback
  try {
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(userTokens, null, 2));
    log("[Auth] Session persisted to disk.");
  } catch (error) {
    console.warn("[Auth] Failed to persist session (expected in diskless environments):", error.message);
  }
};

/**
 * Refreshes the access token using the stored refresh token.
 * Coalesces concurrent refresh calls and clears revoked refresh tokens on invalid_grant.
 */
const refreshAccessToken = async () => {
  if (refreshPromise) return refreshPromise;

  if (!userTokens.refresh_token) {
    throw new Error("No refresh token available. Please log in first.");
  }

  refreshPromise = (async () => {
    try {
      const response = await axios.post(
        "https://accounts.spotify.com/api/token",
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: userTokens.refresh_token,
          client_id: SPOTIFY_CLIENT_ID,
          client_secret: SPOTIFY_CLIENT_SECRET,
        }),
        {
          timeout: 10000,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        }
      );

      await saveTokens(response.data);
      log("[Auth] Access token refreshed successfully.");
    } catch (error) {
      const errorData = error.response?.data || error.message;
      console.error("[Auth] Refresh failed:", errorData);
      if (typeof errorData === "object" && errorData?.error === "invalid_grant") {
        userTokens.refresh_token = null;
        throw new Error("Spotify refresh token expired or revoked (invalid_grant). Please re-authenticate via /login.");
      }
      throw new Error(typeof errorData === "object" ? JSON.stringify(errorData) : errorData);
    }
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
};

/**
 * Returns a valid access token, waiting for any in-flight load and refreshing if necessary.
 */
const getValidToken = async (forceRefresh = false) => {
  if (tokenLoadPromise) {
    await tokenLoadPromise.catch(() => {});
  }

  if (!userTokens.access_token) {
    await loadTokens().catch(() => {});
  }

  if (!userTokens.access_token) return null;

  // Refresh if forced or token expires in less than 1 minute
  if (forceRefresh || (userTokens.expires_at && Date.now() > userTokens.expires_at - 60000)) {
    try {
      await refreshAccessToken();
    } catch (error) {
      console.error("[Auth] Failed to get valid token:", error.message);
      if (forceRefresh) throw error;
    }
  }

  return userTokens.access_token;
};

const server = new Server(
  {
    name: "spotify-mcp",
    version: "1.6.2",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// MCP Tool Registration
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      { name: "get_current_track", description: "Get the currently playing track", inputSchema: { type: "object", properties: {} } },
      { name: "play_pause", description: "Toggle play/pause", inputSchema: { type: "object", properties: { action: { type: "string", enum: ["play", "pause"] } } } },
      { name: "set_volume", description: "Set volume (0-100)", inputSchema: { type: "object", properties: { volume_percent: { type: "integer", minimum: 0, maximum: 100 } }, required: ["volume_percent"] } },
      { name: "get_playback_state", description: "Get full playback status", inputSchema: { type: "object", properties: {} } },
      { name: "create_playlist", description: "Create a new playlist", inputSchema: { type: "object", properties: { name: { type: "string" }, description: { type: "string" }, public: { type: "boolean" } }, required: ["name"] } },
      { name: "add_to_playlist", description: "Add tracks to a playlist", inputSchema: { type: "object", properties: { playlistId: { type: "string" }, trackUris: { type: "array", items: { type: "string" } } }, required: ["playlistId", "trackUris"] } },
      { name: "get_user_playlists", description: "List user playlists", inputSchema: { type: "object", properties: { limit: { type: "integer" }, offset: { type: "integer" } } } },
      { 
        name: "get_playlist_tracks", 
        description: "Get all valid tracks/items from a playlist. Invalid, deleted, or null tracks are automatically filtered out on the server side. Pagination is handled automatically.", 
        inputSchema: { 
          type: "object", 
          properties: { 
            playlistId: { type: "string", description: "The Spotify ID of the playlist" }
          }, 
          required: ["playlistId"] 
        } 
      },
      { 
        name: "search", 
        description: "Search Spotify content", 
        inputSchema: { 
          type: "object", 
          properties: { 
            query: { type: "string", description: "Search query keywords" }, 
            type: { 
              type: "array", 
              items: { 
                type: "string", 
                enum: ["album", "artist", "playlist", "track", "show", "episode", "audiobook"] 
              },
              description: "Array of item types to search across"
            }, 
            limit: { type: "integer", minimum: 1, maximum: 50, default: 20 } 
          }, 
          required: ["query", "type"] 
        } 
      },
      { name: "skip_to_next", description: "Skip to next track", inputSchema: { type: "object", properties: {} } },
      { name: "skip_to_previous", description: "Skip to previous track", inputSchema: { type: "object", properties: {} } },
      { name: "remove_from_playlist", description: "Remove tracks from a playlist", inputSchema: { type: "object", properties: { playlistId: { type: "string" }, trackUris: { type: "array", items: { type: "string" } } }, required: ["playlistId", "trackUris"] } },
      { name: "get_liked_songs", description: "Get saved tracks", inputSchema: { type: "object", properties: { limit: { type: "integer" }, offset: { type: "integer" } } } },
      { name: "save_tracks", description: "Save tracks to library", inputSchema: { type: "object", properties: { trackUris: { type: "array", items: { type: "string" } } }, required: ["trackUris"] } },
      { name: "remove_saved_tracks", description: "Remove tracks from library", inputSchema: { type: "object", properties: { trackUris: { type: "array", items: { type: "string" } } }, required: ["trackUris"] } },
      { name: "get_available_devices", description: "List available devices", inputSchema: { type: "object", properties: {} } },
      { name: "transfer_playback", description: "Transfer playback to device", inputSchema: { type: "object", properties: { deviceId: { type: "string" }, play: { type: "boolean" } }, required: ["deviceId"] } },
      { 
        name: "get_recommendations", 
        description: "Get personalized track recommendations. At least one seed must be provided.", 
        inputSchema: { 
          type: "object", 
          properties: { 
            seed_artists: { type: "array", items: { type: "string" }, description: "Array of Spotify artist IDs (max 5 seeds total across all types)" }, 
            seed_genres: { type: "array", items: { type: "string" }, description: "Array of genre names (max 5 seeds total across all types)" }, 
            seed_tracks: { type: "array", items: { type: "string" }, description: "Array of Spotify track IDs (max 5 seeds total across all types)" }, 
            limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } 
          } 
        } 
      },
      { name: "set_shuffle_state", description: "Toggle shuffle", inputSchema: { type: "object", properties: { state: { type: "boolean" } }, required: ["state"] } },
      { name: "set_repeat_mode", description: "Set repeat mode", inputSchema: { type: "object", properties: { state: { type: "string", enum: ["track", "context", "off"] } }, required: ["state"] } },
      { name: "add_to_queue", description: "Add item to queue", inputSchema: { type: "object", properties: { uri: { type: "string" } }, required: ["uri"] } },
      { name: "get_queue", description: "Get current queue", inputSchema: { type: "object", properties: {} } },
      { 
        name: "seek_to_position", 
        description: "Seek to a specific position in the currently playing track", 
        inputSchema: { 
          type: "object", 
          properties: { 
            position_ms: { type: "integer", description: "Position in milliseconds" }, 
            position_seconds: { type: "number", description: "Position in seconds" }, 
            device_id: { type: "string", description: "Optional device ID" } 
          } 
        } 
      },
      { 
        name: "upload_playlist_cover", 
        description: "Upload a custom base64-encoded JPEG image as the playlist cover (max 256KB)", 
        inputSchema: { 
          type: "object", 
          properties: { 
            playlistId: { type: "string", description: "Spotify playlist ID" }, 
            imageBase64: { type: "string", description: "Base64 encoded JPEG image data" } 
          }, 
          required: ["playlistId", "imageBase64"] 
        } 
      },
      { 
        name: "change_playlist_details", 
        description: "Update playlist name, description, public/private visibility, or collaborative setting", 
        inputSchema: { 
          type: "object", 
          properties: { 
            playlistId: { type: "string", description: "Spotify playlist ID" }, 
            name: { type: "string", description: "New playlist name" }, 
            description: { type: "string", description: "New playlist description" }, 
            public: { type: "boolean", description: "Whether the playlist is public" }, 
            collaborative: { type: "boolean", description: "Whether the playlist is collaborative" } 
          }, 
          required: ["playlistId"] 
        } 
      },
      { 
        name: "get_top_artists_and_tracks", 
        description: "Get user's top artists or tracks over a specified time range (short_term: 4 weeks, medium_term: 6 months, long_term: years)", 
        inputSchema: { 
          type: "object", 
          properties: { 
            type: { type: "string", enum: ["artists", "tracks"], description: "Whether to fetch top artists or tracks" }, 
            time_range: { type: "string", enum: ["short_term", "medium_term", "long_term"], default: "medium_term" }, 
            limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, 
            offset: { type: "integer", default: 0 } 
          }, 
          required: ["type"] 
        } 
      },
      { 
        name: "get_recently_played", 
        description: "Get the current user's recently played tracks", 
        inputSchema: { 
          type: "object", 
          properties: { 
            limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, 
            before: { type: "integer", description: "Unix timestamp in ms to fetch items played before" }, 
            after: { type: "integer", description: "Unix timestamp in ms to fetch items played after" } 
          } 
        } 
      },
      { 
        name: "follow_artists_or_users", 
        description: "Follow one or more artists or users", 
        inputSchema: { 
          type: "object", 
          properties: { 
            type: { type: "string", enum: ["artist", "user"], default: "artist" }, 
            ids: { type: "array", items: { type: "string" }, description: "Array of Spotify IDs to follow" } 
          }, 
          required: ["ids"] 
        } 
      },
      { 
        name: "unfollow_artists_or_users", 
        description: "Unfollow one or more artists or users", 
        inputSchema: { 
          type: "object", 
          properties: { 
            type: { type: "string", enum: ["artist", "user"], default: "artist" }, 
            ids: { type: "array", items: { type: "string" }, description: "Array of Spotify IDs to unfollow" } 
          }, 
          required: ["ids"] 
        } 
      },
      { 
        name: "get_followed_artists", 
        description: "Get user's followed artists", 
        inputSchema: { 
          type: "object", 
          properties: { 
            limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, 
            after: { type: "string", description: "Cursor after which to fetch artists" } 
          } 
        } 
      },
      { 
        name: "check_user_follows", 
        description: "Check if the current user follows artists, users, or a playlist", 
        inputSchema: { 
          type: "object", 
          properties: { 
            type: { type: "string", enum: ["artist", "user", "playlist"], default: "artist" }, 
            id: { type: "string", description: "Playlist ID (when type is playlist)" }, 
            ids: { type: "array", items: { type: "string" }, description: "Array of artist or user IDs" } 
          }, 
          required: ["type"] 
        } 
      },
      { 
        name: "get_user_profile", 
        description: "Get the current authenticated user's profile details (ID, display name, email, subscription type, country, follower count)", 
        inputSchema: { type: "object", properties: {} } 
      },
    ],
  };
});

// Tool Execution logic
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  let accessToken = await getValidToken();

  if (!accessToken) {
    throw new Error(`Unauthorized: Please authenticate by visiting the login page first.`);
  }

  const executeRequest = async (token) => {
    const api = axios.create({
      baseURL: "https://api.spotify.com/v1",
      timeout: 10000,
      headers: { Authorization: `Bearer ${token}` },
    });

    switch (name) {
      case "get_current_track": {
        const current = await api.get("/me/player/currently-playing");
        return { content: [{ type: "text", text: JSON.stringify(current.data || "Nothing is currently playing.") }] };
      }
      case "play_pause":
        await api.put(`/me/player/${args.action === "pause" ? "pause" : "play"}`);
        return { content: [{ type: "text", text: `Playback ${args.action}ed.` }] };
      case "set_volume":
        await api.put(`/me/player/volume?volume_percent=${args.volume_percent}`);
        return { content: [{ type: "text", text: `Volume set to ${args.volume_percent}%.` }] };
      case "get_playback_state": {
        const state = await api.get("/me/player");
        return { content: [{ type: "text", text: JSON.stringify(state.data) }] };
      }
      case "create_playlist": {
        const user = await api.get("/me");
        const playlist = await api.post(`/users/${user.data.id}/playlists`, { name: args.name, description: args.description, public: args.public ?? true });
        return { content: [{ type: "text", text: `Playlist created: ${playlist.data.name} (ID: ${playlist.data.id})` }] };
      }
      case "add_to_playlist":
        await api.post(`/playlists/${args.playlistId}/items`, { uris: args.trackUris });
        return { content: [{ type: "text", text: "Tracks added to playlist." }] };
      case "get_user_playlists": {
        const playlists = await api.get("/me/playlists", { params: { limit: args.limit || 20, offset: args.offset || 0 } });
        return { content: [{ type: "text", text: JSON.stringify(playlists.data) }] };
      }
      case "get_playlist_tracks": {
        log(`[Tool] get_playlist_tracks called for playlist: ${args.playlistId}`);
        let allItems = [];
        let limit = 100;
        let offset = 0;
        let maxRequested = 500;
        let hasNext = true;

        while (hasNext) {
          log(`[Tool] Fetching playlist items page: offset=${offset}, limit=${limit}...`);
          const response = await api.get(`/playlists/${args.playlistId}/items`, {
            params: { limit, offset }
          });

          const pageItems = response.data.items || [];
          log(`[Tool] Fetched ${pageItems.length} items from Spotify.`);
          allItems.push(...pageItems);

          if (pageItems.length < limit || allItems.length >= maxRequested) {
            hasNext = false;
          } else {
            offset += limit;
          }
        }

        // Filter out null or incomplete track entries strictly (using item.item for /items endpoint)
        const validItems = allItems.filter(item => item && item.item && item.item.id && item.item.uri);
        const mappedItems = validItems.map(item => ({
          added_at: item.added_at,
          item: {
            id: item.item.id,
            name: item.item.name,
            uri: item.item.uri,
            type: item.item.type,
            artists: item.item.artists?.map(a => ({ name: a.name, id: a.id })) || []
          },
          track: {
            id: item.item.id,
            name: item.item.name,
            uri: item.item.uri,
            type: item.item.type,
            artists: item.item.artists?.map(a => ({ name: a.name, id: a.id })) || []
          }
        }));
        log(`[Tool] Filtering and payload simplification complete. Total fetched: ${allItems.length}, Valid/Simplified: ${mappedItems.length}`);
        
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ items: mappedItems, total: mappedItems.length })
          }]
        };
      }
      case "search": {
        const results = await api.get("/search", { params: { q: args.query, type: args.type.join(","), limit: args.limit || 20 } });
        return { content: [{ type: "text", text: JSON.stringify(results.data) }] };
      }
      case "skip_to_next":
        await api.post("/me/player/next");
        return { content: [{ type: "text", text: "Skipped to next." }] };
      case "skip_to_previous":
        await api.post("/me/player/previous");
        return { content: [{ type: "text", text: "Skipped to previous." }] };
      case "remove_from_playlist":
        await api.delete(`/playlists/${args.playlistId}/items`, { data: { items: args.trackUris.map(uri => ({ uri })) } });
        return { content: [{ type: "text", text: "Tracks removed from playlist." }] };
      case "get_liked_songs": {
        const liked = await api.get("/me/tracks", { params: { limit: args.limit || 20, offset: args.offset || 0 } });
        return { content: [{ type: "text", text: JSON.stringify(liked.data) }] };
      }
      case "save_tracks":
        await api.put("/me/tracks", { ids: args.trackUris.map(u => u.split(":").pop()) });
        return { content: [{ type: "text", text: "Tracks saved to Library." }] };
      case "remove_saved_tracks":
        await api.delete("/me/tracks", { data: { ids: args.trackUris.map(u => u.split(":").pop()) } });
        return { content: [{ type: "text", text: "Tracks removed from Library." }] };
      case "get_available_devices": {
        const devices = await api.get("/me/player/devices");
        return { content: [{ type: "text", text: JSON.stringify(devices.data) }] };
      }
      case "transfer_playback":
        await api.put("/me/player", { device_ids: [args.deviceId], play: args.play ?? true });
        return { content: [{ type: "text", text: "Playback transferred." }] };
      case "get_recommendations": {
        const seedCount = (args.seed_artists?.length || 0) + (args.seed_genres?.length || 0) + (args.seed_tracks?.length || 0);
        if (seedCount === 0) {
          throw new Error("You must provide at least one seed (seed_artists, seed_genres, or seed_tracks) for recommendations.");
        }
        if (seedCount > 5) {
          throw new Error("Spotify API allows a maximum of 5 seeds total across artists, genres, and tracks combined.");
        }
        const recs = await api.get("/recommendations", { params: { seed_artists: args.seed_artists?.join(","), seed_genres: args.seed_genres?.join(","), seed_tracks: args.seed_tracks?.join(","), limit: args.limit || 20 } });
        return { content: [{ type: "text", text: JSON.stringify(recs.data) }] };
      }
      case "set_shuffle_state":
        await api.put(`/me/player/shuffle?state=${args.state}`);
        return { content: [{ type: "text", text: `Shuffle ${args.state ? "on" : "off"}.` }] };
      case "set_repeat_mode":
        await api.put(`/me/player/repeat?state=${args.state}`);
        return { content: [{ type: "text", text: `Repeat mode: ${args.state}.` }] };
      case "add_to_queue":
        await api.post(`/me/player/queue?uri=${encodeURIComponent(args.uri)}`);
        return { content: [{ type: "text", text: "Item added to queue." }] };
      case "get_queue": {
        const queue = await api.get("/me/player/queue");
        return { content: [{ type: "text", text: JSON.stringify(queue.data) }] };
      }
      case "seek_to_position": {
        let ms = args.position_ms;
        if (ms === undefined && args.position_seconds !== undefined) {
          ms = Math.round(args.position_seconds * 1000);
        }
        if (ms === undefined) {
          throw new Error("Must provide either position_ms or position_seconds.");
        }
        await api.put(`/me/player/seek?position_ms=${ms}${args.device_id ? `&device_id=${args.device_id}` : ""}`);
        return { content: [{ type: "text", text: `Playback position seeked to ${ms}ms.` }] };
      }
      case "upload_playlist_cover": {
        const cleanBase64 = args.imageBase64.replace(/^data:image\/[a-z]+;base64,/, "").trim();
        await api.put(`/playlists/${args.playlistId}/images`, cleanBase64, {
          headers: { "Content-Type": "image/jpeg" }
        });
        return { content: [{ type: "text", text: `Cover image successfully uploaded for playlist ${args.playlistId}.` }] };
      }
      case "change_playlist_details": {
        const payload = {};
        if (args.name !== undefined) payload.name = args.name;
        if (args.description !== undefined) payload.description = args.description;
        if (args.public !== undefined) payload.public = args.public;
        if (args.collaborative !== undefined) payload.collaborative = args.collaborative;
        await api.put(`/playlists/${args.playlistId}`, payload);
        return { content: [{ type: "text", text: `Playlist details updated for ${args.playlistId}.` }] };
      }
      case "get_top_artists_and_tracks": {
        const topType = args.type === "artists" ? "artists" : "tracks";
        const top = await api.get(`/me/top/${topType}`, {
          params: {
            time_range: args.time_range || "medium_term",
            limit: args.limit || 20,
            offset: args.offset || 0
          }
        });
        return { content: [{ type: "text", text: JSON.stringify(top.data) }] };
      }
      case "get_recently_played": {
        const recent = await api.get("/me/player/recently-played", {
          params: {
            limit: args.limit || 20,
            before: args.before,
            after: args.after
          }
        });
        return { content: [{ type: "text", text: JSON.stringify(recent.data) }] };
      }
      case "follow_artists_or_users": {
        const type = args.type || "artist";
        await api.put(`/me/following?type=${type}&ids=${args.ids.join(",")}`);
        return { content: [{ type: "text", text: `Successfully followed ${args.ids.length} ${type}(s).` }] };
      }
      case "unfollow_artists_or_users": {
        const type = args.type || "artist";
        await api.delete(`/me/following?type=${type}&ids=${args.ids.join(",")}`);
        return { content: [{ type: "text", text: `Successfully unfollowed ${args.ids.length} ${type}(s).` }] };
      }
      case "get_followed_artists": {
        const followed = await api.get("/me/following", {
          params: { type: "artist", limit: args.limit || 20, after: args.after }
        });
        return { content: [{ type: "text", text: JSON.stringify(followed.data) }] };
      }
      case "check_user_follows": {
        if (args.type === "playlist") {
          const user = await api.get("/me");
          const follows = await api.get(`/playlists/${args.id}/followers/contains`, {
            params: { ids: user.data.id }
          });
          return { content: [{ type: "text", text: JSON.stringify({ follows_playlist: follows.data[0] }) }] };
        } else {
          const ids = args.ids || (args.id ? [args.id] : []);
          const follows = await api.get("/me/following/contains", {
            params: { type: args.type || "artist", ids: ids.join(",") }
          });
          return { content: [{ type: "text", text: JSON.stringify(follows.data) }] };
        }
      }
      case "get_user_profile": {
        const user = await api.get("/me");
        return { content: [{ type: "text", text: JSON.stringify(user.data) }] };
      }
      default:
        throw new Error(`Tool not found: ${name}`);
    }
  };

  try {
    return await executeRequest(accessToken);
  } catch (error) {
    // If it's a 401 Unauthorized, attempt force refresh and retry exactly once
    if (error.response?.status === 401 && userTokens.refresh_token) {
      log("[Auth] Received 401 Unauthorized. Attempting token refresh and retry...");
      try {
        accessToken = await getValidToken(true);
        if (accessToken) {
          return await executeRequest(accessToken);
        }
      } catch (retryError) {
        console.error("[Auth] Token refresh retry failed:", retryError.message);
        return {
          isError: true,
          content: [{ type: "text", text: `Spotify authentication failed: ${retryError.message}` }],
        };
      }
    }

    // Intercept playback command failures when no active device exists (status 404 or specific error body)
    const status = error.response?.status;
    const errorMsg = error.response?.data?.error?.message || "";
    const playbackCommandTools = ["play_pause", "set_volume", "skip_to_next", "skip_to_previous", "set_shuffle_state", "set_repeat_mode", "add_to_queue", "seek_to_position"];
    
    if (playbackCommandTools.includes(name) && (status === 404 || errorMsg.toLowerCase().includes("no active device") || errorMsg.toLowerCase().includes("restriction violated"))) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: "No active playback device found. Please open and start Spotify on one of your devices (phone, computer, smart speaker, etc.) and try again, or use the 'get_available_devices' and 'transfer_playback' tools to activate a device."
        }]
      };
    }

    return { 
      isError: true, 
      content: [{ type: "text", text: errorMsg || error.message }] 
    };
  }
});

// OAuth Flow
app.get("/login", (req, res) => {
  const scopes = [
    "ugc-image-upload",
    "user-read-currently-playing",
    "user-modify-playback-state",
    "user-read-playback-state",
    "playlist-modify-public",
    "playlist-modify-private",
    "playlist-read-private",
    "playlist-read-collaborative",
    "user-library-read",
    "user-library-modify",
    "user-top-read",
    "user-read-recently-played",
    "user-follow-read",
    "user-follow-modify",
    "user-read-private",
    "user-read-email",
    "user-read-playback-position"
  ].join(" ");
  res.redirect(`https://accounts.spotify.com/authorize?response_type=code&client_id=${SPOTIFY_CLIENT_ID}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}`);
});

app.get("/callback", async (req, res) => {
  try {
    log(`[Auth] Callback received. Exchanging code with Spotify (Redirect URI: ${REDIRECT_URI})...`);
    const response = await axios.post("https://accounts.spotify.com/api/token", new URLSearchParams({
      grant_type: "authorization_code",
      code: req.query.code,
      redirect_uri: REDIRECT_URI,
      client_id: SPOTIFY_CLIENT_ID,
      client_secret: SPOTIFY_CLIENT_SECRET,
    }), { headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    
    await saveTokens(response.data);
    res.send("<h1>Authenticated Successfully</h1><p>Your session has been saved. You can close this window now.</p>");
  } catch (error) {
    console.error("[Auth Callback Error]", error.response?.data || error.message);
    res.status(500).send(`Authentication failed: ${error.response?.data?.error_description || error.message}`);
  }
});

/**
 * Health check & Keep-alive endpoint
 * Pings Supabase to prevent project pausing and keeps Render container warm.
 * Intentionally unauthenticated so it can be pinged by automated uptime monitors.
 */
app.get("/health", async (req, res) => {
  let supabaseStatus = "not_configured";
  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      await axios.get(`${SUPABASE_URL}/rest/v1/spotify_auth`, {
        params: { id: "eq.session", select: "id" },
        timeout: 6000,
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
        },
      });
      supabaseStatus = "connected";
    } catch (e) {
      console.error("[Health] Supabase ping error:", e.message);
      supabaseStatus = e.code ? `error: ${e.code}` : "error: unreachable";
    }
  }

  const strict = req.query.strict === "true";
  const statusCode = strict && supabaseStatus !== "connected" ? 503 : 200;

  res.status(statusCode).json({
    status: supabaseStatus === "connected" ? "ok" : "degraded",
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    supabase: supabaseStatus,
    hasSession: Boolean(userTokens.access_token || userTokens.refresh_token),
  });
});

app.get("/debug", authMiddleware, async (req, res) => {
  try {
    const accessToken = await getValidToken();
    if (!accessToken) {
      return res.status(401).send("No active token. Please login first by visiting /login");
    }

    const api = axios.create({
      baseURL: "https://api.spotify.com/v1",
      timeout: 10000,
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    // 1. Get user profile
    const me = await api.get("/me");
    
    // 2. Get playlist details if playlistId or playlist_id is provided in query
    const targetPlaylistId = req.query.playlist_id || req.query.playlistId;
    let playlistInfo = "No target playlist specified. Pass ?playlist_id=<id> in query to test a specific playlist.";
    let testFetch = "Pass ?playlist_id=<id> to simulate playlist fetching.";

    if (targetPlaylistId) {
      try {
        const playlist = await api.get(`/playlists/${targetPlaylistId}`);
        playlistInfo = {
          name: playlist.data.name,
          owner_id: playlist.data.owner.id,
          owner_display_name: playlist.data.owner.display_name,
          collaborative: playlist.data.collaborative,
          public: playlist.data.public
        };
      } catch (pe) {
        playlistInfo = `Error fetching playlist: ${pe.response?.data?.error?.message || pe.message}`;
      }

      // 3. Test pagination & filtering like get_playlist_tracks
      try {
        let allItems = [];
        let limit = 100;
        let offset = 0;
        let maxRequested = 500;
        let hasNext = true;

        while (hasNext) {
          const response = await api.get(`/playlists/${targetPlaylistId}/items`, {
            params: { limit, offset }
          });

          const pageItems = response.data.items || [];
          allItems.push(...pageItems);

          if (pageItems.length < limit || allItems.length >= maxRequested) {
            hasNext = false;
          } else {
            offset += limit;
          }
        }

        const validItems = allItems.filter(item => item && item.item && item.item.id && item.item.uri);
        const mappedItems = validItems.map(item => ({
          added_at: item.added_at,
          item: {
            id: item.item.id,
            name: item.item.name,
            uri: item.item.uri,
            type: item.item.type,
            artists: item.item.artists?.map(a => ({ name: a.name, id: a.id })) || []
          },
          track: {
            id: item.item.id,
            name: item.item.name,
            uri: item.item.uri,
            type: item.item.type,
            artists: item.item.artists?.map(a => ({ name: a.name, id: a.id })) || []
          }
        }));
        testFetch = {
          totalFetched: allItems.length,
          validCount: mappedItems.length,
          firstItemRaw: mappedItems[0],
          firstThreeTracks: mappedItems.slice(0, 3).map(item => ({
            name: item.track?.name,
            artist: item.track?.artists?.[0]?.name,
            uri: item.track?.uri
          }))
        };
      } catch (te) {
        testFetch = `Error during test fetch: ${te.response?.data?.error?.message || te.message}`;
      }
    }

    // 4. Get token scopes from Spotify response headers
    const scopes = me.headers["x-oauth-scopes"] || "unknown";

    res.json({
      serverVersion: "1.6.2",
      loggedInUser: {
        id: me.data.id,
        display_name: me.data.display_name,
        email: me.data.email,
        country: me.data.country
      },
      tokenScopes: scopes,
      targetPlaylist: playlistInfo,
      match: targetPlaylistId && playlistInfo.owner_id ? (me.data.id === playlistInfo.owner_id ? "MATCH (You own this playlist)" : "MISMATCH (You do NOT own this playlist!)") : "N/A",
      testFetch
    });
  } catch (err) {
    res.status(500).json({
      error: err.response?.data || err.message
    });
  }
});

// SSE Transport
let transport;
let sseHeartbeatTimer = null;

const clearSseHeartbeat = () => {
  if (sseHeartbeatTimer) {
    clearInterval(sseHeartbeatTimer);
    sseHeartbeatTimer = null;
  }
};

app.get("/mcp", authMiddleware, async (req, res) => {
  try {
    res.setHeader("X-Accel-Buffering", "no");

    clearSseHeartbeat();

    if (transport) {
      log("[SSE] Closing existing transport connection...");
      try {
        await transport.close();
      } catch (err) {
        log("[SSE] Error closing existing transport:", err.message);
      }
    }

    // Force reset server transport state to allow new connection
    server._transport = undefined;

    const currentTransport = new SSEServerTransport("/messages", res);
    transport = currentTransport;

    res.on("close", () => {
      if (transport === currentTransport) {
        clearSseHeartbeat();
        transport = undefined;
      }
    });

    await server.connect(currentTransport);

    // Send standard SSE comment heartbeat every 25s to prevent idle proxy drops
    sseHeartbeatTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(": keepalive\n\n");
      } else {
        clearSseHeartbeat();
      }
    }, 25000);
  } catch (err) {
    clearSseHeartbeat();
    console.error("[SSE] Failed to establish /mcp transport:", err.message);
    if (!res.headersSent) {
      res.status(500).send("Failed to establish SSE transport.");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// Intentionally exempt from authMiddleware per POKE_MCP_GUIDE.md (authenticated at GET /mcp handshake)
app.post("/messages", async (req, res) => {
  if (!transport) {
    return res.status(400).send("No active SSE transport.");
  }

  const querySessionId = req.query.sessionId;
  if (querySessionId && transport.sessionId && querySessionId !== transport.sessionId) {
    return res.status(404).send("SSE session expired or replaced.");
  }

  try {
    await transport.handlePostMessage(req, res, req.body);
  } catch (err) {
    console.error("[SSE] Failed handling POST /messages:", err.message);
    if (!res.headersSent) {
      res.status(500).send("Failed to handle message on SSE transport.");
    }
  }
});

const PORT = process.env.PORT || 3000;
let httpServer = null;

// Export app for serverless environments (e.g. Vercel)
export default app;

const startServer = async () => {
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
    console.warn("\x1b[33m[Spotify MCP] [Warning] SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET is not set in environment variables.\x1b[0m");
  }

  if (useStdio) {
    try {
      const stdioTransport = new StdioServerTransport();
      await server.connect(stdioTransport);
      console.error("[Spotify MCP] Connected via Stdio transport.");
    } catch (err) {
      console.error("[Spotify MCP] Failed to connect via Stdio transport:", err.message);
    }
  }

  if (!process.env.VERCEL) {
    httpServer = app.listen(PORT, () => {
      log(`\x1b[32m[Spotify MCP] Express server running at http://localhost:${PORT}\x1b[0m`);
      if (useStdio) {
        log(`[Spotify MCP] OAuth callback will be handled at ${REDIRECT_URI}. Run oauth authentication by visiting http://localhost:${PORT}/login`);
      } else {
        log(`[Spotify MCP] You can connect clients via SSE at http://localhost:${PORT}/mcp`);
      }

      // Load tokens in background after server starts listening
      loadTokens()
        .then(() => log("[Auth] Tokens loaded successfully in background."))
        .catch((err) => console.error("[Auth] Failed to load tokens in background:", err.message));
    });
  } else {
    // Vercel background load
    loadTokens()
      .then(() => log("[Auth] Tokens loaded successfully in background."))
      .catch((err) => console.error("[Auth] Failed to load tokens in background:", err.message));
  }
};

process.on("unhandledRejection", (reason) => {
  console.error("[Spotify MCP] Unhandled Promise Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[Spotify MCP] Uncaught Exception:", err);
});

const shutdown = async (signal) => {
  log(`[Spotify MCP] Received ${signal}, shutting down gracefully...`);
  clearSseHeartbeat();
  if (transport) {
    try {
      await transport.close();
    } catch (_) {}
  }
  if (httpServer) {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  } else {
    process.exit(0);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

startServer().catch((err) => {
  console.error("[Spotify MCP] Failed to start server:", err);
});
