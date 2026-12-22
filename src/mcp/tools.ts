import { ApkInspectionError } from "../apk-inspect";
import { MISMATCH_KINDS, type MismatchKind } from "../apk-verify";
import type { AppsService } from "../apps-service";
import type { AppsWriter, ImportApkOptions } from "../apps-writer";
import type { Config } from "../config";
import { HttpError } from "../http-errors";
import { deepLink, openPath } from "../open-routes";
import { requireValidId, requireValidVersionName } from "../params";
import type {
  AppDetail,
  AppSummary,
  ImportResult,
  VersionAdmin,
  VersionSummary,
} from "../types";
import { fetchRemoteApk } from "./remote-fetch";
import type { PendingUploads } from "./uploads";

export const UPLOAD_PATH_PREFIX = "/mcp/uploads/";

export interface ToolContext {
  config: Config;
  service: AppsService;
  writer: AppsWriter;
  baseUrl: string;
  managementKey: string;
  uploads: PendingUploads;
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run: (args: Record<string, unknown>, context: ToolContext) => Promise<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Argument helpers. Invalid input becomes a tool error the model can read.

function invalid(message: string): never {
  throw new HttpError(400, "invalid_request", message);
}

function optString(args: Record<string, unknown>, name: string, max = 10_000): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalid(`${name} must be a string`);
  if (value.length > max) invalid(`${name} is too long`);
  return value;
}

function reqString(args: Record<string, unknown>, name: string): string {
  const value = optString(args, name);
  if (value === undefined || value.trim() === "") invalid(`${name} is required`);
  return value;
}

function optBool(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") invalid(`${name} must be a boolean`);
  return value;
}

function optPositiveInt(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    invalid(`${name} must be a positive integer`);
  }
  return value;
}

function optAppId(args: Record<string, unknown>): string | undefined {
  const value = optString(args, "appId", 64);
  return value === undefined ? undefined : requireValidId(value, "app id");
}

function optMismatch(args: Record<string, unknown>): MismatchKind[] {
  const value = args.allowMismatch;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid("allowMismatch must be an array");
  const kinds = new Set<MismatchKind>();
  for (const entry of value) {
    if (!MISMATCH_KINDS.includes(entry as MismatchKind)) {
      invalid(`allowMismatch entries must be one of ${MISMATCH_KINDS.join(", ")}`);
    }
    kinds.add(entry as MismatchKind);
  }
  return [...kinds];
}

function optPublishedAt(args: Record<string, unknown>): string | undefined {
  const value = optString(args, "publishedAt", 64);
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) invalid("publishedAt must be an ISO 8601 date");
  return date.toISOString();
}

/** Shared import options for `prepare_upload` and `import_apk_from_url`. */
export function readImportOptions(args: Record<string, unknown>): ImportApkOptions {
  const version = optString(args, "version", 400);
  return {
    create: optBool(args, "createApp") ?? true,
    appId: optAppId(args),
    version: version === undefined ? undefined : requireValidVersionName(version),
    versionCode: optPositiveInt(args, "versionCode"),
    name: optString(args, "name", 200),
    releaseNotes: optString(args, "releaseNotes", 20_000),
    publishedAt: optPublishedAt(args),
    allowMismatch: optMismatch(args),
  };
}

// ---------------------------------------------------------------------------
// Presentation: absolute links for people and for the model.

export function dashboardLink(config: Config, appId: string): string | null {
  if (!config.dashboardUrl) return null;
  return `${config.dashboardUrl}/#/apps/${encodeURIComponent(appId)}`;
}

function absolute(baseUrl: string, path: string | null): string | null {
  return path === null ? null : `${baseUrl}${path}`;
}

function presentVersion(baseUrl: string, version: VersionSummary | VersionAdmin) {
  return {
    versionName: version.versionName,
    versionCode: version.versionCode,
    minSdk: version.minSdk,
    publishedAt: version.publishedAt,
    releaseNotes: version.releaseNotes,
    abis: version.abis,
    sizeBytes: version.sizeBytes,
    sha256: version.sha256,
    downloadUrl: absolute(baseUrl, version.downloadPath),
    ...("draft" in version ? { draft: version.draft } : {}),
    artifacts: version.artifacts.map((artifact) => ({
      abi: artifact.abi,
      sizeBytes: artifact.sizeBytes,
      downloadUrl: absolute(baseUrl, artifact.downloadPath),
    })),
  };
}

function presentApp(context: ToolContext, app: AppSummary) {
  return {
    id: app.id,
    name: app.name,
    packageName: app.packageBound ? app.packageName : null,
    description: app.description || undefined,
    versionCount: app.versionCount,
    latestVersion: app.latestVersion
      ? presentVersion(context.baseUrl, app.latestVersion)
      : null,
    iconUrl: absolute(context.baseUrl, app.iconPath),
    openInAppUrl: `${context.baseUrl}${openPath(app.id)}`,
    deepLink: deepLink(app.id),
    dashboardUrl: dashboardLink(context.config, app.id),
  };
}

export function presentImport(
  context: Pick<ToolContext, "config" | "baseUrl">,
  result: ImportResult,
) {
  const { app, version, detected, artifact } = result;
  return {
    status: result.createdVersion ? "published_new_version" : "updated_version",
    createdApp: result.createdApp,
    createdVersion: result.createdVersion,
    app: { id: app.id, name: app.name, packageName: app.packageName },
    version: presentVersion(context.baseUrl, version),
    artifact: {
      abi: artifact.abi,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      downloadUrl: absolute(context.baseUrl, artifact.downloadPath),
    },
    detected: {
      packageName: detected.packageName,
      versionName: detected.versionName,
      versionCode: detected.versionCode,
      label: detected.label,
      minSdk: detected.minSdk,
      targetSdk: detected.targetSdk,
      debuggable: detected.debuggable,
      testOnly: detected.testOnly,
    },
    links: {
      openInApp: `${context.baseUrl}${openPath(app.id)}`,
      deepLink: deepLink(app.id),
      install: absolute(context.baseUrl, version.downloadPath),
      dashboard: dashboardLink(context.config, app.id),
      catalog: `${context.baseUrl}/api/v1/apps/${encodeURIComponent(app.id)}`,
    },
  };
}

async function requireApp(service: AppsService, appId: string): Promise<AppDetail> {
  const app = await service.getApp(appId);
  if (!app) throw new HttpError(404, "app_not_found", `Unknown app "${appId}"`);
  return app;
}

// ---------------------------------------------------------------------------
// Tools.

const importOptionProperties = {
  appId: {
    type: "string",
    description:
      "Target app id. Omit to derive it from the APK package name (recommended; matches the dashboard).",
  },
  createApp: {
    type: "boolean",
    description: "Create the app when it does not exist yet. Default true.",
  },
  version: {
    type: "string",
    description: "Version name. Omit to use the APK's versionName (or versionCode).",
  },
  versionCode: { type: "integer", minimum: 1, description: "Override the APK versionCode." },
  name: { type: "string", description: "App display name when the app is created." },
  releaseNotes: {
    type: "string",
    description: "What changed in this build, shown to testers. Write it for humans.",
  },
  publishedAt: { type: "string", description: "ISO 8601 publish time. Default now." },
  allowMismatch: {
    type: "array",
    items: { type: "string", enum: [...MISMATCH_KINDS] },
    description:
      "Escape hatch: accept APK metadata that differs from the app/version (package, version, sdk, abi). Only when the user asks.",
  },
};

const TOOLS: ToolDefinition[] = [
  {
    name: "list_apps",
    title: "List TestFlight apps",
    description:
      "List every app on the MyTestflight server with its latest build, open-in-app link, install (download) link and dashboard link.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (_args, context) => {
      const apps = await context.service.listApps();
      return { apps: apps.map((app) => presentApp(context, app)) };
    },
  },
  {
    name: "get_app",
    title: "Get app builds",
    description:
      "Show one app and its published builds (newest first) with per-ABI install links. Use it to answer 'which build is on TestFlight?' or to fetch a link to share.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id from list_apps." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "How many recent builds to return. Default 10.",
        },
        includeDrafts: {
          type: "boolean",
          description: "Also list draft versions that have no APK yet. Default false.",
        },
      },
      required: ["appId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, context) => {
      const appId = requireValidId(reqString(args, "appId"), "app id");
      const limit = Math.min(optPositiveInt(args, "limit") ?? 10, 100);
      const app = await requireApp(context.service, appId);
      const versions = optBool(args, "includeDrafts")
        ? ((await context.service.listVersionsAdmin(appId)) ?? [])
        : app.versions;
      return {
        app: presentApp(context, app),
        versions: versions.slice(0, limit).map((version) => presentVersion(context.baseUrl, version)),
      };
    },
  },
  {
    name: "prepare_upload",
    title: "Get an APK upload link",
    description:
      "Start putting an Android build on TestFlight ('đưa app lên testflight'). Returns a one-time upload URL valid for 30 minutes and the exact curl command to run in a shell where the APK was built. Run the command, then read the JSON it prints: it contains the published version and the links to give the user (links.openInApp first). Build a release or debug APK first (for example `./gradlew assembleRelease`); AAB files are not supported. For several per-ABI APKs of one version, call this once per APK.",
    inputSchema: {
      type: "object",
      properties: {
        ...importOptionProperties,
        fileName: {
          type: "string",
          description: "Path of the APK in your shell, used only to fill in the curl command.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (args, context) => {
      const options = readImportOptions(args);
      const fileName = optString(args, "fileName", 1024) ?? "app-release.apk";
      const { id, expiresAt } = context.uploads.create(options);
      const uploadUrl = `${context.baseUrl}${UPLOAD_PATH_PREFIX}${id}`;
      const quotedFile = `'${fileName.replace(/'/g, `'\\''`)}'`;
      return {
        uploadUrl,
        method: "PUT",
        contentType: "application/vnd.android.package-archive",
        expiresAt: expiresAt.toISOString(),
        singleUse: true,
        maxBytes: context.config.maxApkBytes,
        curl: `curl --fail-with-body -sS -X PUT -H 'Content-Type: application/vnd.android.package-archive' --data-binary @${quotedFile} '${uploadUrl}'`,
        next:
          "Run the curl command. On success it prints JSON with links.openInApp, links.install and links.dashboard; share those with the user, links.openInApp first. If the shell cannot reach the server, use import_apk_from_url with a public https URL of the APK instead.",
      };
    },
  },
  {
    name: "import_apk_from_url",
    title: "Publish an APK from a URL",
    description:
      "Put an Android build on TestFlight when the APK is already hosted somewhere reachable over https (GitHub release asset, CI artifact with a pre-signed link, object storage). The server downloads it, verifies the manifest and publishes it. Returns the published version with open-in-app, install and dashboard links.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "https URL that serves the raw .apk bytes." },
        ...importOptionProperties,
      },
      required: ["url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (args, context) => {
      const url = reqString(args, "url");
      const options = readImportOptions(args);
      const remote = await fetchRemoteApk(url, {
        allowPrivate: context.config.mcpImportAllowPrivate === true,
        maxBytes: context.config.maxApkBytes,
      });
      try {
        const outcome = await context.writer.importApk(remote.body, remote.contentLength, options);
        return presentImport(context, outcome.result);
      } finally {
        remote.body.destroy();
      }
    },
  },
  {
    name: "update_build",
    title: "Edit build notes",
    description:
      "Change the release notes or publish time of an existing build. Use after an upload when the user wants different notes.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string" },
        versionName: { type: "string" },
        releaseNotes: { type: ["string", "null"], description: "New notes; null clears them." },
        publishedAt: { type: "string", description: "ISO 8601 publish time." },
      },
      required: ["appId", "versionName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (args, context) => {
      const appId = requireValidId(reqString(args, "appId"), "app id");
      const versionName = requireValidVersionName(reqString(args, "versionName"));
      const releaseNotes =
        args.releaseNotes === null ? null : optString(args, "releaseNotes", 20_000);
      const publishedAt = optPublishedAt(args);
      if (releaseNotes === undefined && publishedAt === undefined) {
        invalid("Nothing to update: pass releaseNotes and/or publishedAt");
      }
      await context.writer.updateVersion(appId, versionName, { releaseNotes, publishedAt });
      const version = await context.service.getVersionAdmin(appId, versionName);
      if (!version) throw new HttpError(404, "version_not_found", `Unknown version "${versionName}"`);
      return { version: presentVersion(context.baseUrl, version) };
    },
  },
  {
    name: "delete_build",
    title: "Delete a build",
    description:
      "Permanently delete one version (all of its APKs) from the server. Only when the user explicitly asks to remove that build.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string" },
        versionName: { type: "string" },
      },
      required: ["appId", "versionName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (args, context) => {
      const appId = requireValidId(reqString(args, "appId"), "app id");
      const versionName = requireValidVersionName(reqString(args, "versionName"));
      await context.writer.deleteVersion(appId, versionName);
      return { deleted: { appId, versionName } };
    },
  },
];

export function listTools() {
  return TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations: { title, ...annotations },
  }));
}

export function hasTool(name: string): boolean {
  return TOOLS.some((tool) => tool.name === name);
}

export function describeError(error: unknown): { code: string; message: string } | null {
  if (error instanceof HttpError) return { code: error.code, message: error.message };
  if (error instanceof ApkInspectionError) return { code: "invalid_apk", message: error.message };
  return null;
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) {
    return { isError: true, content: [{ type: "text", text: `Unknown tool "${name}"` }] };
  }
  try {
    const result = await tool.run(args, context);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  } catch (error) {
    const described = describeError(error);
    if (!described) throw error;
    return {
      isError: true,
      content: [{ type: "text", text: `${described.code}: ${described.message}` }],
    };
  }
}

export const SERVER_INSTRUCTIONS = `MyTestflight is a self-hosted TestFlight-style catalog for Android APKs.
When the user asks to put a build on TestFlight ("đưa app lên testflight", "upload build", "cho tester cài thử"):
1. Build an APK (e.g. ./gradlew assembleRelease or assembleDebug). AAB is not supported.
2. Call prepare_upload (pass releaseNotes summarising the change) and run the returned curl command in your shell.
   If your shell cannot reach the server but the APK has a public https URL, call import_apk_from_url instead.
3. Reply with links.openInApp first: tapping it on the phone opens this app inside the MyTestflight Android app, ready to install. It is https, so it stays clickable in chat; links.deepLink (testflight://apps/<appId>) goes to the same place where custom schemes work.
   Then add links.install (direct APK download) as a fallback, and the dashboard link when present.
Use list_apps/get_app to answer questions about existing builds.`;
