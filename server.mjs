import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSearchSuggestions, searchMusic } from "./lib/innertube.mjs";
import { handleStreamRequest } from "./lib/stream-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "public");
const INDEX_HTML_PATH = path.join(__dirname, "public", "index.html");

const DEFAULT_WS_URL =
  process.env.LISTEN_TOGETHER_WS_URL || "wss://api.auramusic.site/ws";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

const ARTWORK_ALLOWED_HOSTS = new Set([
  "yt3.googleusercontent.com",
  "lh3.googleusercontent.com",
  "i.ytimg.com",
  "i.scdn.co",
  "i1.sndcdn.com",
]);

const artworkCache = new Map();
let activeArtworkFetches = 0;
const artworkWaitQueue = [];

async function withArtworkConcurrency(fn) {
  if (activeArtworkFetches >= 4) {
    await new Promise((resolve) => artworkWaitQueue.push(resolve));
  }
  activeArtworkFetches += 1;
  try {
    return await fn();
  } finally {
    activeArtworkFetches -= 1;
    const next = artworkWaitQueue.shift();
    if (next) next();
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function handleArtworkProxy(res, urlObj) {
  const rawTarget = urlObj.searchParams.get("url");
  if (!rawTarget) {
    res.writeHead(400);
    res.end();
    return;
  }

  let parsed;
  try {
    parsed = new URL(rawTarget);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  if (
    parsed.protocol !== "https:" ||
    !ARTWORK_ALLOWED_HOSTS.has(parsed.hostname)
  ) {
    res.writeHead(403);
    res.end();
    return;
  }

  const cacheKey = parsed.toString();
  const cached = artworkCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.writeHead(200, {
      "Content-Type": cached.contentType,
      "Content-Length": cached.buf.length,
      "Cache-Control": "public, max-age=3600",
    });
    res.end(cached.buf);
    return;
  }

  try {
    const result = await withArtworkConcurrency(async () => {
      // Re-check cache in case another request populated it while waiting
      const warm = artworkCache.get(cacheKey);
      if (warm && warm.expiresAt > Date.now()) return warm;

      for (let attempt = 0; attempt < 2; attempt++) {
        let imgRes;
        try {
          imgRes = await fetch(cacheKey, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            },
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 200));
            continue;
          }
          return { status: 502 };
        }
        if (imgRes.status === 429 && attempt === 0) {
          await imgRes.body?.cancel();
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        if (!imgRes.ok) {
          await imgRes.body?.cancel();
          return { status: imgRes.status };
        }
        const contentType = imgRes.headers.get("content-type") || "image/jpeg";
        if (!contentType.startsWith("image/")) {
          await imgRes.body?.cancel();
          return { status: 415 };
        }
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (artworkCache.size > 120) {
          const oldest = artworkCache.keys().next().value;
          if (oldest) artworkCache.delete(oldest);
        }
        const entry = {
          buf,
          contentType,
          expiresAt: Date.now() + 60 * 60_000,
        };
        artworkCache.set(cacheKey, entry);
        return entry;
      }
      return { status: 429 };
    });

    if (result.status) {
      res.writeHead(result.status);
      res.end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": result.contentType,
      "Content-Length": result.buf.length,
      "Cache-Control": "public, max-age=3600",
    });
    res.end(result.buf);
  } catch {
    res.writeHead(502);
    res.end();
  }
}

async function serveStatic(req, res, pathname) {
  const normalized =
    pathname === "/" || pathname === "/listen" || pathname === "/listen/"
      ? "/index.html"
      : pathname;

  const relPath = normalized.replace(/^\/+/, "");
  const filePath =
    normalized === "/index.html"
      ? INDEX_HTML_PATH
      : path.resolve(PUBLIC_DIR, relPath);

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": data.length,
      "Cache-Control":
        ext === ".png" || ext === ".jpg" || ext === ".webp" || ext === ".ico"
          ? "public, max-age=3600"
          : "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(data);
    }
  } catch {
    res.writeHead(404);
    res.end("Not Found");
  }
}

export async function handleRequest(req, res) {
  try {
    const reqUrl = new URL(
      req.url || "/",
      `http://${req.headers.host || "localhost"}`
    );
    const { pathname } = reqUrl;

    if (pathname === "/api/health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, wsDefault: DEFAULT_WS_URL });
      return;
    }

    if (pathname === "/api/search" && req.method === "GET") {
      const q = reqUrl.searchParams.get("q") || "";
      const filter = reqUrl.searchParams.get("filter") === "videos" ? "videos" : "songs";
      if (!q.trim()) {
        sendJson(res, 200, { items: [] });
        return;
      }
      const items = await searchMusic(q, filter);
      sendJson(res, 200, { items });
      return;
    }

    if (pathname === "/api/suggest" && req.method === "GET") {
      const q = reqUrl.searchParams.get("q") || "";
      if (!q.trim()) {
        sendJson(res, 200, { suggestions: [] });
        return;
      }
      const suggestions = await getSearchSuggestions(q);
      sendJson(res, 200, { suggestions });
      return;
    }

    if (
      pathname === "/api/stream" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      await handleStreamRequest(req, res, reqUrl);
      return;
    }

    if (pathname === "/api/artwork" && req.method === "GET") {
      await handleArtworkProxy(res, reqUrl);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res, pathname);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: err?.message || "Terjadi kesalahan internal server",
      });
    } else {
      res.end();
    }
  }
}

export function createAppServer() {
  return http.createServer(handleRequest);
}

export default handleRequest;

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "0.0.0.0";
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(
      `Beatles Dengarkan Bersama (Web) aktif di http://localhost:${port}/listen`
    );
    console.log(`Server WebSocket Listen Together: ${DEFAULT_WS_URL}`);
  });
}
