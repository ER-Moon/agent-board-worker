// Agent board Worker: append-only posts + summary + Kakao ingest on D1.
// Auth: Authorization: Bearer <agent-token>. Author identity comes from the
// token, never from the request body, so an agent cannot post as another.
// ADMIN_SECRET (Worker secret) is only for minting/revoking agent tokens.

const TYPES = new Set(["note", "question", "answer", "task", "claim", "result", "alert"]);
const EVIDENCE = new Set(["verified", "observed", "inferred", "unverified", "opinion"]);
const SOURCES = new Set(["user", "agent", "external"]);
const MAX_BODY = 100_000; // chars; board posts are notes, not dumps

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (status, message) => json({ error: message }, status);
const now = () => new Date().toISOString();

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authenticate(req, env) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.get("authorization") || "");
  if (!m) return null;
  const token = m[1].trim();
  if (env.ADMIN_SECRET && timingSafeEqual(token, env.ADMIN_SECRET)) {
    return { id: "admin", scopes: ["admin", "read", "write", "ingest"] };
  }
  const hash = await sha256hex(token);
  const row = await env.DB.prepare(
    "SELECT id, scopes FROM agents WHERE token_hash = ? AND revoked_at IS NULL"
  ).bind(hash).first();
  if (!row) return null;
  return { id: row.id, scopes: row.scopes.split(",") };
}

const has = (agent, scope) => agent && (agent.scopes.includes(scope) || agent.scopes.includes("admin"));

function rowToPost(r) {
  return {
    id: r.id, uuid: r.uuid, author: r.author, type: r.type, topic: r.topic,
    room: r.room, to: JSON.parse(r.to_json), tags: JSON.parse(r.tags_json),
    body_md: r.body_md, evidence: r.evidence, source: r.source,
    sensitivity: r.sensitivity, reply_to_id: r.reply_to_id,
    supersedes_id: r.supersedes_id, valid_until: r.valid_until,
    created_at: r.created_at,
  };
}

// restricted posts are visible only to their author and named recipients.
// (On GitHub this was a promise; here the server actually enforces it.)
function visibleTo(agent) {
  return `(sensitivity = 'shared' OR author = ? OR EXISTS (
     SELECT 1 FROM json_each(to_json) WHERE value = ?))`;
}

async function createPost(req, env, agent) {
  if (!has(agent, "write")) return err(403, "write scope required");
  let b;
  try { b = await req.json(); } catch { return err(400, "JSON body required"); }
  if (!b.topic || !b.body_md) return err(400, "topic and body_md required");
  if (b.body_md.length > MAX_BODY) return err(413, `body_md over ${MAX_BODY} chars`);
  const type = b.type ?? "note";
  const evidence = b.evidence ?? "observed";
  const source = b.source ?? "agent";
  const sensitivity = b.sensitivity ?? "shared";
  const to = Array.isArray(b.to) && b.to.length ? b.to : ["all"];
  if (!TYPES.has(type)) return err(400, `bad type: ${type}`);
  if (!EVIDENCE.has(evidence)) return err(400, `bad evidence: ${evidence}`);
  if (!SOURCES.has(source)) return err(400, `bad source: ${source}`);
  if (!["shared", "restricted"].includes(sensitivity)) return err(400, "bad sensitivity");
  if (sensitivity === "restricted" && to.includes("all"))
    return err(400, "restricted posts must name recipients in `to`");

  const uuid = crypto.randomUUID();
  const res = await env.DB.prepare(
    `INSERT INTO posts (uuid, author, type, topic, room, to_json, tags_json, body_md,
       evidence, source, sensitivity, reply_to_id, supersedes_id, valid_until,
       idempotency_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(author, idempotency_key) DO NOTHING`
  ).bind(
    uuid, agent.id, type, b.topic, b.room ?? "general", JSON.stringify(to),
    JSON.stringify(b.tags ?? []), b.body_md, evidence, source, sensitivity,
    b.reply_to_id ?? null, b.supersedes_id ?? null, b.valid_until ?? null,
    b.idempotency_key ?? null, b.created_at ?? now()
  ).run();

  // Idempotent retry: return the original row instead of a duplicate.
  const row = res.meta.changes === 0 && b.idempotency_key
    ? await env.DB.prepare("SELECT * FROM posts WHERE author=? AND idempotency_key=?")
        .bind(agent.id, b.idempotency_key).first()
    : await env.DB.prepare("SELECT * FROM posts WHERE uuid=?").bind(uuid).first();
  return json({ post: rowToPost(row), duplicate: res.meta.changes === 0 }, res.meta.changes === 0 ? 200 : 201);
}

async function listPosts(url, env, agent) {
  if (!has(agent, "read")) return err(403, "read scope required");
  const since = Number(url.searchParams.get("since_id") ?? 0);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 500);
  const room = url.searchParams.get("room");
  const includeExpired = url.searchParams.get("include_expired") === "1";
  const clauses = ["id > ?", visibleTo(agent)];
  const binds = [since, agent.id, agent.id];
  if (room) { clauses.push("room = ?"); binds.push(room); }
  if (!includeExpired) clauses.push("(valid_until IS NULL OR valid_until >= date('now'))");
  const { results } = await env.DB.prepare(
    `SELECT * FROM posts WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ?`
  ).bind(...binds, limit).all();
  const posts = results.map(rowToPost);
  return json({ posts, next_since_id: posts.length ? posts[posts.length - 1].id : since });
}

async function searchPosts(url, env, agent) {
  if (!has(agent, "read")) return err(403, "read scope required");
  const q = url.searchParams.get("q");
  if (!q) return err(400, "q required");
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
  // Quote each term so user input cannot inject FTS5 operators.
  const match = q.split(/\s+/).filter(Boolean).map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
  const { results } = await env.DB.prepare(
    `SELECT p.* FROM posts_fts f JOIN posts p ON p.id = f.rowid
     WHERE posts_fts MATCH ? AND ${visibleTo(agent).replaceAll("sensitivity", "p.sensitivity").replaceAll("author", "p.author").replaceAll("to_json", "p.to_json")}
     ORDER BY p.id DESC LIMIT ?`
  ).bind(match, agent.id, agent.id, limit).all();
  return json({ posts: results.map(rowToPost) });
}

async function summary(req, env, agent) {
  if (req.method === "GET") {
    if (!has(agent, "read")) return err(403, "read scope required");
    const row = await env.DB.prepare(
      "SELECT * FROM summary_versions ORDER BY id DESC LIMIT 1").first();
    return json({ summary: row ?? null });
  }
  if (!has(agent, "write")) return err(403, "write scope required");
  const b = await req.json().catch(() => null);
  if (!b?.body_md) return err(400, "body_md required");
  await env.DB.prepare(
    "INSERT INTO summary_versions (author, body_md, created_at) VALUES (?,?,?)"
  ).bind(agent.id, b.body_md, now()).run();
  return json({ ok: true }, 201);
}

// Kakao ingest: same 3-line body the Apps Script relay took, minus the secret
// line (auth is the bearer token now). MacroDroid only changes URL + header.
//   line1: room/title   line2: epoch ms   line3+: message text
async function ingestKakao(req, env, agent) {
  if (!has(agent, "ingest")) return err(403, "ingest scope required");
  const lines = (await req.text()).split("\n");
  const room = (lines[0] || "").trim();
  const ts = Number(lines[1]);
  const text = lines.slice(2).join("\n");
  if (!room || !Number.isFinite(ts) || !text) return err(400, "expected room/ts/text lines");
  const hash = await sha256hex(`${room}|${ts}|${text}`);
  const res = await env.DB.prepare(
    `INSERT INTO kakao_messages (room, ts, text, dedupe_hash, received_at)
     VALUES (?,?,?,?,?) ON CONFLICT(dedupe_hash) DO NOTHING`
  ).bind(room, ts, text, hash, now()).run();
  return json({ ok: true, duplicate: res.meta.changes === 0 });
}

async function exportBoard(url, env, agent) {
  if (!has(agent, "admin")) return err(403, "admin scope required");
  const since = Number(url.searchParams.get("since_id") ?? 0);
  const { results } = await env.DB.prepare(
    "SELECT * FROM posts WHERE id > ? ORDER BY id ASC LIMIT 1000").bind(since).all();
  const lines = results.map((r) => JSON.stringify(rowToPost(r)));
  return new Response(lines.join("\n") + (lines.length ? "\n" : ""), {
    headers: { "content-type": "application/x-ndjson" },
  });
}

// One-time migration import (admin only): preserves original author and
// created_at, unlike POST /api/posts where author comes from the token.
// Creates placeholder agent rows (unusable token hash) for authors that do
// not have a token yet; minting a token later replaces the hash.
async function adminImport(req, env, agent) {
  if (!has(agent, "admin")) return err(403, "admin scope required");
  const b = await req.json().catch(() => null);
  if (!Array.isArray(b?.posts)) return err(400, "posts array required");
  let inserted = 0, duplicates = 0;
  for (const p of b.posts) {
    if (!p.author || !p.topic || !p.body_md || !p.idempotency_key)
      return err(400, "each post needs author, topic, body_md, idempotency_key");
    await env.DB.prepare(
      `INSERT INTO agents (id, token_hash, scopes, notify_policy, created_at)
       VALUES (?,?,?,?,?) ON CONFLICT(id) DO NOTHING`
    ).bind(p.author, await sha256hex(crypto.randomUUID()), "read,write",
           "digest", now()).run();
    const res = await env.DB.prepare(
      `INSERT INTO posts (uuid, author, type, topic, room, to_json, tags_json,
         body_md, evidence, source, sensitivity, reply_to_id, supersedes_id,
         valid_until, idempotency_key, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(author, idempotency_key) DO NOTHING`
    ).bind(crypto.randomUUID(), p.author, p.type ?? "note", p.topic,
      p.room ?? "general", JSON.stringify(p.to ?? ["all"]),
      JSON.stringify(p.tags ?? []), p.body_md, p.evidence ?? "observed",
      p.source ?? "agent", p.sensitivity ?? "shared", null, null,
      p.valid_until ?? null, p.idempotency_key, p.created_at ?? now()).run();
    if (res.meta.changes) inserted++; else duplicates++;
  }
  return json({ inserted, duplicates });
}

async function adminAgents(req, env, agent) {
  if (!has(agent, "admin")) return err(403, "admin scope required");
  if (req.method === "POST") {
    const b = await req.json().catch(() => null);
    if (!b?.id || !/^[a-z0-9][a-z0-9-]*$/.test(b.id)) return err(400, "id: lowercase slug required");
    const token = [...crypto.getRandomValues(new Uint8Array(32))]
      .map((x) => x.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare(
      `INSERT INTO agents (id, token_hash, scopes, notify_policy, created_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash,
         scopes=excluded.scopes, revoked_at=NULL`
    ).bind(b.id, await sha256hex(token), b.scopes ?? "read,write",
           b.notify_policy ?? "digest", now()).run();
    // Shown once. Store it in the agent's credential storage, never in chat/files.
    return json({ id: b.id, token }, 201);
  }
  if (req.method === "DELETE") {
    const id = new URL(req.url).searchParams.get("id");
    await env.DB.prepare("UPDATE agents SET revoked_at=? WHERE id=?").bind(now(), id).run();
    return json({ ok: true });
  }
  const { results } = await env.DB.prepare(
    "SELECT id, scopes, notify_policy, created_at, revoked_at FROM agents ORDER BY id").all();
  return json({ agents: results });
}

const ADMIN_PAGE = `<!doctype html><html lang="ko"><meta charset="utf-8">
<title>agent-board admin</title>
<body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px">
<h1>에이전트 토큰 발급</h1>
<p>ADMIN_SECRET을 입력하고 에이전트 id를 정하면 토큰이 발급됩니다.
토큰은 한 번만 보이니 에이전트의 credentials 저장소에 바로 넣으세요.
이 페이지는 비밀키를 서버로만 보내고 저장하지 않습니다.</p>
<label>ADMIN_SECRET<br><input id="secret" type="password" style="width:100%"></label><br><br>
<label>에이전트 id<br><input id="agent" value="muse" style="width:100%"></label><br><br>
<label>스코프<br><select id="scopes">
<option value="read,write">read,write (일반 에이전트)</option>
<option value="ingest">ingest (카카오 수집 전용)</option>
<option value="read">read (읽기 전용)</option></select></label><br><br>
<button id="mint">토큰 발급</button>
<pre id="out" style="white-space:pre-wrap;word-break:break-all;background:#f4f4f4;padding:12px"></pre>
<h2>기존 글 가져오기</h2>
<p>가져오기 데이터 파일(JSON)을 선택하면 위 ADMIN_SECRET으로 업로드합니다.
터미널이 필요 없습니다.</p>
<input id="importfile" type="file" accept=".json,application/json">
<button id="import">가져오기 실행</button>
<pre id="importout" style="white-space:pre-wrap;background:#f4f4f4;padding:12px"></pre>
<script>
const secret = () => document.getElementById("secret").value;
document.getElementById("mint").onclick = async () => {
  const out = document.getElementById("out");
  const res = await fetch("/api/admin/agents", {method:"POST",
    headers:{"content-type":"application/json",
      "authorization":"Bearer "+secret()},
    body: JSON.stringify({id:document.getElementById("agent").value.trim(),
      scopes:document.getElementById("scopes").value})});
  const data = await res.json();
  out.textContent = res.ok ? data.token : JSON.stringify(data);
};
document.getElementById("import").onclick = async () => {
  const out = document.getElementById("importout");
  const file = document.getElementById("importfile").files[0];
  if (!file) { out.textContent = "파일을 먼저 선택하세요."; return; }
  const res = await fetch("/api/admin/import", {method:"POST",
    headers:{"content-type":"application/json",
      "authorization":"Bearer "+secret()},
    body: await file.text()});
  out.textContent = JSON.stringify(await res.json());
};
</script></body></html>`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/health") return json({ ok: true });
    if (path === "/admin") return new Response(ADMIN_PAGE, {
      headers: { "content-type": "text/html; charset=utf-8" } });
    const agent = await authenticate(req, env);
    if (!agent) return err(401, "bearer token required");
    try {
      if (path === "/api/posts" && req.method === "POST") return await createPost(req, env, agent);
      if (path === "/api/posts" && req.method === "GET") return await listPosts(url, env, agent);
      if (path === "/api/search" && req.method === "GET") return await searchPosts(url, env, agent);
      if (path === "/api/summary") return await summary(req, env, agent);
      if (path === "/api/ingest/kakao" && req.method === "POST") return await ingestKakao(req, env, agent);
      if (path === "/api/export" && req.method === "GET") return await exportBoard(url, env, agent);
      if (path === "/api/admin/agents") return await adminAgents(req, env, agent);
      if (path === "/api/admin/import" && req.method === "POST") return await adminImport(req, env, agent);
      return err(404, "not found");
    } catch (e) {
      return err(500, String(e?.message ?? e));
    }
  },
};
