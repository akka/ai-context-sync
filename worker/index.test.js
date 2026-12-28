import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
const MD = "# skill\n";

function blob(path, sha, size) {
  return { type: "blob", path, sha, size };
}

function fakeGitHub({ failShas = [] } = {}) {
  const tree = {
    tree: [
      blob("skills/m/SKILL.md", "md1", MD.length),
      blob("skills/m/assets/logo.png", "png1", PNG.length),
      blob("skills/m/assets/logo.svg", "svg1", SVG.length),
      blob("skills/m/assets/huge.png", "big1", 5_000_000),
      blob("skills/m/assets/run.exe", "exe1", 10),
      blob("README.md", "readme1", 5),
    ],
  };
  const blobs = {
    png1: PNG.toString("base64").replace(/(.{8})/g, "$1\n"),
    svg1: Buffer.from(SVG).toString("base64"),
  };
  return async (url) => {
    if (url.includes("/git/trees/")) return { ok: true, json: async () => tree };
    if (url.includes("/graphql")) {
      return { ok: true, json: async () => ({ data: { repository: { f0: { text: MD } } } }) };
    }
    const sha = url.split("/git/blobs/")[1];
    if (failShas.includes(sha)) return { ok: false, status: 502, text: async () => "bad gateway" };
    return { ok: true, json: async () => ({ content: blobs[sha], encoding: "base64", size: 0 }) };
  };
}

function fakeEnv() {
  const store = new Map();
  const ttls = new Map();
  return {
    GITHUB_TOKEN: "t",
    CONTEXT_API_KEY: "key",
    ttls,
    CONTEXTS_KV: {
      put: async (k, v, options) => {
        store.set(k, v);
        ttls.set(k, options?.expirationTtl);
      },
      get: async (k) => store.get(k) ?? null,
    },
  };
}

const SEVEN_DAYS_SEC = 7 * 24 * 60 * 60;

function rateLimitedGitHub() {
  return async () => ({ ok: false, status: 403, text: async () => "API rate limit exceeded" });
}

function postSync(env) {
  return worker.fetch(
    new Request("https://worker.test/sync", { method: "POST", headers: { Authorization: "Bearer key" } }),
    env,
    {}
  );
}

function request(path, key = "key") {
  return new Request(`https://worker.test${path}`, { headers: { Authorization: `Bearer ${key}` } });
}

async function syncedManifest(env) {
  const res = await worker.fetch(request("/manifest.json"), env, {});
  return res.json();
}

test("manifest carries markdown as text and assets as base64", async () => {
  globalThis.fetch = fakeGitHub();
  const { files } = await syncedManifest(fakeEnv());

  assert.deepEqual(Object.keys(files).sort(), [
    "skills/m/SKILL.md",
    "skills/m/assets/logo.png",
    "skills/m/assets/logo.svg",
  ]);
  assert.equal(files["skills/m/SKILL.md"].encoding, "utf-8");
  assert.equal(files["skills/m/SKILL.md"].content, MD);
  assert.equal(files["skills/m/assets/logo.png"].encoding, "base64");
  assert.ok(Buffer.from(files["skills/m/assets/logo.png"].content, "base64").equals(PNG));
  assert.equal(Buffer.from(files["skills/m/assets/logo.svg"].content, "base64").toString(), SVG);
});

test("assets over the size cap and unsupported types are skipped", async () => {
  globalThis.fetch = fakeGitHub();
  const { files } = await syncedManifest(fakeEnv());

  assert.equal("skills/m/assets/huge.png" in files, false);
  assert.equal("skills/m/assets/run.exe" in files, false);
  assert.equal("README.md" in files, false);
});

test("a failed asset download is skipped and the rest of the sync completes", async () => {
  globalThis.fetch = fakeGitHub({ failShas: ["png1"] });
  const { files } = await syncedManifest(fakeEnv());

  assert.equal("skills/m/assets/logo.png" in files, false);
  assert.equal(files["skills/m/SKILL.md"].content, MD);
  assert.ok("skills/m/assets/logo.svg" in files);
});

test("single-file endpoint returns exact bytes with the right content type", async () => {
  globalThis.fetch = fakeGitHub();
  const env = fakeEnv();
  await syncedManifest(env);

  const png = await worker.fetch(request("/contexts/skills/m/assets/logo.png"), env, {});
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.ok(Buffer.from(await png.arrayBuffer()).equals(PNG));

  const svg = await worker.fetch(request("/contexts/skills/m/assets/logo.svg"), env, {});
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.equal(await svg.text(), SVG);

  const md = await worker.fetch(request("/contexts/skills/m/SKILL.md"), env, {});
  assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(await md.text(), MD);
});

test("requests without the API key are rejected", async () => {
  const res = await worker.fetch(request("/manifest.json", "wrong"), fakeEnv(), {});
  assert.equal(res.status, 401);
});

test("a failed sync keeps serving the last good manifest", async () => {
  const env = fakeEnv();
  globalThis.fetch = fakeGitHub();
  const before = await syncedManifest(env);

  globalThis.fetch = rateLimitedGitHub();
  const failed = await postSync(env);
  assert.equal(failed.status, 500);

  const after = await syncedManifest(env);
  assert.deepEqual(after, before);
});

test("cached manifest and files outlive an outage of several days", async () => {
  const env = fakeEnv();
  globalThis.fetch = fakeGitHub();
  await syncedManifest(env);

  assert.ok(env.ttls.get("__manifest__") >= SEVEN_DAYS_SEC);
  for (const [key, ttl] of env.ttls) {
    if (key.startsWith("file:")) assert.ok(ttl >= SEVEN_DAYS_SEC, key);
  }
});
