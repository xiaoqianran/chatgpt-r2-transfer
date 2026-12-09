import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { authHandler } from "./auth";
import { z } from "zod";
import { MAX_BYTES, fileSchema, uploadFile, UploadError, storedSha256, checksumKey } from "./upload";
import { DEFAULT_DOWNLOAD_TTL, MAX_DOWNLOAD_TTL, downloadExpiry, objectExpiresAt, hasR2Signer, signR2Download } from "./signing";

interface Env {
  FILES: R2Bucket;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSWORD?: string;
  DOWNLOAD_SECRET?: string;
  MCP_RESOURCE: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

const KEY_PATTERN = /^chatgpt\/[0-9a-f-]{36}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const encoder = new TextEncoder();

async function hmac(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return [...signature].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function toolResult(result: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function makeServer(env: Env, origin: string, requestId: string): McpServer {
  const server = new McpServer({ name: "chatgpt-file-transfer", version: "0.6.2" });

  server.registerTool("upload_file", {
    title: "Upload ChatGPT file",
    description: "Stream a ChatGPT-provided attachment to private R2. ChatGPT controls attachment availability and client limits; the independent server safety cap is " + MAX_BYTES / 1024 ** 3 + " GiB.",
    inputSchema: { file: fileSchema },
    outputSchema: { key: z.string(), size: z.number(), sha256: z.string(), request_id: z.string() },
    _meta: { "openai/fileParams": ["file"] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ file }) => {
    try {
      return toolResult(await uploadFile(file, env.FILES, requestId));
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({
        error: error instanceof UploadError ? error.code : "upload_failed",
        message: error instanceof UploadError ? error.message : "Upload failed.",
        request_id: requestId,
      }) }] };
    }
  });

  server.registerTool("get_download_url", {
    title: "Create temporary download URL",
    description: "Make a read-only download URL valid until the object expires (12 hours after upload), or for a shorter requested TTL. Auto prefers native R2 S3 signing when configured.",
    inputSchema: { key: z.string().regex(KEY_PATTERN), transport: z.enum(["auto", "r2", "worker"]).optional(), ttl_seconds: z.number().int().min(60).max(MAX_DOWNLOAD_TTL).optional() },
    outputSchema: { url: z.string(), sha256: z.string(), expires: z.number(), transport: z.enum(["r2", "worker"]), size: z.number() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ key, transport = "auto", ttl_seconds = DEFAULT_DOWNLOAD_TTL }) => {
    const object = await env.FILES.head(key);
    if (!object) return { isError: true, content: [{ type: "text", text: "Object not found" }] };
    if (objectExpiresAt(object.uploaded) <= Math.floor(Date.now() / 1000)) {
      return { isError: true, content: [{ type: "text", text: "Object expired; upload again." }] };
    }
    const sha256 = await storedSha256(env.FILES, object);
    if (!sha256) return { isError: true, content: [{ type: "text", text: "Object checksum missing; upload again." }] };
    const now = Math.floor(Date.now() / 1000);
    const expires = downloadExpiry(object.uploaded, now, ttl_seconds);
    if (expires === null) return { isError: true, content: [{ type: "text", text: "Object expired; upload again." }] };
    const direct = transport === "r2" || (transport === "auto" && hasR2Signer(env));
    if (direct) {
      if (!hasR2Signer(env)) return { isError: true, content: [{ type: "text", text: "Native R2 signing is not configured." }] };
      try {
        const url = await signR2Download(env, key, expires - now, now);
        return toolResult({ url, sha256, expires, transport: "r2", size: object.size });
      } catch {
        return { isError: true, content: [{ type: "text", text: "Native R2 signing failed." }] };
      }
    }
    if (!env.DOWNLOAD_SECRET) return { isError: true, content: [{ type: "text", text: "Worker signing is not configured." }] };
    const signature = await hmac(env.DOWNLOAD_SECRET, `${key}\n${expires}`);
    const url = new URL(`/download/${key}`, origin);
    url.searchParams.set("expires", String(expires));
    url.searchParams.set("sig", signature);
    return toolResult({ url: url.toString(), sha256, expires, transport: "worker", size: object.size });

  });

  server.registerTool("delete_file", {
    title: "Delete uploaded file",
    description: "Permanently remove an uploaded object from R2.",
    inputSchema: { key: z.string().regex(KEY_PATTERN) },
    outputSchema: { deleted: z.boolean(), key: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ key }) => {
    await env.FILES.delete([key, checksumKey(key)]);
    return toolResult({ deleted: true, key });
  });
  return server;
}

async function serveDownload(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "GET" || !env.DOWNLOAD_SECRET) return new Response("Not found", { status: 404 });
  let key: string;
  try {
    key = decodeURIComponent(path.slice("/download/".length));
  } catch {
    return new Response("Invalid key", { status: 400 });
  }
  if (!KEY_PATTERN.test(key)) return new Response("Invalid key", { status: 400 });
  const url = new URL(request.url);
  const expires = Number(url.searchParams.get("expires"));
  const sig = url.searchParams.get("sig");
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + MAX_DOWNLOAD_TTL || !sig || !/^[a-f0-9]{64}$/.test(sig)) {
    return new Response("Invalid or expired link", { status: 403 });
  }
  const expected = await hmac(env.DOWNLOAD_SECRET, `${key}\n${expires}`);
  if (sig !== expected) return new Response("Invalid signature", { status: 403 });
  const object = await env.FILES.get(key);
  if (!object) return new Response("Not found", { status: 404 });
  if (objectExpiresAt(object.uploaded) <= Math.floor(Date.now() / 1000)) {
    await object.body.cancel();
    return new Response("Object expired", { status: 410 });
  }
  const sha256 = await storedSha256(env.FILES, object);
  if (!sha256) { await object.body.cancel(); return new Response("Checksum missing", { status: 409 }); }
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
      "Content-Disposition": "attachment; filename=\"download.bin\"",
      "Cache-Control": "private, no-store",
      "X-Content-SHA256": sha256,
      "Content-Length": String(object.size),
    },
  });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/download/")) return serveDownload(request, env, url.pathname);
    if (!env.MCP_RESOURCE || !env.DOWNLOAD_SECRET) {
      return Promise.resolve(new Response("Not configured", { status: 503 }));
    }
    const provider = new OAuthProvider<Env>({
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      apiRoute: "/mcp",
      apiHandler: {
        async fetch(req: Request, bindings: Env, ctx: ExecutionContext) {
          const auth = (ctx as OAuthResourceContext<{ userId: string }>).auth;
          if (!auth.scope.includes("mcp:files")) {
            return insufficientScope(auth, ["mcp:files"]);
          }
          const requestId = crypto.randomUUID();
          console.info({ event: "mcp_authenticated", request_id: requestId, method: req.method });
          const response = await createMcpHandler(() => makeServer(bindings, new URL(bindings.MCP_RESOURCE).origin, requestId))(req, bindings, ctx);
          const result = new Response(response.body, response);
          result.headers.set("X-Request-ID", requestId);
          return result;
        },
      },
      defaultHandler: authHandler,
      scopesSupported: ["mcp:files"],
      requiredScopes: ["mcp:files"],
      resourceMetadata: {
        resource: env.MCP_RESOURCE,
        authorization_servers: [new URL(env.MCP_RESOURCE).origin],
      },
      clientIdMetadataDocumentEnabled: true,
    });
    return provider.fetch(request, env, ctx);
  },
};
