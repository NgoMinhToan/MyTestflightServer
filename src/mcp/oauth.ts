import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../config";
import { MANAGEMENT_KEY_HEADER, readManagementKey } from "../management-config";
import { publicBaseUrl } from "./base-url";
import {
  issueToken,
  matchesManagementKey,
  type TokenPayload,
  UsedTokenRegistry,
  verifyToken,
} from "./tokens";

/**
 * A minimal OAuth 2.1 authorization server for the MCP connector, so that
 * claude.ai "custom connectors" can sign in with Dynamic Client Registration
 * + PKCE. The person approving the connection proves ownership by typing the
 * server's management key on the consent page; everything issued is a signed
 * token derived from that key (see `tokens.ts`).
 */

export const MCP_PATH = "/mcp";
export const MCP_SCOPE = "testflight";

const CODE_TTL_SECONDS = 5 * 60;
export const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_REDIRECT_URIS = 10;

function hashClientId(clientId: string): string {
  return createHash("sha256").update(clientId).digest("base64url").slice(0, 22);
}

function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  // Native/desktop clients (Claude Code, MCP Inspector) use loopback redirects.
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stringField(source: Record<string, unknown>, name: string): string | undefined {
  const value = source[name];
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

export function protectedResourceMetadataUrl(base: string): string {
  return `${base}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

/** Result of authenticating a request to `/mcp`. */
export type McpAuth =
  | { ok: true; managementKey: string; via: "oauth" | "management_key" }
  | { ok: false; status: 401 | 503; message: string };

/**
 * Accepts `Authorization: Bearer <oauth access token>`, `Authorization: Bearer
 * <management key>` (static header connectors, Claude Code `--header`) or the
 * classic `X-Management-Key` header.
 */
export async function authenticateMcp(
  config: Config,
  request: FastifyRequest,
): Promise<McpAuth> {
  const managementKey = await readManagementKey(config.dataDir);
  if (managementKey === null) {
    return { ok: false, status: 503, message: "management_key is not configured" };
  }
  const authorization = request.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    const presented = match?.[1]?.trim();
    if (presented) {
      if (verifyToken(managementKey, "access", presented)) {
        return { ok: true, managementKey, via: "oauth" };
      }
      if (matchesManagementKey(managementKey, presented)) {
        return { ok: true, managementKey, via: "management_key" };
      }
    }
  }
  const header = request.headers[MANAGEMENT_KEY_HEADER];
  if (typeof header === "string" && header.length > 0) {
    if (matchesManagementKey(managementKey, header)) {
      return { ok: true, managementKey, via: "management_key" };
    }
  }
  return { ok: false, status: 401, message: "Sign in to this connector first" };
}

export function sendMcpUnauthorized(
  config: Config,
  request: FastifyRequest,
  reply: FastifyReply,
  auth: Extract<McpAuth, { ok: false }>,
): FastifyReply {
  if (auth.status === 401) {
    const base = publicBaseUrl(config, request);
    reply.header(
      "www-authenticate",
      `Bearer resource_metadata="${protectedResourceMetadataUrl(base)}", scope="${MCP_SCOPE}"`,
    );
  }
  return reply.code(auth.status).send({
    error: {
      code: auth.status === 401 ? "invalid_token" : "management_key_not_configured",
      message: auth.message,
    },
  });
}

function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  reply.header("cache-control", "no-store");
  return reply.code(status).send({ error, error_description: description });
}

interface AuthorizeParams {
  responseType: string | undefined;
  clientId: string | undefined;
  redirectUri: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  state: string | undefined;
  scope: string | undefined;
  resource: string | undefined;
}

function readAuthorizeParams(source: Record<string, unknown>): AuthorizeParams {
  return {
    responseType: stringField(source, "response_type"),
    clientId: stringField(source, "client_id"),
    redirectUri: stringField(source, "redirect_uri"),
    codeChallenge: stringField(source, "code_challenge"),
    codeChallengeMethod: stringField(source, "code_challenge_method"),
    state: stringField(source, "state"),
    scope: stringField(source, "scope"),
    resource: stringField(source, "resource"),
  };
}

function redirectWith(
  reply: FastifyReply,
  redirectUri: string,
  params: Record<string, string | undefined>,
): FastifyReply {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  reply.header("cache-control", "no-store");
  return reply.redirect(url.toString(), 302);
}

function renderPage(reply: FastifyReply, status: number, body: string): FastifyReply {
  reply.header("cache-control", "no-store");
  reply.header("x-frame-options", "DENY");
  reply.header(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  );
  reply.type("text/html; charset=utf-8");
  return reply.code(status).send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MyTestflight – Kết nối</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f5f7;color:#1c1e21;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.08);padding:28px;max-width:420px;width:calc(100% - 32px)}
h1{font-size:20px;margin:0 0 8px}p{line-height:1.5;margin:8px 0}code{background:#f0f1f3;padding:1px 5px;border-radius:4px}
label{display:block;font-weight:600;margin:16px 0 6px}input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #c9ccd1;border-radius:10px;font-size:15px}
button{margin-top:16px;width:100%;padding:11px;border:0;border-radius:10px;background:#0a84ff;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
.err{color:#c62828;font-weight:600}.muted{color:#65676b;font-size:13px}
</style></head><body><main>${body}</main></body></html>`);
}

function consentPage(
  reply: FastifyReply,
  params: AuthorizeParams,
  clientName: string,
  error: string | null,
): FastifyReply {
  const hidden = (
    [
      ["response_type", params.responseType],
      ["client_id", params.clientId],
      ["redirect_uri", params.redirectUri],
      ["code_challenge", params.codeChallenge],
      ["code_challenge_method", params.codeChallengeMethod],
      ["state", params.state],
      ["scope", params.scope],
      ["resource", params.resource],
    ] as const
  )
    .filter(([, value]) => value !== undefined)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${name}" value="${escapeHtml(value ?? "")}">`,
    )
    .join("\n");
  const redirectHost = (() => {
    try {
      return new URL(params.redirectUri ?? "").host;
    } catch {
      return "";
    }
  })();
  return renderPage(
    reply,
    error ? 401 : 200,
    `<h1>Cho phép kết nối MyTestflight</h1>
<p><strong>${escapeHtml(clientName)}</strong> muốn quản lý app và bản build trên máy chủ này
(tải APK lên, xem danh sách, lấy link cài đặt).</p>
<p class="muted">Sau khi đồng ý, trình duyệt quay về <code>${escapeHtml(redirectHost)}</code>.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
<label for="key">Management key</label>
<input id="key" name="management_key" type="password" autocomplete="current-password" required autofocus>
<p class="muted">Nằm trong <code>$DATA_DIR/config.json</code> của máy chủ.</p>
<button type="submit">Cho phép</button>
</form>`,
  );
}

interface ValidatedClient {
  clientId: string;
  clientName: string;
  redirectUri: string;
}

/** Client + redirect checks that must pass before anything is redirected. */
function validateClient(
  managementKey: string,
  params: AuthorizeParams,
): ValidatedClient | string {
  const client = verifyToken(managementKey, "client", params.clientId);
  if (!client || !params.clientId) return "Unknown client_id. Remove and re-add the connector.";
  const uris = Array.isArray(client.r) ? client.r : [];
  if (!params.redirectUri || !uris.includes(params.redirectUri)) {
    return "redirect_uri is not registered for this client.";
  }
  const clientName = typeof client.n === "string" && client.n ? client.n : "MCP client";
  return { clientId: params.clientId, clientName, redirectUri: params.redirectUri };
}

/** Request-level checks reported back to the client through the redirect. */
function authorizeRequestError(params: AuthorizeParams): string | null {
  if (params.responseType !== "code") return "response_type must be code";
  if (!params.codeChallenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(params.codeChallenge)) {
    return "code_challenge (PKCE) is required";
  }
  if (params.codeChallengeMethod !== "S256") return "code_challenge_method must be S256";
  return null;
}

function issueTokenPair(managementKey: string, clientHash: string, scope: string) {
  const access = issueToken(managementKey, "access", { c: clientHash, s: scope }, ACCESS_TTL_SECONDS);
  const refresh = issueToken(
    managementKey,
    "refresh",
    { c: clientHash, s: scope },
    REFRESH_TTL_SECONDS,
  );
  return {
    access_token: access.token,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refresh.token,
    scope,
  };
}

export async function registerOAuthRoutes(
  app: FastifyInstance,
  options: { config: Config },
): Promise<void> {
  const { config } = options;
  const usedCodes = new UsedTokenRegistry();

  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 64 * 1024 },
    (_request, body, done) => {
      const params = new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"));
      done(null, Object.fromEntries(params));
    },
  );

  const resourceMetadata = async (request: FastifyRequest, reply: FastifyReply) => {
    const base = publicBaseUrl(config, request);
    reply.header("cache-control", "no-store");
    reply.header("access-control-allow-origin", "*");
    return {
      resource: `${base}${MCP_PATH}`,
      authorization_servers: [base],
      scopes_supported: [MCP_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "MyTestflight",
    };
  };
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, resourceMetadata);
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);

  const serverMetadata = async (request: FastifyRequest, reply: FastifyReply) => {
    const base = publicBaseUrl(config, request);
    reply.header("cache-control", "no-store");
    reply.header("access-control-allow-origin", "*");
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: [MCP_SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
    };
  };
  app.get("/.well-known/oauth-authorization-server", serverMetadata);
  app.get("/.well-known/openid-configuration", serverMetadata);

  app.post<{ Body: unknown }>("/oauth/register", async (request, reply) => {
    const managementKey = await readManagementKey(config.dataDir);
    if (managementKey === null) {
      return oauthError(reply, 503, "temporarily_unavailable", "management_key is not configured");
    }
    const body =
      typeof request.body === "object" && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every(isAllowedRedirectUri)
    ) {
      return oauthError(
        reply,
        400,
        "invalid_redirect_uri",
        "redirect_uris must be https URLs (or http loopback)",
      );
    }
    const clientName =
      typeof body.client_name === "string" ? body.client_name.trim().slice(0, 100) : "";
    const { token: clientId } = issueToken(managementKey, "client", {
      r: redirectUris,
      n: clientName,
    });
    reply.header("cache-control", "no-store");
    return reply.code(201).send({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName || undefined,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: MCP_SCOPE,
    });
  });

  app.get<{ Querystring: Record<string, unknown> }>(
    "/oauth/authorize",
    async (request, reply) => {
      const managementKey = await readManagementKey(config.dataDir);
      if (managementKey === null) {
        return renderPage(reply, 503, "<h1>Máy chủ chưa có management key</h1>");
      }
      const params = readAuthorizeParams(request.query);
      const client = validateClient(managementKey, params);
      if (typeof client === "string") {
        return renderPage(reply, 400, `<h1>Không thể kết nối</h1><p>${escapeHtml(client)}</p>`);
      }
      const requestError = authorizeRequestError(params);
      if (requestError) {
        return redirectWith(reply, client.redirectUri, {
          error: "invalid_request",
          error_description: requestError,
          state: params.state,
        });
      }
      return consentPage(reply, params, client.clientName, null);
    },
  );

  app.post<{ Body: unknown }>("/oauth/authorize", async (request, reply) => {
    const managementKey = await readManagementKey(config.dataDir);
    if (managementKey === null) {
      return renderPage(reply, 503, "<h1>Máy chủ chưa có management key</h1>");
    }
    const body =
      typeof request.body === "object" && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const params = readAuthorizeParams(body);
    const client = validateClient(managementKey, params);
    if (typeof client === "string") {
      return renderPage(reply, 400, `<h1>Không thể kết nối</h1><p>${escapeHtml(client)}</p>`);
    }
    const requestError = authorizeRequestError(params);
    if (requestError) {
      return redirectWith(reply, client.redirectUri, {
        error: "invalid_request",
        error_description: requestError,
        state: params.state,
      });
    }
    const presented = stringField(body, "management_key") ?? "";
    if (!presented || !matchesManagementKey(managementKey, presented)) {
      request.log.warn("rejected MCP connector sign-in: wrong management key");
      return consentPage(reply, params, client.clientName, "Management key không đúng.");
    }
    const { token: code } = issueToken(
      managementKey,
      "code",
      {
        c: hashClientId(client.clientId),
        r: client.redirectUri,
        p: params.codeChallenge,
        s: MCP_SCOPE,
      },
      CODE_TTL_SECONDS,
    );
    return redirectWith(reply, client.redirectUri, {
      code,
      state: params.state,
      iss: publicBaseUrl(config, request),
    });
  });

  app.post<{ Body: unknown }>("/oauth/token", async (request, reply) => {
    const managementKey = await readManagementKey(config.dataDir);
    if (managementKey === null) {
      return oauthError(reply, 503, "temporarily_unavailable", "management_key is not configured");
    }
    const body =
      typeof request.body === "object" && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const grantType = stringField(body, "grant_type");
    const clientId = stringField(body, "client_id");

    if (grantType === "authorization_code") {
      const code = verifyToken(managementKey, "code", stringField(body, "code"));
      if (!code) return oauthError(reply, 400, "invalid_grant", "Invalid or expired code");
      if (!clientId || code.c !== hashClientId(clientId)) {
        return oauthError(reply, 400, "invalid_grant", "client_id does not match the code");
      }
      if (stringField(body, "redirect_uri") !== code.r) {
        return oauthError(reply, 400, "invalid_grant", "redirect_uri does not match");
      }
      const verifier = stringField(body, "code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!verifier || challenge !== code.p) {
        return oauthError(reply, 400, "invalid_grant", "PKCE verification failed");
      }
      if (!usedCodes.consume(code.j, code.e)) {
        return oauthError(reply, 400, "invalid_grant", "Code was already used");
      }
      reply.header("cache-control", "no-store");
      return issueTokenPair(managementKey, code.c as string, MCP_SCOPE);
    }

    if (grantType === "refresh_token") {
      const refresh: TokenPayload | null = verifyToken(
        managementKey,
        "refresh",
        stringField(body, "refresh_token"),
      );
      if (!refresh) return oauthError(reply, 400, "invalid_grant", "Invalid or expired refresh token");
      if (clientId && refresh.c !== hashClientId(clientId)) {
        return oauthError(reply, 400, "invalid_grant", "client_id does not match the token");
      }
      reply.header("cache-control", "no-store");
      return issueTokenPair(managementKey, refresh.c as string, MCP_SCOPE);
    }

    return oauthError(reply, 400, "unsupported_grant_type", "Unsupported grant_type");
  });
}
