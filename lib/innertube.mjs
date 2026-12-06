/**
 * InnerTube YouTube Music search, suggestions, and metadata resolver.
 * Mirrors the client definitions and parsing logic used by the Beatles Android app.
 */

const WEB_REMIX_CLIENT = {
  clientName: "WEB_REMIX",
  clientVersion: "1.20260315.01.00",
  clientId: "67",
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
};

const SEARCH_FILTERS = {
  songs: "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D",
  videos: "EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D",
};

const DEFAULT_DURATION_MS = 180_000;

/**
 * Parse a duration label like "4:12", "1:02:30", or "5.16" into milliseconds.
 * Returns null if the input does not look like a time string.
 */
export function parseDurationToMs(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!/^\d+([:.]\d{2}){1,2}$/.test(trimmed)) return null;
  const parts = trimmed.split(/[:.]/).map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => Number.isNaN(n))) return null;
  let seconds = 0;
  for (const part of parts) {
    seconds = seconds * 60 + part;
  }
  return seconds > 0 ? seconds * 1000 : null;
}

/**
 * Upgrade Googleusercontent / YT Music thumbnail URLs to a crisp square resolution.
 */
export function upscaleThumbnail(url, size = 544) {
  if (!url || typeof url !== "string") return null;
  if (
    url.includes("googleusercontent.com") &&
    /=w\d+-h\d+/.test(url)
  ) {
    return url.replace(/=w\d+-h\d+[^&]*/, `=w${size}-h${size}-l90-rj`);
  }
  return url;
}

function splitRunsBySeparator(runs) {
  const groups = [];
  let current = [];
  for (const run of runs || []) {
    if (run?.text === " • " || run?.text?.trim() === "•") {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
    } else {
      current.push(run);
    }
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

function extractTrackFromRenderer(renderer) {
  if (!renderer) return null;

  const videoId =
    renderer.playlistItemData?.videoId ||
    renderer.overlay?.musicItemThumbnailOverlayRenderer?.content
      ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint
      ?.videoId ||
    renderer.navigationEndpoint?.watchEndpoint?.videoId;

  if (!videoId) return null;

  const titleRuns =
    renderer.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text
      ?.runs || [];
  const title = titleRuns.map((r) => r.text || "").join("").trim();
  if (!title) return null;

  const secondaryRuns =
    renderer.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text
      ?.runs || [];
  const segments = splitRunsBySeparator(secondaryRuns);

  const artists = [];
  let album = null;
  let durationMs = null;

  for (const seg of segments) {
    const segText = seg.map((r) => r.text || "").join("").trim();
    const parsedDur = parseDurationToMs(segText);
    if (parsedDur !== null) {
      durationMs = parsedDur;
      continue;
    }

    for (const run of seg) {
      const pageType =
        run?.navigationEndpoint?.browseEndpoint
          ?.browseEndpointContextSupportedConfigs
          ?.browseEndpointContextMusicConfig?.pageType;
      if (pageType === "MUSIC_PAGE_TYPE_ALBUM" && !album) {
        album = run.text?.trim() || null;
      } else if (
        pageType === "MUSIC_PAGE_TYPE_ARTIST" ||
        pageType === "MUSIC_PAGE_TYPE_USER_CHANNEL"
      ) {
        const name = run.text?.trim();
        if (name) artists.push(name);
      }
    }
  }

  // Fallback artist extraction if YT Music omitted explicit MUSIC_PAGE_TYPE_ARTIST
  if (artists.length === 0 && segments.length > 0) {
    const firstNonMeta = segments.find((seg) => {
      const txt = seg.map((r) => r.text || "").join("").trim();
      if (!txt) return false;
      if (parseDurationToMs(txt) !== null) return false;
      if (/\b(views|plays|pemutaran|ditonton|song|video|lagu)\b/i.test(txt)) {
        return false;
      }
      return true;
    });
    if (firstNonMeta) {
      const joined = firstNonMeta
        .map((r) => r.text || "")
        .join("")
        .replace(/\s*[,&]\s*/g, ", ")
        .trim();
      if (joined) artists.push(joined);
    }
  }

  const thumbs =
    renderer.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const rawThumb = thumbs[thumbs.length - 1]?.url || thumbs[0]?.url || null;
  const thumbnail =
    upscaleThumbnail(rawThumb) ||
    `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;

  const explicit = Boolean(
    renderer.badges?.some(
      (b) =>
        b?.musicInlineBadgeRenderer?.icon?.iconType === "MUSIC_EXPLICIT_BADGE"
    )
  );

  return {
    id: videoId,
    title,
    artist: artists.join(", ") || "Artis Tidak Diketahui",
    album,
    duration: durationMs || DEFAULT_DURATION_MS,
    thumbnail,
    explicit,
  };
}

/**
 * Search YouTube Music for songs or videos to suggest to the host.
 */
export async function searchMusic(query, filter = "songs") {
  const cleanQuery = (query || "").trim();
  if (!cleanQuery) return [];

  const params =
    filter === "videos" ? SEARCH_FILTERS.videos : SEARCH_FILTERS.songs;

  const res = await fetch(
    "https://music.youtube.com/youtubei/v1/search?prettyPrint=false",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        "X-Goog-Api-Format-Version": "1",
        "X-YouTube-Client-Name": WEB_REMIX_CLIENT.clientId,
        "X-YouTube-Client-Version": WEB_REMIX_CLIENT.clientVersion,
        "X-Origin": "https://music.youtube.com",
        Referer: "https://music.youtube.com/",
        "User-Agent": WEB_REMIX_CLIENT.userAgent,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: WEB_REMIX_CLIENT.clientName,
            clientVersion: WEB_REMIX_CLIENT.clientVersion,
            gl: "ID",
            hl: "en",
          },
          user: {},
        },
        query: cleanQuery,
        params,
      }),
      signal: AbortSignal.timeout(12_000),
    }
  );

  if (!res.ok) {
    throw new Error(`YouTube Music search gagal (HTTP ${res.status})`);
  }

  const data = await res.json();
  const sections =
    data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents || [];

  const items = [];
  const seen = new Set();

  for (const section of sections) {
    const shelfContents = section?.musicShelfRenderer?.contents || [];
    for (const entry of shelfContents) {
      const track = extractTrackFromRenderer(
        entry?.musicResponsiveListItemRenderer
      );
      if (track && !seen.has(track.id)) {
        seen.add(track.id);
        items.push(track);
      }
    }
  }

  return items.slice(0, 25);
}

/**
 * Fetch autocomplete suggestions for the song search input.
 */
export async function getSearchSuggestions(query) {
  const cleanQuery = (query || "").trim();
  if (!cleanQuery) return [];

  const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(
    cleanQuery
  )}`;
  const res = await fetch(url, {
    headers: { "User-Agent": WEB_REMIX_CLIENT.userAgent },
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) return [];
  const json = await res.json();
  if (!Array.isArray(json) || !Array.isArray(json[1])) return [];
  return json[1].filter((s) => typeof s === "string").slice(0, 7);
}

/**
 * Resolve basic metadata (title, artist, durationMs) for a YouTube videoId
 * via InnerTube `next` or public YouTube oEmbed.
 */
export async function resolveTrackMetadata(videoId) {
  if (!videoId || videoId.startsWith("sp_tr_")) return null;

  try {
    const nextRes = await fetch(
      "https://music.youtube.com/youtubei/v1/next?prettyPrint=false",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Format-Version": "1",
          "X-YouTube-Client-Name": WEB_REMIX_CLIENT.clientId,
          "X-YouTube-Client-Version": WEB_REMIX_CLIENT.clientVersion,
          "X-Origin": "https://music.youtube.com",
          Referer: "https://music.youtube.com/",
          "User-Agent": WEB_REMIX_CLIENT.userAgent,
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: WEB_REMIX_CLIENT.clientName,
              clientVersion: WEB_REMIX_CLIENT.clientVersion,
              gl: "ID",
              hl: "en",
            },
            user: {},
          },
          videoId,
        }),
        signal: AbortSignal.timeout(8_000),
      }
    );

    if (nextRes.ok) {
      const data = await nextRes.json();
      const contents =
        data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
          ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content
          ?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents || [];

      for (const item of contents) {
        const pvr = item?.playlistPanelVideoRenderer;
        if (!pvr) continue;
        const vid = pvr.videoId || pvr.navigationEndpoint?.watchEndpoint?.videoId;
        if (vid !== videoId && contents.length > 1) continue;
        const title = (pvr.title?.runs || []).map((r) => r.text).join("").trim();
        const artistRuns = splitRunsBySeparator(pvr.longBylineText?.runs || []);
        const artist = (artistRuns[0] || [])
          .map((r) => r.text || "")
          .join("")
          .trim();
        const durText = (pvr.lengthText?.runs || []).map((r) => r.text).join("");
        if (title) {
          return {
            id: videoId,
            title,
            artist: artist || "Unknown Artist",
            duration: parseDurationToMs(durText) || 0,
          };
        }
      }
    }
  } catch {
    // Fall through to oEmbed
  }

  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`
    )}&format=json`;
    const oeRes = await fetch(oembedUrl, {
      headers: { "User-Agent": WEB_REMIX_CLIENT.userAgent },
      signal: AbortSignal.timeout(6_000),
    });
    if (oeRes.ok) {
      const oe = await oeRes.json();
      if (oe?.title) {
        return {
          id: videoId,
          title: oe.title,
          artist: (oe.author_name || "")
            .replace(/\s*-\s*Topic$/i, "")
            .trim(),
          duration: 0,
        };
      }
    }
  } catch {
    // Ignore
  }

  return null;
}
