import type { FastifyRequest } from "fastify";
import type { Config } from "../config";

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = raw?.split(",")[0]?.trim();
  return first ? first : undefined;
}

/**
 * Public origin used in OAuth metadata, upload links and download links.
 * `PUBLIC_BASE_URL` wins; otherwise it is derived from the request, honouring
 * `X-Forwarded-Proto`/`X-Forwarded-Host` from a TLS-terminating proxy.
 */
export function publicBaseUrl(config: Config, request: FastifyRequest): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = firstHeader(request.headers["x-forwarded-proto"]) ?? request.protocol;
  const host =
    firstHeader(request.headers["x-forwarded-host"]) ??
    firstHeader(request.headers.host) ??
    `${config.host}:${config.port}`;
  const scheme = proto === "https" ? "https" : "http";
  return `${scheme}://${host}`.replace(/\/+$/, "");
}
