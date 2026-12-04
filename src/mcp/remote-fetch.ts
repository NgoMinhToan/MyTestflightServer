import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { HttpError } from "../http-errors";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15 * 60 * 1000;

function ipv4ToNumber(address: string): number {
  return address.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

function inV4Range(address: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4ToNumber(address) & mask) >>> 0) === ((ipv4ToNumber(base) & mask) >>> 0);
}

/** Loopback, private, link-local, CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["224.0.0.0", 3],
    ].some(([base, bits]) => inV4Range(address, base as string, bits as number));
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    );
  }
  return true;
}

async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new HttpError(
      400,
      "invalid_request",
      `Refusing to fetch ${url.host}: it resolves to a private address (set MCP_IMPORT_ALLOW_PRIVATE=1 to allow)`,
    );
  }
}

function parseUrl(raw: string, allowHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, "invalid_request", "url must be an absolute http(s) URL");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new HttpError(400, "invalid_request", "url must use https");
  }
  return url;
}

export interface RemoteApk {
  body: Readable;
  contentLength: number | undefined;
  finalUrl: string;
}

/**
 * Downloads an APK for `import_apk_from_url`. Redirects are followed by hand
 * so every hop is re-checked against private addresses (unless allowed).
 */
export async function fetchRemoteApk(
  rawUrl: string,
  options: { allowPrivate: boolean; maxBytes: number },
): Promise<RemoteApk> {
  let url = parseUrl(rawUrl, options.allowPrivate);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!options.allowPrivate) await assertPublicHost(url);
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: "application/vnd.android.package-archive, application/octet-stream, */*" },
      });
    } catch (error) {
      throw new HttpError(
        502,
        "fetch_failed",
        `Could not download ${url.host}: ${(error as Error).message}`,
      );
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new HttpError(502, "fetch_failed", "Redirect without Location");
      url = parseUrl(new URL(location, url).toString(), options.allowPrivate);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new HttpError(
        502,
        "fetch_failed",
        `Download from ${url.host} failed with HTTP ${response.status}`,
      );
    }
    const declared = Number(response.headers.get("content-length"));
    const contentLength = Number.isFinite(declared) && declared > 0 ? declared : undefined;
    if (contentLength !== undefined && contentLength > options.maxBytes) {
      await response.body.cancel();
      throw new HttpError(413, "payload_too_large", `APK exceeds ${options.maxBytes} bytes`);
    }
    return {
      body: Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      contentLength,
      finalUrl: url.toString(),
    };
  }
  throw new HttpError(502, "fetch_failed", "Too many redirects");
}
