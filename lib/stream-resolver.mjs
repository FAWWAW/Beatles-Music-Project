import { Readable } from "node:stream";
import { resolveTrackMetadata, searchMusic } from "./innertube.mjs";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const YT_CHUNK_BYTES = 512 * 1024;

const PLAYER_CLIENTS = [
  {
    name: "IOS",
    clientName: "IOS",
    clientVersion: "21.03.1",
    clientId: "5",
    userAgent:
      "com.google.ios.youtube/21.03.1 (iPhone16,2; U; CPU iOS 18_2 like Mac OS X;)",
    osVersion: "18.2.22C152",
  },
  {
    name: "ANDROID_VR_1_65_10",
    clientName: "ANDROID_VR",
    clientVersion: "1.65.10",
    clientId: "28",
    userAgent:
      "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    osName: "Android",
    osVersion: "12L",
    deviceMake: "Oculus",
    deviceModel: "Quest 3",
    androidSdkVersion: 32,
  },
  {
    name: "VISIONOS",
    clientName: "VISIONOS",
    clientVersion: "0.1",
    clientId: "101",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    osName: "visionOS",
    osVersion: "1.3.21O771",
    deviceMake: "Apple",
    deviceModel: "RealityDevice14,1",
  },
  {
    name: "ANDROID_VR_NO_AUTH",
    clientName: "ANDROID_VR",
    clientVersion: "1.61.48",
    clientId: "28",
    userAgent:
      "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12; en_US; Oculus Quest 3; Build/SQ3A.220605.009.A1; Cronet/132.0.6808.3)",
  },
];

// Stream resolution cache: key -> { url?, buffer?, mimeType, totalLength?, chunked?, headers, expiresAt, source }
const resolvedCache = new Map();
const inflightResolutions = new Map();

let cachedSoundCloudClientId = "2yeWkbX88QhTzS3OtZp8cLGaJRrOAWwF";

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of resolvedCache.entries()) {
    if (v.expiresAt <= now) {
      resolvedCache.delete(k);
    }
  }
  while (resolvedCache.size > 40) {
    const oldestKey = resolvedCache.keys().next().value;
    if (oldestKey === undefined) break;
    resolvedCache.delete(oldestKey);
  }
}

function selectBestAudioFormat(formats) {
  const audioFormats = (formats || []).filter(
    (f) =>
      f?.mimeType?.startsWith("audio/") &&
      typeof f.url === "string" &&
      f.url.length > 0
  );
  if (audioFormats.length === 0) return null;

  const sorted = [...audioFormats].sort((a, b) => {
    const aMp4 = a.mimeType.startsWith("audio/mp4") ? 1 : 0;
    const bMp4 = b.mimeType.startsWith("audio/mp4") ? 1 : 0;
    if (aMp4 !== bMp4) return bMp4 - aMp4;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });

  return (
    sorted.find(
      (f) => f.mimeType.startsWith("audio/mp4") && (f.bitrate || 0) >= 96000
    ) || sorted[0]
  );
}

function parseTotalLengthFromHeaders(res, fallbackContentLength) {
  const contentRange = res.headers.get("content-range");
  if (contentRange) {
    const m = contentRange.match(/\/(\d+)$/);
    if (m) return Number.parseInt(m[1], 10);
  }
  const cl = Number.parseInt(fallbackContentLength || "", 10);
  return Number.isFinite(cl) && cl > 0 ? cl : 0;
}

/**
 * Probes byte 0, 2 MB, and near EOF because GoogleVideo unauthenticated/no-POT
 * streams often serve 206 for the first ~1 MB and reject offsets > 1-2 MB with 403.
 */
async function probeStreamUrl(url, headers, fallbackContentLength) {
  try {
    const res0 = await fetch(url, {
      method: "GET",
      headers: { ...headers, Range: "bytes=0-1023" },
      signal: AbortSignal.timeout(6_000),
    });
    const ok0 = res0.status === 200 || res0.status === 206;
    const totalLength = parseTotalLengthFromHeaders(res0, fallbackContentLength);
    await res0.body?.cancel();
    if (!ok0) return { ok: false, totalLength: 0 };

    if (totalLength > 2_200_000) {
      const res2m = await fetch(url, {
        method: "GET",
        headers: { ...headers, Range: "bytes=2097152-2098175" },
        signal: AbortSignal.timeout(6_000),
      });
      const ok2m = res2m.status === 200 || res2m.status === 206;
      await res2m.body?.cancel();
      if (!ok2m) return { ok: false, totalLength: 0 };
    }

    if (totalLength > 1_100_000) {
      const eofStart = Math.max(0, totalLength - 1024);
      const resEof = await fetch(url, {
        method: "GET",
        headers: { ...headers, Range: `bytes=${eofStart}-${totalLength - 1}` },
        signal: AbortSignal.timeout(6_000),
      });
      const okEof = resEof.status === 200 || resEof.status === 206;
      await resEof.body?.cancel();
      if (!okEof) return { ok: false, totalLength: 0 };
    }

    return { ok: true, totalLength };
  } catch {
    return { ok: false, totalLength: 0 };
  }
}

async function resolveViaYouTubeClients(videoId) {
  let videoDetails = null;

  for (const client of PLAYER_CLIENTS) {
    try {
      const body = {
        context: {
          client: {
            clientName: client.clientName,
            clientVersion: client.clientVersion,
            gl: "ID",
            hl: "en",
            ...(client.osName ? { osName: client.osName } : {}),
            ...(client.osVersion ? { osVersion: client.osVersion } : {}),
            ...(client.deviceMake ? { deviceMake: client.deviceMake } : {}),
            ...(client.deviceModel ? { deviceModel: client.deviceModel } : {}),
            ...(client.androidSdkVersion
              ? { androidSdkVersion: client.androidSdkVersion }
              : {}),
          },
        },
        videoId,
      };

      const res = await fetch(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept-Language": "en-US,en;q=0.9",
            "X-Goog-Api-Format-Version": "1",
            "X-YouTube-Client-Name": client.clientId,
            "X-YouTube-Client-Version": client.clientVersion,
            "User-Agent": client.userAgent,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        }
      );

      if (!res.ok) continue;
      const data = await res.json();
      if (!videoDetails && data?.videoDetails) {
        videoDetails = data.videoDetails;
      }

      if (data?.playabilityStatus?.status !== "OK") continue;

      const format = selectBestAudioFormat(
        data?.streamingData?.adaptiveFormats || []
      );
      if (!format) continue;

      const streamHeaders = {
        "User-Agent": client.userAgent,
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
      };

      const probe = await probeStreamUrl(
        format.url,
        streamHeaders,
        format.contentLength
      );
      if (!probe.ok) continue;

      const expiresInSec = Number(data?.streamingData?.expiresInSeconds) || 3600;
      const ttlMs = Math.max(60_000, Math.min(expiresInSec - 120, 3600) * 1000);

      return {
        url: format.url,
        mimeType: format.mimeType.split(";")[0].trim(),
        totalLength: probe.totalLength,
        chunked: true,
        headers: streamHeaders,
        expiresAt: Date.now() + ttlMs,
        source: `youtube:${client.name}`,
      };
    } catch {
      // Try next client
    }
  }

  return { videoDetails };
}

async function refreshSoundCloudClientId() {
  try {
    const homeRes = await fetch("https://soundcloud.com/", {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(8_000),
    });
    if (!homeRes.ok) return cachedSoundCloudClientId;
    const html = await homeRes.text();
    const scripts = [
      ...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g),
    ]
      .map((m) => m[0])
      .slice(-6)
      .reverse();

    for (const scriptUrl of scripts) {
      try {
        const jsRes = await fetch(scriptUrl, {
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(8_000),
        });
        if (!jsRes.ok) continue;
        const js = await jsRes.text();
        const match =
          js.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/) ||
          js.match(/client_id=([a-zA-Z0-9]{32})/);
        if (match?.[1]) {
          cachedSoundCloudClientId = match[1];
          return cachedSoundCloudClientId;
        }
      } catch {
        // Continue
      }
    }
  } catch {
    // Keep existing client id
  }
  return cachedSoundCloudClientId;
}

function buildSearchQueries(title, artist) {
  const cleanTitle = (title || "")
    .replace(
      /\((Official|Lyric|Audio|Music Video)[^)]*\)|\[(Official|Lyric|Audio|Music Video)[^\]]*\]/gi,
      ""
    )
    .replace(/\|.*$/, "")
    .trim();
  const strippedTitle = cleanTitle.replace(/\([^)]*\)|\[[^\]]*\]/g, "").trim();
  const primaryArtist = (artist || "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/VEVO$/i, "")
    .split(/[,&]/)[0]
    .trim();

  const queries = [];
  if (primaryArtist && cleanTitle) queries.push(`${primaryArtist} ${cleanTitle}`);
  if (cleanTitle) queries.push(cleanTitle);
  if (primaryArtist && strippedTitle && strippedTitle !== cleanTitle) {
    queries.push(`${primaryArtist} ${strippedTitle}`);
  }
  if (strippedTitle && strippedTitle !== cleanTitle) queries.push(strippedTitle);
  const full = `${artist || ""} ${title || ""}`.trim();
  if (full) queries.push(full);
  return [...new Set(queries.filter(Boolean))];
}

function scoreSoundCloudCandidate(
  track,
  cleanTitle,
  strippedTitle,
  primaryArtist,
  rawTitle,
  targetDurationMs
) {
  const trackDuration = Number(track?.duration || 0);
  if (trackDuration <= 15_000) return -9999;

  const policy = String(track?.policy || "ALLOW");
  const isSnip =
    policy.toUpperCase() === "SNIP" ||
    (trackDuration <= 32_000 && targetDurationMs > 45_000);
  const trackTitle = String(track?.title || "").toLowerCase();
  const trackUser = String(track?.user?.username || "").toLowerCase();

  let score = 0;
  if (isSnip) score -= 250;
  if (cleanTitle && trackTitle.includes(cleanTitle.toLowerCase())) score += 50;
  else if (strippedTitle && trackTitle.includes(strippedTitle.toLowerCase())) {
    score += 35;
  }

  if (
    primaryArtist &&
    (trackTitle.includes(primaryArtist.toLowerCase()) ||
      trackUser.includes(primaryArtist.toLowerCase()))
  ) {
    score += 40;
  }

  if (targetDurationMs > 0) {
    const diffSec = Math.abs(trackDuration - targetDurationMs) / 1000;
    if (diffSec <= 3) score += 60;
    else if (diffSec <= 10) score += 40;
    else if (diffSec <= 25) score += 15;
    else if (diffSec > 90) score -= 35;
  }

  const penaltyWords = [
    "remix",
    "cover",
    "karaoke",
    "nightcore",
    "8d",
    "slowed",
    "sped up",
  ];
  const rawLower = (rawTitle || "").toLowerCase();
  for (const pw of penaltyWords) {
    if (trackTitle.includes(pw) && !rawLower.includes(pw)) {
      score -= 20;
    }
  }

  return score;
}

async function resolveTranscodingUrl(apiUrl, cid, trackAuthorization) {
  const sep = apiUrl.includes("?") ? "&" : "?";
  const authPart = trackAuthorization
    ? `&track_authorization=${encodeURIComponent(trackAuthorization)}`
    : "";
  const res = await fetch(`${apiUrl}${sep}client_id=${cid}${authPart}`, {
    headers: { "User-Agent": BROWSER_UA },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.url || null;
}

async function fetchBytes(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(12_000),
      });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
    } catch {
      // Retry once
    }
  }
  return null;
}

/**
 * Parses an fMP4 segment buffer: extracts its `sidx` timing/reference info
 * and slices out the `[moof + mdat]` payload (stripping `styp` and `sidx`).
 */
function parseFmp4Segment(segBytes) {
  let pos = 0;
  let refId = 1;
  let timescale = 48000;
  let ept = 0n;
  let subDur = 0;
  let sapFlags = 0x90000000;
  let moofOffset = -1;

  while (pos + 8 <= segBytes.length) {
    const boxSize = segBytes.readUInt32BE(pos);
    if (boxSize < 8 || pos + boxSize > segBytes.length) break;
    const type = segBytes.toString("ascii", pos + 4, pos + 8);

    if (type === "sidx") {
      const version = segBytes[pos + 8];
      refId = segBytes.readUInt32BE(pos + 12);
      timescale = segBytes.readUInt32BE(pos + 16);
      let p = pos + 20;
      if (version === 0) {
        ept = BigInt(segBytes.readUInt32BE(p));
        p += 8;
      } else {
        ept = segBytes.readBigUInt64BE(p);
        p += 16;
      }
      p += 2; // reserved
      const count = segBytes.readUInt16BE(p);
      p += 2;
      if (count >= 1 && p + 12 <= pos + boxSize) {
        let totalDur = 0;
        for (let i = 0; i < count; i++) {
          if (p + 12 > pos + boxSize) break;
          totalDur += segBytes.readUInt32BE(p + 4);
          if (i === 0) {
            sapFlags = segBytes.readUInt32BE(p + 8);
          }
          p += 12;
        }
        subDur = totalDur;
      }
    } else if (type === "moof") {
      moofOffset = pos;
      break;
    }

    pos += boxSize;
  }

  if (moofOffset < 0) return null;
  return {
    referenceId: refId,
    timescale,
    earliestPresentationTime: ept,
    subsegmentDuration: subDur,
    sapFlags,
    moofMdatBytes: segBytes.subarray(moofOffset),
  };
}

/**
 * Merges an HLS fMP4 AAC playlist (`#EXT-X-MAP` + `.m4s` segments) into a single
 * seekable standalone MP4 buffer `[ftyp + moov, master sidx, moof + mdat...]`,
 * matching FallbackAudioResolver.kt.
 */
async function downloadAndMergeFmp4Hls(m3u8Url) {
  const playlistRes = await fetch(m3u8Url, {
    headers: { "User-Agent": BROWSER_UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!playlistRes.ok) return null;
  const m3u8Text = await playlistRes.text();

  let initUrl = null;
  const segmentUrls = [];
  for (const rawLine of m3u8Text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#EXT-X-MAP:")) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) initUrl = m[1];
    } else if (line.startsWith("http://") || line.startsWith("https://")) {
      segmentUrls.push(line);
    }
  }

  if (!initUrl || segmentUrls.length === 0) return null;

  const initBytes = await fetchBytes(initUrl);
  if (!initBytes) return null;

  const rawSegments = [];
  for (let i = 0; i < segmentUrls.length; i += 16) {
    const batch = segmentUrls.slice(i, i + 16);
    const bufs = await Promise.all(batch.map((u) => fetchBytes(u)));
    rawSegments.push(...bufs);
  }

  const parsedSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg.length < 16) return null;
    const parsed = parseFmp4Segment(seg);
    if (!parsed) return null;
    parsedSegments.push(parsed);
  }

  if (parsedSegments.length === 0) return null;

  const first = parsedSegments[0];
  const n = parsedSegments.length;
  const sidxSize = 40 + 12 * n;
  const masterSidx = Buffer.alloc(sidxSize);

  masterSidx.writeUInt32BE(sidxSize, 0);
  masterSidx.write("sidx", 4, 4, "ascii");
  masterSidx.writeUInt32BE(0x01000000, 8); // version 1, flags 0
  masterSidx.writeUInt32BE(first.referenceId >>> 0, 12);
  masterSidx.writeUInt32BE(first.timescale >>> 0, 16);
  masterSidx.writeBigUInt64BE(first.earliestPresentationTime, 20);
  masterSidx.writeBigUInt64BE(0n, 28); // first_offset = 0
  masterSidx.writeUInt16BE(0, 36); // reserved
  masterSidx.writeUInt16BE(n, 38);

  let offset = 40;
  for (const seg of parsedSegments) {
    masterSidx.writeUInt32BE(seg.moofMdatBytes.length & 0x7fffffff, offset);
    masterSidx.writeUInt32BE(seg.subsegmentDuration >>> 0, offset + 4);
    masterSidx.writeUInt32BE(seg.sapFlags >>> 0, offset + 8);
    offset += 12;
  }

  return Buffer.concat([
    initBytes,
    masterSidx,
    ...parsedSegments.map((s) => s.moofMdatBytes),
  ]);
}

async function downloadHlsMp3Buffer(m3u8Url) {
  const playlistRes = await fetch(m3u8Url, {
    headers: { "User-Agent": BROWSER_UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!playlistRes.ok) return null;
  const playlistText = await playlistRes.text();
  const segments = playlistText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("http://") || l.startsWith("https://"));
  if (segments.length === 0) return null;

  const chunks = [];
  for (let i = 0; i < segments.length; i += 16) {
    const batch = segments.slice(i, i + 16);
    const bufs = await Promise.all(batch.map((u) => fetchBytes(u)));
    if (bufs.some((b) => !b || b.length === 0)) return null;
    chunks.push(...bufs);
  }
  return Buffer.concat(chunks);
}

async function resolveViaSoundCloud({ title, artist, durationMs }) {
  if (!title) return null;
  const queries = buildSearchQueries(title, artist);
  if (queries.length === 0) return null;

  const cleanTitle = queries[0];
  const strippedTitle = cleanTitle.replace(/\([^)]*\)|\[[^\]]*\]/g, "").trim();
  const primaryArtist = (artist || "").split(/[,&]/)[0].trim();

  let cid = cachedSoundCloudClientId || (await refreshSoundCloudClientId());

  for (const query of queries) {
    const searchUrl = (c) =>
      `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(
        query
      )}&client_id=${c}&limit=15`;

    let res = await fetch(searchUrl(cid), {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(8_000),
    });

    if (res.status === 401 || res.status === 403) {
      cid = await refreshSoundCloudClientId();
      res = await fetch(searchUrl(cid), {
        headers: { "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(8_000),
      });
    }

    if (!res.ok) continue;
    const data = await res.json();
    const collection = Array.isArray(data?.collection) ? data.collection : [];
    if (collection.length === 0) continue;

    const ranked = collection
      .filter(
        (t) =>
          Array.isArray(t?.media?.transcodings) && t.media.transcodings.length > 0
      )
      .map((t) => ({
        track: t,
        score: scoreSoundCloudCandidate(
          t,
          cleanTitle,
          strippedTitle,
          primaryArtist,
          title,
          durationMs || 0
        ),
      }))
      .filter((x) => x.score > -100)
      .sort((a, b) => b.score - a.score);

    for (const candidate of ranked.slice(0, 4)) {
      const trackObj = candidate.track;
      const trackAuth = trackObj.track_authorization || "";
      const transcodings = trackObj.media.transcodings;

      // Priority 1: Progressive MP3 stream
      const progressiveMp3 = transcodings.find(
        (t) =>
          t?.format?.protocol === "progressive" &&
          String(t?.format?.mime_type || "").includes("mpeg")
      );

      if (progressiveMp3?.url) {
        const streamUrl = await resolveTranscodingUrl(
          progressiveMp3.url,
          cid,
          trackAuth
        );
        if (streamUrl) {
          return {
            url: streamUrl,
            mimeType: "audio/mpeg",
            totalLength: 0,
            chunked: false,
            headers: { "User-Agent": BROWSER_UA },
            expiresAt: Date.now() + 20 * 60_000,
            source: "soundcloud:progressive",
          };
        }
      }

      // Priority 2: HLS fMP4 AAC (aac_160k > aac_96k) merged into seekable MP4
      const hlsMp4List = transcodings
        .filter(
          (t) =>
            t?.format?.protocol === "hls" &&
            String(t?.format?.mime_type || "").startsWith("audio/mp4")
        )
        .sort((a, b) => {
          const rank = (t) =>
            String(t.preset || "").includes("160")
              ? 160
              : String(t.preset || "").includes("96")
              ? 96
              : 64;
          return rank(b) - rank(a);
        });

      for (const hlsMp4 of hlsMp4List) {
        if (!hlsMp4?.url) continue;
        try {
          const m3u8Url = await resolveTranscodingUrl(
            hlsMp4.url,
            cid,
            trackAuth
          );
          if (m3u8Url) {
            const buf = await downloadAndMergeFmp4Hls(m3u8Url);
            if (buf && buf.length > 4096) {
              return {
                buffer: buf,
                mimeType: "audio/mp4",
                totalLength: buf.length,
                chunked: false,
                headers: {},
                expiresAt: Date.now() + 20 * 60_000,
                source: "soundcloud:hls-fmp4",
              };
            }
          }
        } catch {
          // Try next transcoding
        }
      }

      // Priority 3: HLS MP3 segments concatenated
      const hlsMp3 = transcodings.find(
        (t) =>
          t?.format?.protocol === "hls" &&
          String(t?.format?.mime_type || "").includes("mpeg")
      );

      if (hlsMp3?.url) {
        try {
          const m3u8Url = await resolveTranscodingUrl(
            hlsMp3.url,
            cid,
            trackAuth
          );
          if (m3u8Url) {
            const buf = await downloadHlsMp3Buffer(m3u8Url);
            if (buf && buf.length > 4096) {
              return {
                buffer: buf,
                mimeType: "audio/mpeg",
                totalLength: buf.length,
                chunked: false,
                headers: {},
                expiresAt: Date.now() + 20 * 60_000,
                source: "soundcloud:hls-mp3",
              };
            }
          }
        } catch {
          // Try next candidate
        }
      }
    }
  }

  return null;
}

async function resolveAudioEntry(
  { id, title, artist, durationMs },
  { skipYouTube = false } = {}
) {
  const isSpotifyId = String(id).startsWith("sp_tr_");

  let discoveredDetails = null;
  if (!isSpotifyId && !skipYouTube) {
    const ytResult = await resolveViaYouTubeClients(id);
    if (ytResult?.url) {
      return ytResult;
    }
    discoveredDetails = ytResult?.videoDetails || null;
  }

  const effectiveMeta = title
    ? { title, artist: artist || "", durationMs: durationMs || 0 }
    : discoveredDetails
    ? {
        title: discoveredDetails.title,
        artist: discoveredDetails.author || "",
        durationMs: (Number(discoveredDetails.lengthSeconds) || 0) * 1000,
      }
    : await resolveTrackMetadata(id).then((m) =>
        m ? { title: m.title, artist: m.artist, durationMs: m.duration } : null
      );

  if (isSpotifyId && !skipYouTube && effectiveMeta?.title) {
    try {
      const searchHits = await searchMusic(
        `${effectiveMeta.artist} ${effectiveMeta.title}`.trim(),
        "songs"
      );
      for (const hit of searchHits.slice(0, 2)) {
        const ytAlt = await resolveViaYouTubeClients(hit.id);
        if (ytAlt?.url) return ytAlt;
      }
    } catch {
      // Fall through to SoundCloud
    }
  }

  if (effectiveMeta?.title) {
    const scResult = await resolveViaSoundCloud(effectiveMeta);
    if (scResult) return scResult;
  }

  return null;
}

export async function getPlayableAudio(params, options = {}) {
  const key = params.id;
  pruneCache();

  if (!options.forceRefresh) {
    const cached = resolvedCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached;
    }
  }

  if (!options.forceRefresh && inflightResolutions.has(key)) {
    return inflightResolutions.get(key);
  }

  const promise = resolveAudioEntry(params, options)
    .then((entry) => {
      if (entry) {
        resolvedCache.set(key, entry);
      }
      return entry;
    })
    .finally(() => {
      inflightResolutions.delete(key);
    });

  inflightResolutions.set(key, promise);
  return promise;
}

function parseByteRange(rangeHeader, totalLength) {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) {
    return {
      isPartial: false,
      start: 0,
      end: totalLength > 0 ? totalLength - 1 : -1,
    };
  }
  const spec = rangeHeader.slice(6).trim().split(",")[0];
  const [startStr, endStr] = spec.split("-");
  let start = startStr ? Number.parseInt(startStr, 10) : NaN;
  let end = endStr ? Number.parseInt(endStr, 10) : NaN;

  if (Number.isNaN(start) && !Number.isNaN(end) && totalLength > 0) {
    start = Math.max(0, totalLength - end);
    end = totalLength - 1;
  }
  if (Number.isNaN(start)) start = 0;
  if (Number.isNaN(end) && totalLength > 0) {
    end = totalLength - 1;
  }
  if (totalLength > 0 && end >= totalLength) {
    end = totalLength - 1;
  }
  return { isPartial: true, start, end };
}

function serveBufferWithRange(req, res, buffer, mimeType) {
  const total = buffer.length;
  const { isPartial, start, end } = parseByteRange(req.headers.range, total);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "no-store");

  if (isPartial) {
    if (start < 0 || start >= total || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    const slice = buffer.subarray(start, end + 1);
    res.writeHead(206, {
      "Content-Type": mimeType,
      "Content-Length": slice.length,
      "Content-Range": `bytes ${start}-${end}/${total}`,
    });
    if (req.method === "HEAD") res.end();
    else res.end(slice);
    return;
  }

  res.writeHead(200, {
    "Content-Type": mimeType,
    "Content-Length": total,
  });
  if (req.method === "HEAD") res.end();
  else res.end(buffer);
}

async function streamChunkedEntry(req, res, entry) {
  const total = entry.totalLength;
  const { isPartial, start, end } = parseByteRange(req.headers.range, total);

  if (start < 0 || start >= total || start > end) {
    res.writeHead(416, { "Content-Range": `bytes */${total}` });
    res.end();
    return { ok: true };
  }

  const firstChunkEnd = Math.min(start + YT_CHUNK_BYTES - 1, end);
  const firstRes = await fetch(entry.url, {
    method: "GET",
    headers: {
      ...entry.headers,
      Range: `bytes=${start}-${firstChunkEnd}`,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!firstRes.ok && firstRes.status !== 206) {
    const status = firstRes.status;
    await firstRes.body?.cancel();
    return { ok: false, status };
  }

  const contentLength = end - start + 1;
  const headers = {
    "Content-Type": firstRes.headers.get("content-type") || entry.mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Length": contentLength,
  };
  if (isPartial) {
    headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  }

  res.writeHead(isPartial ? 206 : 200, headers);

  if (req.method === "HEAD") {
    await firstRes.body?.cancel();
    res.end();
    return { ok: true };
  }

  let aborted = false;
  req.on("close", () => {
    aborted = true;
  });

  const writeBufferWithBackpressure = async (buf) => {
    if (aborted || res.destroyed) return false;
    if (!res.write(buf)) {
      await new Promise((resolve) => {
        res.once("drain", resolve);
        res.once("close", resolve);
      });
    }
    return !aborted && !res.destroyed;
  };

  try {
    const firstBuf = Buffer.from(await firstRes.arrayBuffer());
    const keepGoing = await writeBufferWithBackpressure(firstBuf);
    if (!keepGoing) return { ok: true };

    let cursor = start + firstBuf.length;
    while (cursor <= end && !aborted && !res.destroyed) {
      const chunkEnd = Math.min(cursor + YT_CHUNK_BYTES - 1, end);
      const chunkRes = await fetch(entry.url, {
        method: "GET",
        headers: {
          ...entry.headers,
          Range: `bytes=${cursor}-${chunkEnd}`,
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!chunkRes.ok && chunkRes.status !== 206) {
        await chunkRes.body?.cancel();
        break;
      }
      const chunkBuf = Buffer.from(await chunkRes.arrayBuffer());
      if (chunkBuf.length === 0) break;
      const okWrite = await writeBufferWithBackpressure(chunkBuf);
      if (!okWrite) break;
      cursor += chunkBuf.length;
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }

  return { ok: true };
}

export async function handleStreamRequest(req, res, urlObj) {
  const id = urlObj.searchParams.get("id")?.trim();
  if (!id || id.length > 128) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Missing or invalid track id" }));
    return;
  }

  const title = urlObj.searchParams.get("title") || "";
  const artist = urlObj.searchParams.get("artist") || "";
  const durationMs = Number(urlObj.searchParams.get("duration")) || 0;
  const trackParams = { id, title, artist, durationMs };

  let entry = await getPlayableAudio(trackParams);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ error: "Audio stream tidak tersedia untuk lagu ini" })
    );
    return;
  }

  if (entry.buffer) {
    serveBufferWithRange(req, res, entry.buffer, entry.mimeType);
    return;
  }

  if (entry.chunked && entry.totalLength > 0) {
    const result = await streamChunkedEntry(req, res, entry);
    if (result.ok) return;

    resolvedCache.delete(id);
    entry = await getPlayableAudio(trackParams, {
      forceRefresh: true,
      skipYouTube: true,
    });
    if (!entry) {
      res.writeHead(result.status || 502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: `Upstream audio error (${result.status})` })
      );
      return;
    }
    if (entry.buffer) {
      serveBufferWithRange(req, res, entry.buffer, entry.mimeType);
      return;
    }
  }

  const fetchUpstream = async (targetEntry) => {
    const upstreamHeaders = { ...targetEntry.headers };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }
    return fetch(targetEntry.url, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(25_000),
    });
  };

  let upstream = await fetchUpstream(entry);

  if (
    upstream.status === 403 ||
    upstream.status === 410 ||
    upstream.status === 404
  ) {
    await upstream.body?.cancel();
    resolvedCache.delete(id);
    entry = await getPlayableAudio(trackParams, {
      forceRefresh: true,
      skipYouTube: entry.source?.startsWith("youtube:"),
    });
    if (!entry) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Gagal memperbarui stream audio" }));
      return;
    }
    if (entry.buffer) {
      serveBufferWithRange(req, res, entry.buffer, entry.mimeType);
      return;
    }
    if (entry.chunked && entry.totalLength > 0) {
      const result = await streamChunkedEntry(req, res, entry);
      if (result.ok) return;
    }
    upstream = await fetchUpstream(entry);
  }

  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel();
    res.writeHead(upstream.status >= 400 ? upstream.status : 502, {
      "Content-Type": "application/json",
    });
    res.end(
      JSON.stringify({ error: `Upstream audio error (${upstream.status})` })
    );
    return;
  }

  const responseHeaders = {
    "Content-Type": upstream.headers.get("content-type") || entry.mimeType,
    "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
    "Cache-Control": "no-store",
  };
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) responseHeaders["Content-Length"] = contentLength;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) responseHeaders["Content-Range"] = contentRange;

  res.writeHead(upstream.status, responseHeaders);

  if (req.method === "HEAD" || !upstream.body) {
    await upstream.body?.cancel();
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upstream.body);
  req.on("close", () => {
    nodeStream.destroy();
  });
  nodeStream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end();
  });
  nodeStream.pipe(res);
}
