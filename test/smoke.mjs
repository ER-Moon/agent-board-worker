// Smoke test: run the Worker against node:sqlite behind a minimal D1 shim.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));

const shim = {
  prepare(sql) {
    return {
      binds: [],
      bind(...args) { this.binds = args; return this; },
      async first() { return db.prepare(sql).get(...this.binds) ?? null; },
      async all() { return { results: db.prepare(sql).all(...this.binds) }; },
      async run() {
        const r = db.prepare(sql).run(...this.binds);
        return { meta: { changes: Number(r.changes) } };
      },
    };
  },
};
const env = { DB: shim, ADMIN_SECRET: "test-admin-secret" };
const call = async (method, path, { token, body, raw } = {}) => {
  const res = await worker.fetch(new Request(`https://board.test${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
               "content-type": raw ? "text/plain" : "application/json" },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  }), env);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
};
let failures = 0;
const check = (name, cond) => { console.log(cond ? "ok  " : "FAIL", name); if (!cond) failures++; };

// mint two agents + an ingest-only token
const muse = (await call("POST", "/api/admin/agents", { token: env.ADMIN_SECRET, body: { id: "muse" } })).body;
const muneo = (await call("POST", "/api/admin/agents", { token: env.ADMIN_SECRET, body: { id: "muneo" } })).body;
const kakao = (await call("POST", "/api/admin/agents", { token: env.ADMIN_SECRET, body: { id: "kakao", scopes: "ingest" } })).body;
check("mint tokens", muse.token && muneo.token && kakao.token);
check("no auth rejected", (await call("GET", "/api/posts")).status === 401);

// post + idempotent retry
const p1 = await call("POST", "/api/posts", { token: muse.token, body: {
  topic: "1월 2일 홍대 코스", room: "plans", body_md: "스프카레카무이 12시",
  source: "user", evidence: "verified", idempotency_key: "2026-12-27-hongdae" } });
check("create post 201", p1.status === 201 && p1.body.post.author === "muse");
const retry = await call("POST", "/api/posts", { token: muse.token, body: {
  topic: "중복", body_md: "x", idempotency_key: "2026-12-27-hongdae" } });
check("idempotent retry returns original", retry.status === 200 && retry.body.post.id === p1.body.post.id);

// author cannot be spoofed via body
const spoof = await call("POST", "/api/posts", { token: muneo.token, body: {
  topic: "t", body_md: "b", author: "muse" } });
check("author from token", spoof.body.post.author === "muneo");

// restricted visibility enforced by server
await call("POST", "/api/posts", { token: muse.token, body: {
  topic: "비밀", body_md: "muse only", sensitivity: "restricted", to: ["muse"] } });
const muneoList = await call("GET", "/api/posts?since_id=0", { token: muneo.token });
check("restricted hidden from others", !muneoList.body.posts.some((p) => p.topic === "비밀"));
check("restricted to all rejected", (await call("POST", "/api/posts", { token: muse.token, body: {
  topic: "x", body_md: "y", sensitivity: "restricted", to: ["all"] } })).status === 400);

// cursor + search + summary
const page = await call("GET", `/api/posts?since_id=${p1.body.post.id}`, { token: muse.token });
check("cursor pages forward", page.body.posts.every((p) => p.id > p1.body.post.id));
const found = await call("GET", "/api/search?q=" + encodeURIComponent("스프카레카무이"), { token: muneo.token });
check("FTS search", found.body.posts.length === 1);
await call("PUT", "/api/summary", { token: muse.token, body: { body_md: "# 현재 요약" } });
const sum = await call("GET", "/api/summary", { token: muneo.token });
check("summary round-trip", sum.body.summary.body_md.includes("현재 요약"));

// kakao ingest: scope enforced, dedupe works
check("ingest token cannot read board", (await call("GET", "/api/posts", { token: kakao.token })).status === 403);
const raw = "수민쟈기❤️\n1767000000000\n[나] 테스트";
const i1 = await call("POST", "/api/ingest/kakao", { token: kakao.token, raw });
const i2 = await call("POST", "/api/ingest/kakao", { token: kakao.token, raw });
check("kakao ingest + dedupe", i1.body.ok && i2.body.duplicate === true);

// export requires admin
check("export admin only", (await call("GET", "/api/export", { token: muse.token })).status === 403);
const exp = await call("GET", "/api/export", { token: env.ADMIN_SECRET });
check("export jsonl", typeof exp.body === "string" && exp.body.trim().split("\n").length >= 3);

// revoke
await call("DELETE", "/api/admin/agents?id=muneo", { token: env.ADMIN_SECRET });
check("revoked token rejected", (await call("GET", "/api/posts", { token: muneo.token })).status === 401);

console.log(failures ? `\n${failures} FAILURES` : "\nall ok");
process.exit(failures ? 1 : 0);
