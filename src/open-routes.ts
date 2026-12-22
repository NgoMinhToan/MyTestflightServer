import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppsService } from "./apps-service";
import { HttpError } from "./http-errors";
import { escapeHtml } from "./mcp/oauth";
import { requireValidId } from "./params";

const CLIENT_RELEASES_URL = "https://github.com/NgoMinhToan/MyAndroidTestflight/releases/latest";

/** Opens the MyTestflight Android app, on one app's builds when an id is given. */
export function deepLink(appId?: string): string {
  return appId === undefined ? "testflight://" : `testflight://apps/${encodeURIComponent(appId)}`;
}

/** Same destination over https, for chats and mail that do not linkify custom schemes. */
export function openPath(appId?: string): string {
  return appId === undefined ? "/open" : `/open/apps/${encodeURIComponent(appId)}`;
}

function sendOpenPage(
  reply: FastifyReply,
  page: { title: string; link: string; downloadPath?: string | null },
) {
  const nonce = randomBytes(16).toString("base64");
  reply.header("cache-control", "no-store");
  reply.header("x-content-type-options", "nosniff");
  reply.header(
    "content-security-policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
  );
  reply.type("text/html; charset=utf-8");
  const title = escapeHtml(page.title);
  const link = escapeHtml(page.link);
  // The script only saves a tap. Browsers that block it still show the button.
  return reply.send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · MyTestflight</title>
<style nonce="${nonce}">
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fff1ed;color:#2b2140;font:16px/1.5 system-ui,sans-serif}
main{box-sizing:border-box;width:min(100% - 32px,400px);padding:28px 24px;border-radius:24px;background:#fff;text-align:center}
h1{margin:0 0 8px;font-size:24px;overflow-wrap:anywhere}
p{margin:0 0 20px}
a{color:#b93a24}
.open{display:block;padding:14px;border-radius:999px;background:#b93a24;color:#fff;font-weight:700;text-decoration:none}
.alt{margin:18px 0 0;font-size:14px}
</style></head><body><main>
<h1>${title}</h1>
<p>Đang mở trong app MyTestflight…</p>
<a class="open" id="open" href="${link}">Mở trong MyTestflight</a>
${page.downloadPath ? `<p class="alt"><a href="${escapeHtml(page.downloadPath)}">Tải APK trực tiếp</a></p>\n` : ""}<p class="alt">Chưa có MyTestflight? <a href="${CLIENT_RELEASES_URL}">Tải app</a></p>
</main><script nonce="${nonce}">addEventListener("load",()=>{location.href=document.getElementById("open").href})</script></body></html>`);
}

export function registerOpenRoutes(app: FastifyInstance, service: AppsService): void {
  app.get("/open", async (_request, reply) =>
    sendOpenPage(reply, { title: "MyTestflight", link: deepLink() }),
  );

  app.get<{ Params: { appId: string } }>("/open/apps/:appId", async (request, reply) => {
    const appId = requireValidId(request.params.appId, "app id");
    const detail = await service.getApp(appId);
    if (!detail) throw new HttpError(404, "app_not_found", `Unknown app "${appId}"`);
    return sendOpenPage(reply, {
      title: detail.name,
      link: deepLink(appId),
      downloadPath: detail.latestVersion?.downloadPath,
    });
  });
}
