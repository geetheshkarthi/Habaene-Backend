/**
 * Latest Reels from the brand's own Instagram account, read with the owner's token (instagram_basic).
 * The token stays on the server. Thumbnails are passed through our own address so visitors' browsers
 * never contact Meta. Results are cached; if Instagram stops answering, the last good copy is served,
 * and failing that the public Reel links.
 */

const GRAPH = "https://graph.facebook.com/v21.0";
const ACCOUNT = "habaneway";
const FRESH_MS = 30 * 60 * 1000;

/** Public Reel links shown only when Instagram cannot be read at all. */
const FALLBACK = [
  "https://www.instagram.com/habaneway/reel/DUXk6f6ghmv/",
  "https://www.instagram.com/habaneway/reel/DR97SLeAt3M/",
  "https://www.instagram.com/habaneway/reel/DRh9d0pgqga/",
];

export interface ReelItem {
  id: string | null;
  permalink: string;
  caption: string;
  timestamp: string | null;
  /** Path on this API that serves the thumbnail, or null when there is none. */
  image_path: string | null;
}

interface Cache {
  at: number;
  items: ReelItem[];
  thumbs: Map<string, string>;
}
let cache: Cache | null = null;
let verified = false;

async function graph<T>(path: string, params: Record<string, string>): Promise<T> {
  const token = process.env["INSTAGRAM_ACCESS_TOKEN"];
  if (!token) throw new Error("not configured");
  const url = `${GRAPH}${path}?${new URLSearchParams({ ...params, access_token: token })}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`instagram ${res.status}`);
  return (await res.json()) as T;
}

async function refresh(): Promise<void> {
  const uid = process.env["INSTAGRAM_USER_ID"];
  if (!uid) throw new Error("not configured");
  if (!verified) {
    // Only ever show media from the brand's own account.
    const who = await graph<{ username?: string }>(`/${uid}`, { fields: "username" });
    if (who.username?.toLowerCase() !== ACCOUNT) throw new Error("unexpected account");
    verified = true;
  }
  const media = await graph<{
    data?: Array<{ id: string; media_product_type?: string; permalink?: string; thumbnail_url?: string; caption?: string; timestamp?: string }>;
  }>(`/${uid}/media`, { fields: "id,media_product_type,permalink,thumbnail_url,caption,timestamp", limit: "50" });
  const reels = (media.data ?? []).filter((m) => m.media_product_type === "REELS" && m.permalink).slice(0, 6);
  if (!reels.length) throw new Error("no reels");
  const thumbs = new Map<string, string>();
  cache = {
    at: Date.now(),
    thumbs,
    items: reels.map((m) => {
      if (m.thumbnail_url) thumbs.set(m.id, m.thumbnail_url);
      return {
        id: m.id,
        permalink: m.permalink as string,
        caption: (m.caption ?? "").slice(0, 140),
        timestamp: m.timestamp ?? null,
        image_path: m.thumbnail_url ? `/api/v1/reels/image/${m.id}` : null,
      };
    }),
  };
}

async function ensureFresh(): Promise<void> {
  if (cache && Date.now() - cache.at < FRESH_MS) return;
  try {
    await refresh();
  } catch (error) {
    // Keep whatever we last had. Never put the token or the upstream reply in a log line.
    console.warn("[instagram] refresh failed:", error instanceof Error ? error.message : "unknown");
  }
}

export async function getReels(): Promise<{ source: "instagram" | "fallback"; items: ReelItem[] }> {
  await ensureFresh();
  if (cache) return { source: "instagram", items: cache.items };
  return { source: "fallback", items: FALLBACK.map((permalink) => ({ id: null, permalink, caption: "", timestamp: null, image_path: null })) };
}

/** The thumbnail of one of the current Reels, or null. */
export async function getReelThumbnail(id: string): Promise<Response | null> {
  await ensureFresh();
  const url = cache?.thumbs.get(id);
  if (!url) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok || !res.body) return null;
  return new Response(res.body, {
    headers: {
      "Content-Type": res.headers.get("content-type") ?? "image/jpeg",
      "Cache-Control": "public, max-age=86400",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
