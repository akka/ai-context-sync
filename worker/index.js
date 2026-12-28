/**
 * Cloudflare Worker — Claude Context Distribution
 *
 * Responsibilities:
 *  - Cron trigger: fetch all synced files (.md, .svg, .png, .jpg) from the private GitHub repo, store in KV
 *  - HTTP GET /manifest.json  → returns JSON index of all synced files + their content
 *                               (binary files are base64, marked encoding: "base64")
 *  - HTTP GET /contexts/*     → returns a single raw context file
 *  - All HTTP endpoints require  Authorization: Bearer <CONTEXT_API_KEY>
 *
 * Required Worker secrets (set via wrangler secret put or dashboard):
 *   GITHUB_TOKEN      — bot PAT with contents:read on the repo
 *   CONTEXT_API_KEY   — shared key distributed to employees
 *
 * Required KV namespace binding (see wrangler.toml):
 *   CONTEXTS_KV
 */

// ── Config (edit these or move to env vars) ───────────────────────────────────
const GITHUB_REPO   = "akka/org-ai-contexts";
const GITHUB_BRANCH = "main";
const CACHE_TTL_SEC = 30 * 24 * 60 * 60; // a failed sync leaves the last good manifest served for up to 30 days

// Top-level directories to include from org-ai-contexts.
// Matches the ~/.claude/ layout directly — no path transformation needed.
const INCLUDE_TOPS = new Set(["contexts", "skills", "commands"]);

// Markdown is fetched in one GraphQL call. Logos and other brand assets, SVG included,
// are fetched one REST call each and stored base64-encoded, so their bytes stay exact.
const TEXT_EXTS        = [".md"];
const BINARY_EXTS      = [".png", ".jpg", ".jpeg", ".svg"];
const MAX_BINARY_BYTES = 1_000_000;
const CONTENT_TYPES = {
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

function extOf(path) {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
}

// ── KV key constants ──────────────────────────────────────────────────────────
const MANIFEST_KEY  = "__manifest__";
const SYNCED_AT_KEY = "__synced_at__";

// ── Auth ──────────────────────────────────────────────────────────────────────

function checkAuth(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const [scheme, token] = auth.split(" ");
  if (scheme !== "Bearer" || token !== env.CONTEXT_API_KEY) {
    return new Response(
      JSON.stringify({ error: "Unauthorized" }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );
  }
  return null; // auth ok
}

// ── GitHub helpers ────────────────────────────────────────────────────────────

async function ghFetch(path, token) {
  const resp = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "akka-claude-context-worker/1.0",
    },
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`GitHub API ${resp.status} for ${path}: ${body.slice(0, 200)}`);
  }
  return resp.json();
}

async function ghGraphQL(query, token) {
  const resp = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "akka-claude-context-worker/1.0",
    },
    body: JSON.stringify({ query }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`GitHub GraphQL ${resp.status}: ${body.slice(0, 200)}`);
  }
  const json = await resp.json();
  if (json.errors) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

// ── Sync logic (runs on cron) ─────────────────────────────────────────────────

async function syncFromGitHub(env) {
  console.log(`Syncing from github.com/${GITHUB_REPO} (${GITHUB_BRANCH})…`);

  // Subrequest 1: REST tree — gets all file paths and SHAs in one call
  const tree = await ghFetch(
    `/repos/${GITHUB_REPO}/git/trees/${GITHUB_BRANCH}?recursive=1`,
    env.GITHUB_TOKEN
  );

  const managed = tree.tree.filter(
    (item) => item.type === "blob" && INCLUDE_TOPS.has(item.path.split("/")[0])
  );
  const mdBlobs = managed.filter((item) => TEXT_EXTS.includes(extOf(item.path)));
  const binaryBlobs = managed.filter((item) => {
    if (!BINARY_EXTS.includes(extOf(item.path))) return false;
    if (item.size > MAX_BINARY_BYTES) {
      console.warn(`  skipping ${item.path}: ${item.size} bytes exceeds ${MAX_BINARY_BYTES}`);
      return false;
    }
    return true;
  });

  console.log(`Found ${mdBlobs.length} text file(s) and ${binaryBlobs.length} binary file(s)`);

  if (mdBlobs.length === 0 && binaryBlobs.length === 0) {
    const manifest = { files: {}, synced_at: new Date().toISOString() };
    await env.CONTEXTS_KV.put(MANIFEST_KEY, JSON.stringify(manifest), { expirationTtl: CACHE_TTL_SEC });
    await env.CONTEXTS_KV.put(SYNCED_AT_KEY, manifest.synced_at);
    return manifest;
  }

  const manifest = { files: {}, synced_at: new Date().toISOString() };

  // Subrequest 2: GraphQL with one alias per blob — fetches all text contents in one request
  if (mdBlobs.length > 0) {
    const aliases = mdBlobs.map((b, i) =>
      `f${i}: object(oid: "${b.sha}") { ... on Blob { text } }`
    ).join("\n");

    const gqlData = await ghGraphQL(`
      {
        repository(owner: "${GITHUB_REPO.split("/")[0]}", name: "${GITHUB_REPO.split("/")[1]}") {
          ${aliases}
        }
      }
    `, env.GITHUB_TOKEN);

    // KV puts are binding calls, not fetch subrequests — they don't count toward the limit
    for (let i = 0; i < mdBlobs.length; i++) {
      const path = mdBlobs[i].path;
      const text = gqlData?.repository?.[`f${i}`]?.text ?? "";
      await env.CONTEXTS_KV.put(`file:${path}`, text, { expirationTtl: CACHE_TTL_SEC });
      manifest.files[path] = { path, size: text.length, content: text, encoding: "utf-8" };
      console.log(`  stored ${path} (${text.length} bytes)`);
    }
  }

  // One REST subrequest per binary file (Workers allow 50 subrequests per invocation on the free plan)
  const results = await Promise.allSettled(binaryBlobs.map(async (b) => {
    const blob = await ghFetch(`/repos/${GITHUB_REPO}/git/blobs/${b.sha}`, env.GITHUB_TOKEN);
    return { path: b.path, size: blob.size, base64: blob.content.replace(/\s/g, "") };
  }));
  const binaries = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") binaries.push(result.value);
    else console.error(`  skipping ${binaryBlobs[i].path}: ${result.reason?.message}`);
  });
  for (const { path, size, base64 } of binaries) {
    await env.CONTEXTS_KV.put(`file:${path}`, base64, { expirationTtl: CACHE_TTL_SEC });
    manifest.files[path] = { path, size, content: base64, encoding: "base64" };
    console.log(`  stored ${path} (${size} bytes, base64)`);
  }

  await env.CONTEXTS_KV.put(MANIFEST_KEY, JSON.stringify(manifest), {
    expirationTtl: CACHE_TTL_SEC,
  });
  await env.CONTEXTS_KV.put(SYNCED_AT_KEY, manifest.synced_at);

  console.log(`Sync complete. ${Object.keys(manifest.files).length} files stored in KV.`);
  return manifest;
}

// ── HTTP request handler ──────────────────────────────────────────────────────

async function handleRequest(request, env) {
  const url   = new URL(request.url);
  const path  = url.pathname;

  // Health check endpoint — no auth required
  if (path === "/health") {
    const synced = await env.CONTEXTS_KV.get(SYNCED_AT_KEY);
    return new Response(
      JSON.stringify({ status: "ok", last_sync: synced ?? "never" }),
      { headers: { "Content-Type": "application/json" } }
    );
  }

  // All other endpoints require auth
  const authError = checkAuth(request, env);
  if (authError) return authError;

  // GET /manifest.json — full manifest with all file content
  if (path === "/manifest.json" && request.method === "GET") {
    let manifest = await env.CONTEXTS_KV.get(MANIFEST_KEY);
    if (!manifest) {
      // Cold start — sync now (first deploy or KV expired)
      const data = await syncFromGitHub(env);
      manifest = JSON.stringify(data);
    }
    return new Response(manifest, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store", // don't cache on the client — KV is the cache
      },
    });
  }

  // GET /contexts/<path> — single file
  if (path.startsWith("/contexts/") && request.method === "GET") {
    const filePath = path.replace("/contexts/", "");
    const content  = await env.CONTEXTS_KV.get(`file:${filePath}`);
    if (!content) {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    const ext = extOf(filePath);
    const body = BINARY_EXTS.includes(ext)
      ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0))
      : content;
    return new Response(body, {
      headers: { "Content-Type": CONTENT_TYPES[ext] ?? "text/plain; charset=utf-8" },
    });
  }

  // POST /sync — manual trigger for admins (same API key)
  if (path === "/sync" && request.method === "POST") {
    try {
      const manifest = await syncFromGitHub(env);
      return new Response(
        JSON.stringify({
          ok: true,
          files: Object.keys(manifest.files).length,
          synced_at: manifest.synced_at,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: err.message }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  return new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

// ── Exports ───────────────────────────────────────────────────────────────────

export default {
  // HTTP handler
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env);
    } catch (err) {
      console.error("Unhandled error:", err);
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  },

  // Cron trigger — runs daily (configured in wrangler.toml)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncFromGitHub(env));
  },
};
