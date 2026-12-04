import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppsService } from "../apps-service";
import type { AppsWriter } from "../apps-writer";
import type { Config } from "../config";
import { HttpError } from "../http-errors";
import { publicBaseUrl } from "./base-url";
import {
  MCP_PATH,
  authenticateMcp,
  registerOAuthRoutes,
  sendMcpUnauthorized,
} from "./oauth";
import { PendingUploads } from "./uploads";
import {
  SERVER_INSTRUCTIONS,
  UPLOAD_PATH_PREFIX,
  type ToolContext,
  callTool,
  describeError,
  listTools,
  presentImport,
} from "./tools";

/**
 * MCP server (Streamable HTTP transport, stateless, JSON responses) mounted
 * at `/mcp`, plus the OAuth endpoints and the one-time upload links that the
 * `prepare_upload` tool hands out.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const SERVER_VERSION = "0.1.0";

const APK_CONTENT_TYPES = new Set([
  "application/vnd.android.package-archive",
  "application/octet-stream",
]);

export interface McpRoutesOptions {
  config: Config;
  service: AppsService;
  writer: AppsWriter;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | {
      jsonrpc: "2.0";
      id: string | number | null;
      error: { code: number; message: string; data?: unknown };
    };

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function negotiateProtocol(params: unknown): string {
  const requested = isObject(params) ? params.protocolVersion : undefined;
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0]!;
}

async function handleMessage(
  message: unknown,
  context: ToolContext,
  request: FastifyRequest,
): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid JSON-RPC message");
  }
  // Responses/notifications from the client need no answer.
  if (typeof message.method !== "string") return null;
  const rpc = message as unknown as JsonRpcRequest;
  const isNotification = !("id" in message) || rpc.id === undefined;
  if (isNotification) return null;
  const id = rpc.id ?? null;

  switch (rpc.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocol(rpc.params),
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "mytestflight",
            title: "MyTestflight",
            version: SERVER_VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: listTools() } };
    case "tools/call": {
      const params = isObject(rpc.params) ? rpc.params : {};
      const name = params.name;
      if (typeof name !== "string") return rpcError(id, -32602, "tools/call needs a tool name");
      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        const result = await callTool(name, args, context);
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        request.log.error({ err: error, tool: name }, "MCP tool failed");
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "internal_error: the tool failed on the server" }],
          },
        };
      }
    }
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `Method not found: ${rpc.method}`);
  }
}

function mediaType(request: FastifyRequest): string {
  const header = request.headers["content-type"];
  return typeof header === "string" ? (header.split(";")[0] ?? "").trim().toLowerCase() : "";
}

export async function registerMcpRoutes(
  app: FastifyInstance,
  options: McpRoutesOptions,
): Promise<void> {
  const { config, service, writer } = options;
  const uploads = new PendingUploads();

  await app.register(registerOAuthRoutes, { config });

  // Upload links accept the raw APK under any of the APK content types.
  app.addContentTypeParser(
    ["application/vnd.android.package-archive", "application/octet-stream"],
    (request, payload, done) => {
      const declared = Number(request.headers["content-length"]);
      if (Number.isFinite(declared) && declared > config.maxApkBytes) {
        done(new HttpError(413, "payload_too_large", `APK exceeds ${config.maxApkBytes} bytes`));
        return;
      }
      done(null, payload);
    },
  );

  app.post<{ Body: unknown }>(MCP_PATH, async (request, reply) => {
    const auth = await authenticateMcp(config, request);
    if (!auth.ok) return sendMcpUnauthorized(config, request, reply, auth);

    const context: ToolContext = {
      config,
      service,
      writer,
      baseUrl: publicBaseUrl(config, request),
      managementKey: auth.managementKey,
      uploads,
    };
    const body = request.body;
    reply.header("cache-control", "no-store");
    if (Array.isArray(body)) {
      if (body.length === 0) return reply.code(400).send(rpcError(null, -32600, "Empty batch"));
      const responses: JsonRpcResponse[] = [];
      for (const message of body) {
        const response = await handleMessage(message, context, request);
        if (response) responses.push(response);
      }
      if (responses.length === 0) return reply.code(202).send();
      return reply.type("application/json").send(responses);
    }
    const response = await handleMessage(body, context, request);
    if (!response) return reply.code(202).send();
    return reply.type("application/json").send(response);
  });

  // Stateless server: no SSE stream to resume and no session to delete.
  const methodNotAllowed = async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await authenticateMcp(config, request);
    if (!auth.ok) return sendMcpUnauthorized(config, request, reply, auth);
    reply.header("allow", "POST");
    return reply.code(405).send({ error: { code: "method_not_allowed", message: "Use POST" } });
  };
  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);

  const upload = async (
    request: FastifyRequest<{ Params: { token: string } }>,
    reply: FastifyReply,
  ) => {
    const id = request.params.token;
    let claimed = false;
    try {
      const type = mediaType(request);
      if (!APK_CONTENT_TYPES.has(type)) {
        throw new HttpError(
          415,
          "unsupported_media_type",
          "Send the APK with Content-Type: application/vnd.android.package-archive",
        );
      }
      const claim = uploads.claim(id);
      if (!claim.ok) {
        if (claim.reason === "busy") {
          throw new HttpError(409, "upload_in_progress", "An upload with this link is already running");
        }
        throw new HttpError(
          404,
          "upload_link_invalid",
          "Upload link is invalid, expired or already used; call prepare_upload again",
        );
      }
      claimed = true;
      const body = request.body;
      if (!(body instanceof Readable)) throw new HttpError(400, "invalid_request", "Missing APK body");
      const declared = Number(request.headers["content-length"]);
      const outcome = await writer.importApk(
        body,
        Number.isFinite(declared) ? declared : undefined,
        claim.options,
      );
      uploads.complete(id);
      claimed = false;
      reply.header("cache-control", "no-store");
      return reply
        .code(outcome.created ? 201 : 200)
        .send(presentImport({ config, baseUrl: publicBaseUrl(config, request) }, outcome.result));
    } catch (error) {
      if (claimed) uploads.release(id);
      request.raw.resume();
      const described = describeError(error);
      if (described && !(error instanceof HttpError)) {
        throw new HttpError(400, described.code, described.message);
      }
      throw error;
    }
  };
  app.put<{ Params: { token: string } }>(`${UPLOAD_PATH_PREFIX}:token`, upload);
  app.post<{ Params: { token: string } }>(`${UPLOAD_PATH_PREFIX}:token`, upload);
}
