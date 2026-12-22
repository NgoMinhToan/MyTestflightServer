import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { isPrivateAddress } from "../src/mcp/remote-fetch";
import { makeApk } from "./apk-fixtures";
import { TEST_MANAGEMENT_KEY, createHarness } from "./harness";

const APK = "application/vnd.android.package-archive";
const BASE = "https://tf.example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let rpcId = 0;

async function rpc(
  app: FastifyInstance,
  method: string,
  params: unknown,
  headers: Record<string, string> = { "x-management-key": TEST_MANAGEMENT_KEY },
) {
  rpcId += 1;
  const response = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    payload: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });
  return response;
}

async function callTool(
  app: FastifyInstance,
  name: string,
  args: Record<string, unknown> = {},
  headers?: Record<string, string>,
) {
  const response = await rpc(app, "tools/call", { name, arguments: args }, headers);
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as {
    result: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };
  };
  return body.result;
}

async function oauthLogin(app: FastifyInstance): Promise<{
  clientId: string;
  access: string;
  refresh: string;
}> {
  const registered = await app.inject({
    method: "POST",
    url: "/oauth/register",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }),
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const clientId = registered.json().client_id as string;

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "testflight",
  });

  const page = await app.inject({ method: "GET", url: `/oauth/authorize?${authorize}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Claude/);
  assert.match(page.body, /name="management_key"/);

  const wrong = new URLSearchParams(authorize);
  wrong.set("management_key", "nope");
  const rejected = await app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: wrong.toString(),
  });
  assert.equal(rejected.statusCode, 401);
  assert.match(rejected.body, /không đúng/);

  const right = new URLSearchParams(authorize);
  right.set("management_key", TEST_MANAGEMENT_KEY);
  const approved = await app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: right.toString(),
  });
  assert.equal(approved.statusCode, 302);
  const location = new URL(approved.headers.location as string);
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("state"), "xyz");
  const code = location.searchParams.get("code")!;

  const badVerifier = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: randomBytes(32).toString("base64url"),
    }).toString(),
  });
  assert.equal(badVerifier.statusCode, 400);
  assert.equal(badVerifier.json().error, "invalid_grant");

  const exchange = () =>
    app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString(),
    });
  const token = await exchange();
  assert.equal(token.statusCode, 200, token.body);
  const tokens = token.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.expires_in > 0);

  const replay = await exchange();
  assert.equal(replay.statusCode, 400, "authorization codes are single use");

  return { clientId, access: tokens.access_token, refresh: tokens.refresh_token };
}

test("unauthenticated /mcp points clients at the OAuth metadata", async (t) => {
  const { app } = await createHarness(t, { publicBaseUrl: BASE });
  const response = await rpc(app, "initialize", {}, {});
  assert.equal(response.statusCode, 401);
  assert.equal(
    response.headers["www-authenticate"],
    `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="testflight"`,
  );

  const resource = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" });
  assert.deepEqual(resource.json().authorization_servers, [BASE]);
  assert.equal(resource.json().resource, `${BASE}/mcp`);

  const server = await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
  const metadata = server.json();
  assert.equal(metadata.issuer, BASE);
  assert.equal(metadata.registration_endpoint, `${BASE}/oauth/register`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
});

test("base URL falls back to forwarded headers", async (t) => {
  const { app } = await createHarness(t);
  const response = await app.inject({
    method: "GET",
    url: "/.well-known/oauth-authorization-server",
    headers: { "x-forwarded-proto": "https", "x-forwarded-host": "tf.lan.dev" },
  });
  assert.equal(response.json().issuer, "https://tf.lan.dev");
});

test("OAuth sign-in gives a bearer token that works on /mcp and refreshes", async (t) => {
  const harness = await createHarness(t, { publicBaseUrl: BASE });
  const { app } = harness;
  const { clientId, access, refresh } = await oauthLogin(app);
  const bearer = { authorization: `Bearer ${access}` };

  const init = await rpc(app, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, bearer);
  assert.equal(init.statusCode, 200);
  assert.equal(init.json().result.protocolVersion, "2025-06-18");
  assert.equal(init.json().result.serverInfo.name, "mytestflight");
  assert.match(init.json().result.instructions, /prepare_upload/);

  const list = await rpc(app, "tools/list", {}, bearer);
  const names = list.json().result.tools.map((tool: { name: string }) => tool.name);
  assert.deepEqual(names, [
    "list_apps",
    "get_app",
    "prepare_upload",
    "import_apk_from_url",
    "update_build",
    "delete_build",
  ]);

  const refreshed = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }).toString(),
  });
  assert.equal(refreshed.statusCode, 200);
  const next = refreshed.json().access_token as string;
  assert.equal((await rpc(app, "ping", {}, { authorization: `Bearer ${next}` })).statusCode, 200);

  // Rotating the management key revokes every issued token.
  await fs.writeFile(harness.configPath, JSON.stringify({ management_key: "rotated-key" }));
  assert.equal((await rpc(app, "ping", {}, bearer)).statusCode, 401);
  assert.equal((await rpc(app, "ping", {}, { authorization: "Bearer rotated-key" })).statusCode, 200);
});

test("OAuth rejects unknown clients and unregistered redirects", async (t) => {
  const { app } = await createHarness(t);
  const bad = await app.inject({
    method: "POST",
    url: "/oauth/register",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
  });
  assert.equal(bad.statusCode, 400);

  const registered = await app.inject({
    method: "POST",
    url: "/oauth/register",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ redirect_uris: [REDIRECT] }),
  });
  const clientId = registered.json().client_id as string;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "https://evil.example/cb",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  });
  const page = await app.inject({ method: "GET", url: `/oauth/authorize?${params}` });
  assert.equal(page.statusCode, 400);
  assert.equal(page.headers.location, undefined);

  params.set("client_id", "tf1.forged.sig");
  params.set("redirect_uri", REDIRECT);
  assert.equal((await app.inject({ method: "GET", url: `/oauth/authorize?${params}` })).statusCode, 400);
});

test("notifications get 202 and unknown methods a JSON-RPC error", async (t) => {
  const { app } = await createHarness(t);
  const notification = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", "x-management-key": TEST_MANAGEMENT_KEY },
    payload: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notification.statusCode, 202);
  const unknown = await rpc(app, "nope/nope", {});
  assert.equal(unknown.json().error.code, -32601);
  const get = await app.inject({ method: "GET", url: "/mcp", headers: { "x-management-key": TEST_MANAGEMENT_KEY } });
  assert.equal(get.statusCode, 405);
});

test("prepare_upload hands out a one-time link that publishes the APK", async (t) => {
  const { app } = await createHarness(t, {
    publicBaseUrl: BASE,
    dashboardUrl: "https://ngominhtoan.github.io/MyTestflightDashboard",
  });

  const prepared = await callTool(app, "prepare_upload", {
    releaseNotes: "Sửa lỗi đăng nhập",
    fileName: "app/build/outputs/apk/release/app-release.apk",
  });
  assert.equal(prepared.isError, undefined);
  const { uploadUrl, curl } = prepared.structuredContent;
  assert.ok(uploadUrl.startsWith(`${BASE}/mcp/uploads/`));
  assert.match(curl, /--data-binary @'app\/build\/outputs\/apk\/release\/app-release.apk'/);

  const path = new URL(uploadUrl).pathname;
  const noType = await app.inject({ method: "PUT", url: path, payload: Buffer.from("x"), headers: { "content-type": "text/plain" } });
  assert.equal(noType.statusCode, 415);

  const broken = await app.inject({ method: "PUT", url: path, payload: Buffer.from("not a zip"), headers: { "content-type": APK } });
  assert.equal(broken.statusCode, 400);
  assert.equal(broken.json().error.code, "invalid_apk");

  const apk = makeApk({ packageName: "com.company.crm", versionName: "1.4.2", versionCode: 142, label: "CRM", abis: ["arm64-v8a"] });
  const uploaded = await app.inject({ method: "PUT", url: path, payload: apk, headers: { "content-type": APK } });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const result = uploaded.json();
  assert.equal(result.status, "published_new_version");
  assert.equal(result.app.id, "com.company.crm");
  assert.equal(result.version.versionName, "1.4.2");
  assert.equal(result.version.releaseNotes, "Sửa lỗi đăng nhập");
  assert.equal(result.links.install, `${BASE}/api/v1/apps/com.company.crm/versions/1.4.2/download`);
  assert.equal(result.links.openInApp, `${BASE}/open/apps/com.company.crm`);
  assert.equal(result.links.deepLink, "testflight://apps/com.company.crm");
  assert.equal(result.links.dashboard, "https://ngominhtoan.github.io/MyTestflightDashboard/#/apps/com.company.crm");

  const reused = await app.inject({ method: "PUT", url: path, payload: apk, headers: { "content-type": APK } });
  assert.equal(reused.statusCode, 404, "links are single use");
  assert.equal(reused.json().error.code, "upload_link_invalid");

  const guessed = await app.inject({ method: "PUT", url: "/mcp/uploads/guessed", payload: apk, headers: { "content-type": APK } });
  assert.equal(guessed.statusCode, 404);

  const download = await app.inject({ method: "GET", url: "/api/v1/apps/com.company.crm/versions/1.4.2/download" });
  assert.equal(download.statusCode, 200);
  assert.equal(download.rawPayload.length, apk.length);

  const apps = await callTool(app, "list_apps");
  assert.equal(apps.structuredContent.apps.length, 1);
  assert.equal(apps.structuredContent.apps[0].latestVersion.versionCode, 142);

  const detail = await callTool(app, "get_app", { appId: "com.company.crm" });
  assert.equal(detail.structuredContent.versions[0].artifacts[0].abi, "arm64-v8a");

  const updated = await callTool(app, "update_build", { appId: "com.company.crm", versionName: "1.4.2", releaseNotes: "Ghi chú mới" });
  assert.equal(updated.structuredContent.version.releaseNotes, "Ghi chú mới");

  const missing = await callTool(app, "get_app", { appId: "ghost" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /app_not_found/);

  const deleted = await callTool(app, "delete_build", { appId: "com.company.crm", versionName: "1.4.2" });
  assert.deepEqual(deleted.structuredContent.deleted, { appId: "com.company.crm", versionName: "1.4.2" });
  const after = await callTool(app, "get_app", { appId: "com.company.crm" });
  assert.equal(after.structuredContent.versions.length, 0);
});

test("prepare_upload validates its arguments", async (t) => {
  const { app } = await createHarness(t);
  const bad = await callTool(app, "prepare_upload", { appId: "../etc" });
  assert.equal(bad.isError, true);
  const badMismatch = await callTool(app, "prepare_upload", { allowMismatch: ["everything"] });
  assert.equal(badMismatch.isError, true);
});

test("import_apk_from_url refuses private hosts unless allowed", async (t) => {
  const apk = makeApk({ packageName: "com.remote.app", versionName: "2.0.0", versionCode: 20 });
  const server = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/app.apk" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": APK, "content-length": String(apk.length) });
    response.end(apk);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const locked = await createHarness(t);
  const refused = await callTool(locked.app, "import_apk_from_url", { url: `https://127.0.0.1:${port}/app.apk` });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /private address/);
  const plain = await callTool(locked.app, "import_apk_from_url", { url: `http://127.0.0.1:${port}/app.apk` });
  assert.equal(plain.isError, true);
  assert.match(plain.content[0]!.text, /https/);

  const open = await createHarness(t, { mcpImportAllowPrivate: true });
  const imported = await callTool(open.app, "import_apk_from_url", {
    url: `http://127.0.0.1:${port}/redirect`,
    releaseNotes: "từ CI",
  });
  assert.equal(imported.isError, undefined, imported.content[0]!.text);
  assert.equal(imported.structuredContent.app.id, "com.remote.app");
  assert.equal(imported.structuredContent.version.versionName, "2.0.0");
});

test("private address detection", () => {
  for (const address of ["10.1.2.3", "127.0.0.1", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.1.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "140.82.112.3", "2606:4700::1111", "172.32.0.1"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});
