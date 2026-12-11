import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { NextRequest, NextResponse } = require("next/server");
const src = fileURLToPath(new URL("../src/", import.meta.url));
const origin = "https://hub.example.test";
const base = "/api/routine/google-tasks";
const scope = "https://www.googleapis.com/auth/tasks.readonly";

function harness() {
  const jar = new Map();
  const writes = [];
  const exchanges = [];
  const session = { user: { id: "one" } };
  let clock = Date.now();
  const client = {
    auth: { getUser: async () => ({ data: session }) },
    from(table) {
      assert.equal(table, "routine_google_connections");
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: null, error: null }),
        async upsert(record) { writes.push(record); return { error: null }; },
      };
      return query;
    },
  };
  const env = {
    NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: origin, GOOGLE_TASKS_CLIENT_ID: "fixture-client",
    GOOGLE_TASKS_CLIENT_SECRET: "fixture-secret", GOOGLE_TASKS_TOKEN_ENCRYPTION_KEY: "fixture-encryption",
  };
  const globals = vm.createContext({
    Buffer, URL, URLSearchParams, Headers, console, process: { env },
    Date: class extends Date { static now() { return clock; } },
    async fetch(url, options) {
      assert.equal(String(url), "https://oauth2.googleapis.com/token");
      assert.equal(options.method, "POST");
      assert.equal(options.body.get("redirect_uri"), origin + base + "/callback");
      exchanges.push(options.body.get("code"));
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", scope, token_type: "Bearer" });
    },
  });
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename);
    const code = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    const localRequire = (name) => {
      if (name === "@/lib/supabase/server") return { createClient: async () => client };
      if (name === "next/server") return { NextResponse, NextRequest };
      if (name.startsWith("@/")) return load(resolve(src, name.slice(2) + ".ts"));
      if (name.startsWith(".")) return load(resolve(dirname(filename), name + ".ts"));
      if (name === "node:crypto") return require(name);
      throw new Error("Unexpected test dependency: " + name);
    };
    vm.runInContext(`(function(require, module, exports) {${code}\n})`, globals, {filename})(localRequire, mod, mod.exports);
    modules.set(filename, mod.exports);
    return mod.exports;
  }
  const connect = load(resolve(src, "app" + base + "/connect/route.ts")).GET;
  const callback = load(resolve(src, "app" + base + "/callback/route.ts")).GET;
  async function visit(pathname, params, host = origin) {
    const url = new URL(base + "/" + pathname, host);
    url.search = new URLSearchParams(params).toString();
    const cookies = [...jar.values()].filter(c => c.host === url.host && url.pathname.startsWith(c.path) && clock < c.deadline);
    const request = new NextRequest(url, { headers: { cookie: cookies.map(c => c.name + "=" + c.value).join("; ") } });
    const response = await (pathname === "connect" ? connect : callback)(request);
    for (const cookie of response.cookies.getAll()) {
      const key = [url.host, cookie.path, cookie.name].join("|");
      jar.set(key, { ...cookie, host: url.host, deadline: cookie.maxAge === undefined ? Number(cookie.expires ?? Infinity) : clock + 1000 * cookie.maxAge });
    }
    return { location: new URL(response.headers.get("location")), cookies: response.cookies.getAll() };
  }
  return {
    jar, writes, exchanges, session, advance: ms => { clock += ms; },
    start: (host = origin) => visit("connect", {}, host),
    finish: (state, extra = {}) => visit("callback", { state, code: "fixture-code", ...extra }),
  };
}

test("two independently initiated consents can finish in reverse order, once each", async () => {
  const h = harness();
  const a = await h.start();
  const b = await h.start();
  for (const attempt of [a, b]) {
    assert.equal(attempt.location.origin, "https://accounts.google.com");
    assert.equal(attempt.location.searchParams.get("scope"), scope);
    assert.equal(attempt.location.searchParams.get("redirect_uri"), origin + base + "/callback");
    assert.equal(attempt.cookies.length, 1);
    const cookie = attempt.cookies[0];
    assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === "lax");
    assert.equal(cookie.path, base);
    assert.ok(cookie.maxAge > 600 && cookie.maxAge <= 1800);
  }
  const states = [b, a].map(attempt => attempt.location.searchParams.get("state"));
  assert.notEqual(states[0], states[1]);
  h.advance(12 * 60_000);
  for (const state of states) {
    assert.equal((await h.finish(state)).location.searchParams.get("google"), "connected");
    assert.ok((await h.finish(state)).location.searchParams.has("google_error"));
  }
  assert.equal(h.writes.length, 2);
  assert.equal(h.exchanges.length, 2);
  for (const record of h.writes) {
    assert.equal(record.user_id, "one");
    assert.equal(record.scope, scope);
    assert.notEqual(record.encrypted_refresh_token, "fixture-refresh");
  }
});

test("a stale callback or declined consent cannot consume another open attempt", async () => {
  const h = harness();
  const first = (await h.start()).location.searchParams.get("state");
  const second = (await h.start()).location.searchParams.get("state");
  assert.ok((await h.finish("invalid")).location.searchParams.has("google_error"));
  assert.ok((await h.finish(first, { code: "", error: "access_denied" })).location.searchParams.has("google_error"));
  assert.equal(h.exchanges.length, 0);
  assert.equal((await h.finish(second)).location.searchParams.get("google"), "connected");
  assert.equal(h.writes.length, 1);
});

test("expired consent requires a fresh attempt and never writes a connection", async () => {
  const h = harness();
  const attempt = await h.start();
  h.advance((attempt.cookies[0].maxAge + 1) * 1000);
  assert.ok((await h.finish(attempt.location.searchParams.get("state"))).location.searchParams.has("google_error"));
  assert.equal(h.writes.length, 0);
  assert.equal(h.exchanges.length, 0);
  const retry = await h.start();
  assert.equal((await h.finish(retry.location.searchParams.get("state"))).location.searchParams.get("google"), "connected");
});

test("connect at a deployment alias returns to the configured Hub before issuing any cookie", async () => {
  const h = harness();
  const response = await h.start("https://preview.example.test");
  assert.equal(response.location.href, origin + base + "/connect");
  assert.equal(response.cookies.length, 0);
  assert.equal(h.exchanges.length, 0);
});

test("authorization belongs to the same authenticated Hub user that opened it", async () => {
  const h = harness();
  const state = (await h.start()).location.searchParams.get("state");
  h.session.user = { id: "different" };
  const result = await h.finish(state);
  assert.ok(result.location.searchParams.has("google_error"));
  assert.equal(h.exchanges.length, 0);
  assert.equal(h.writes.length, 0);
});

test("an in-flight consent from the previous deployment can finish once before its cookie expires", async () => {
  const h = harness();
  const name = "hub_vz_google_tasks_state";
  const state = "ab".repeat(24);
  const host = new URL(origin).host;
  h.jar.set([host, "/", name].join("|"), { name, value: state, host, path: "/", deadline: Date.now() + 600_000 });
  assert.equal((await h.finish(state)).location.searchParams.get("google"), "connected");
  assert.ok((await h.finish(state)).location.searchParams.has("google_error"));
  assert.equal(h.writes.length, 1);
});
