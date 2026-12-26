# chatgpt-r2-transfer

Independent ChatGPT ↔ Cloudflare Workers MCP ↔ private R2 file transfer service.

## Architecture

Private file-transfer bridge between ChatGPT, Cloudflare R2 and external clients (including ComfyUI and PC2).

## Files

- `src/index.ts`: MCP tools, R2 storage, native R2 S3 GET presigning and legacy HMAC-signed downloads.
- `src/upload.ts`: native file object schema, bounded-memory multipart upload, streaming SHA-256 and diagnostics.
- `src/signing.ts`: native R2 SigV4 GET signing.
- `src/auth.ts`: Cloudflare OAuth 2.1 authorization + per-client consent and owner-passphrase login.
- `pc2_receive.py`: downloads, verifies SHA-256, safely extracts ZIPs.
- `modal/receive.py`: optional CPU-only Modal receiver into its own persistent Volume; see [Modal integration](modal/README.md).
- `integrations/comfyui/r2_input/`: optional ComfyUI image import adapter; see [ComfyUI integration](integrations/comfyui/README.md).

### Separation from modal-comfyui-caru-ini

The original ComfyUI project keeps its own GPU image, output Volume, preview bucket (`modal-studio-assets`) and `cloudflare-r2` Modal Secret. This repository owns the independent MCP Worker (`chatgpt-transfer` bucket), its OAuth authorization and optional file consumers. Neither the Modal receiver nor the ComfyUI adapter is deployed by the Worker deployment command.

To send a ChatGPT attachment directly to Modal without PC2, upload it through `upload_file`, call `get_download_url`, then use the [CPU Modal receiver](modal/README.md). This does **not** inject files into the original ComfyUI runtime; direct ComfyUI imports are an opt-in adapter with separate authentication.

## Three MCP tools

1. `upload_file(file)` declares `_meta["openai/fileParams"]`. ChatGPT supplies a file **object** with required `download_url`, `file_id` and optional `file_name`, `mime_type`. The Worker incrementally hashes the source and writes a single object or 8 MiB multipart blocks with at most four writes in flight to private R2, returning `key`, `size`, `sha256`, `request_id`.
2. `get_download_url(key, transport?, ttl_seconds?)` returns `url`, `sha256`, `expires`, `transport`, and `size`. Default `auto` uses a native R2 S3 GET presigned URL if configured, otherwise the legacy Worker route. Explicit `r2` fails closed if signing is unconfigured; explicit `worker` preserves old clients. Objects expire 12 hours after their R2 upload timestamp. The default URL expires at that fixed deadline; an optional TTL of 60 seconds to 12 hours can shorten (never extend) it. Re-signing uses only the remaining lifetime. Expired objects cannot be signed again even if physical deletion is still pending.
3. `delete_file(key)` deletes the R2 object and its private checksum companion (if any).

No PC2 inbound ports, no second MCP server, no new runner required. The only unauthenticated Worker endpoint serving files is a time-limited, HMAC-authenticated GET download route. A direct R2 GET is authenticated by its SigV4 query signature. All MCP tools use OAuth.

## Cloudflare bindings

The existing private R2 bucket `chatgpt-transfer` is bound as `FILES`. The OAuth KV namespace `chatgpt-transfer-oauth` is bound as `OAUTH_KV` in `wrangler.jsonc`. `MCP_RESOURCE` must exactly equal the deployed public `https://.../mcp` URL.

This setup uses the Cloudflare `OAuthProvider` one-Worker option. Clients authorize via a browser page that displays the requesting client name, redirect host and requested scopes, and requires the owner's configured passphrase of at least 12 characters (use 24+ random characters for new or rotated credentials). No passphrase is committed in Git.

## Native R2 downloads for CNB

The Worker and the R2 S3 endpoint are different network origins. On 2026-12-08, CNB could not connect to the Worker host on TCP 443, but its account-specific R2 S3 endpoint completed TLS verification and returned HTTP 400 for an unsigned request. This establishes network reachability, not authenticated object delivery.

Use the existing private `chatgpt-transfer` bucket. In Cloudflare R2, create a bucket-scoped **Object Read only** API token, then set its Access Key ID and Secret Access Key as Worker secrets using interactive prompts:

```powershell
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

`R2_ACCOUNT_ID` in `wrangler.jsonc` is a non-secret identifier. Do not set the bucket public, disable TLS verification, store the credentials in Git, or give credentials to CNB. If migrating to another account, update the pinned R2 host in both Python consumers too. The two existing Worker secrets remain required. Do not deploy unrelated local edits blindly.

For PC2, keep the derived S3 credentials in the Git-ignored project-root
`.env` (never commit it). The required keys are `R2_ACCOUNT_ID`,
`R2_BUCKET=chatgpt-transfer`, `R2_ACCESS_KEY_ID`, and
`R2_SECRET_ACCESS_KEY`. A bucket-scoped Object Read only Account API Token
was provisioned on 2026-12-08; a signed S3 list request returned HTTP 200 for
the intended bucket and HTTP 403 for a different bucket. Transfer only the
two R2 signing values into encrypted Worker Secret bindings, using Wrangler
secret bulk via stdin or interactive secret prompts. Do not upload the whole
.env, print its values, or replace the existing OAuth secrets.

After deploying and refreshing MCP metadata, request `get_download_url(key, transport="r2")`. Pass its URL and SHA-256 to the receiving machine. The receiver downloads directly from the account-specific S3 endpoint, with no Worker on the byte path. A signed URL is a bearer credential; avoid logging it. The existing Worker path remains available with `transport="worker"`. Validate a real private object in CNB before declaring the network issue solved.

### Verified fallback: PC2 relay to CNB

On 2026-12-08 the Worker could not be reached directly from CNB (TCP 443 timeout).
The native R2 S3 endpoint returned HTTP 400 to an unsigned connectivity probe.
The deployed v0.6.0 Worker remained reachable from PC2 using its existing local
HTTPS proxy. With a 30,989-byte test object, the Worker download took 0.699 s,
and the NexusDock-published PC2 artifact reached CNB in 2.059 s; SHA-256 matched
at both ends. The Python receiver also verified the object (1.011 s including
process startup). These are individual samples, not throughput benchmarks.

If native signing or CNB direct access is unavailable, use the existing PC2 proxy
only for the download process, publish the verified file with NexusDock
file_publish (short expiry), and download that signed artifact on CNB. Verify
SHA-256 again. Do not publish secrets or persist signed links in Git. This is
a fallback and does not prove direct R2 delivery.

Production v0.6.0 was deployed on 2026-12-08, version
`c0f22dd0-afd6-4bfd-84f1-627dd482e70e`, serving 100% of traffic.
On 2026-12-09 both R2 signing secrets were configured, and the connected MCP returned transport=r2. A 34-byte smoke object was downloaded directly from R2 on a remote ARM Linux node with HTTP 200 and matching SHA-256. CNB direct delivery was also verified on 2026-12-09 against production v0.6.1: the same 34-byte object returned HTTP 200 in 0.800 s with matching SHA-256 and HTTP proxies explicitly disabled. Two MCP signing requests returned the identical upload-plus-12-hour deadline. This is a small-object smoke test, not a throughput benchmark. Existing OAuth password configuration remains compatible; use a
long random passphrase for rotation, and apply rate limiting on /authorize.
Anonymous MCP and malformed authorization requests return 401 and 400.
Local checks passed 22 Node tests, 12 Python tests and Worker dry-run.

## ChatGPT attachment limits and live validation

The official [ChatGPT file upload limits](https://help.openai.com/en/articles/8555545-uploading-files-and-audio-to-chatgpt) are distinct from the plugin file-reference mechanism. The [official plugin file contract](https://developers.openai.com/plugins/reference) has no live account quota or mandatory file-size field. Do not hard-code ChatGPT's documented upload limits into the Worker, and do not attempt to bypass client rejection. The existing streaming implementation counts actual bytes and enforces its independent 5 GiB safety cap, including when Content-Length is absent. The advertised service cap is derived from the same constant; malformed source lengths and service size-limit failures are distinct errors.

On 2026-12-09, six synthetic, uncompressed ZIP fixtures generated in the ChatGPT sandbox were uploaded via the actual MCP connection and downloaded directly from private R2 on CNB with HTTP proxies disabled. All returned HTTP 200, exact byte counts and matching original SHA-256. Download timings below are individual observations, not throughput guarantees; they exclude attachment registration and upload time.

| File (MiB) | CNB download (s) | MiB/s |
|---:|---:|---:|
| 1 | 2.250 | 0.44 |
| 10 | 3.807 | 2.63 |
| 25 | 14.469 | 1.73 |
| 26 | 7.745 | 3.36 |
| 50 | 9.819 | 5.09 |
| 100 | 26.885 | 3.72 |

The 128 MiB fixture and two independently generated 256 MiB fixtures failed with UNREGISTERED_FILE_REFERENCE during client-side file-reference conversion, before the Worker received an attachment. This does not establish an official hard size limit. 512 MB is untested. The six successful synthetic objects and their checksum companions were removed using delete_file after verification.

The connected client still advertised obsolete 25 MiB and 10-minute descriptions even though the deployed server accepted 100 MiB and enforced a 12-hour object deadline. Follow [OpenAI's custom MCP refresh guidance](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt): an authorized workspace administrator can refresh the tools and, where available and appropriate, enable Use dynamic tools for per-connection discovery. A server deployment cannot itself change a workspace's tool approval settings or refresh a frozen client snapshot. Metadata refresh does not increase account file quotas.

## Multipart pipeline benchmark

v0.6.3 used a two-buffer pipeline by default; a one-buffer mode is retained for controlled tests (not exposed as an MCP parameter). On 2026-12-09, a controlled Node benchmark with 100 MiB, 25 ms simulated source delay per chunk and 100 ms simulated write delay per part produced median wall times of 999 ms (serial, three runs: 1053/996/999 ms) and 591 ms (double buffer, 578/591/591 ms). Actual bytes and SHA-256 matched; peak writes were one and two respectively. These simulated delays illustrate overlap, not production network throughput.

The production v0.6.2 baseline used the same real 100 MiB ChatGPT ZIP attachment twice: MCP upload call durations 17.224 and 15.787 seconds, with matching SHA-256. Client call duration includes platform overhead and network variability. The deployed v0.6.3 version 777eae3c-7c53-45c3-839d-373afcecdbba then uploaded the identical 100 MiB fixture in 11.113 and 7.391 seconds (mean 9.252 s vs 16.506 s, 43.95% lower; two samples per version, not a throughput guarantee). Cloudflare upload_stored logs confirmed seven parts and peak_parallel_parts=2 on both requests; handler elapsed_ms was 9807 and 6328. CNB fetched the latter object directly over R2 S3 with proxies disabled, HTTP 200, 104857600 bytes, matching original SHA-256, in 36.615 seconds. All four benchmark payloads and digest companions were deleted after testing. The change targets Worker upload rather than receiver download performance.

### Real production profile selection (v0.6.4)

On 2026-12-09, four temporary deployment profiles each uploaded the identical 100 MiB ChatGPT ZIP twice via MCP. All eight uploads returned the original size and SHA-256. Cloudflare GraphQL metrics were filtered by the exact deployed script version; CPU and memory P99 describe all invocations of that version (including any MCP metadata calls), not isolated upload peaks. Memory is sampled isolate memory, not solely the explicit buffer allocation.

| Part MiB x concurrency | MCP upload seconds (two runs) | Mean s | Explicit buffers MiB | CPU P99 ms | Isolate memory P99 MiB | GraphQL requests/errors |
|---|---|---:|---:|---:|---:|---:|
| 16 x 2 | 13.775 / 11.588 | 12.682 | 32 | 900 | 67.44 | 5/0 |
| 8 x 4 | 8.533 / 9.087 | 8.810 | 32 | 880 | 68.24 | 2/0 |
| 16 x 3 | 8.430 / 7.282 | 7.856 | 48 | 796 | 79.99 | 4/0 |
| 8 x 6 | 8.316 / 8.079 | 8.198 | 48 | 1524 | 84.22 | 2/0 |

Production logs confirmed peak concurrent part writes of 2, 4, 3 and 6 and allocation of 32, 32, 48 and 48 MiB respectively. The 8 x 4 default reduces mean upload time by 30.5% relative to the same-round baseline while preserving explicit memory budget. The 16 x 3 profile was faster in this small sample, but uses 50% more part memory. The 8 x 6 profile showed no compelling benefit for its additional memory/CPU cost. The sample is too small to establish an SLA or long-term error rate; simultaneous independent uploads were not tested. The default reduces the single-PUT threshold from 16 MiB to 8 MiB; benefits for small files are not established.

An independent PC2 Node v24.18.0 x64 SHA-256 microbenchmark processed 100 MiB in 1 MiB chunks over seven runs after two warmups: median 52.94 ms wall time (47 ms median process CPU). Cloudflare deployed synchronous timers are frozen between I/O events, so this local microbenchmark is not a production SHA-256 latency measurement. The official CPU figures above include hashing and other request work. SHA-256 remains enabled. Temporary profile configuration and invocation logging are removed from the final deployment.

## Temporary object lifecycle

The private chatgpt-transfer bucket has a native R2 lifecycle rule deleting all objects at age 43,200 seconds (12 hours), including checksum companions, and retains the existing 7-day incomplete multipart abort rule. Configure these rules on the bucket, not on other asset buckets. Cloudflare applies deletion asynchronously; application signing and the legacy Worker download route enforce the fixed 12-hour deadline even before physical cleanup. Already-issued native S3 URLs from older releases cannot be retroactively shortened without revoking their signing credentials; do not rotate credentials merely for this migration.

## Streaming transfer

- Application upload/download ceiling: 5 GiB; actual ChatGPT file type limits, attachment URL lifetime, MCP client deadlines, Workers plan quotas and source availability still apply. Cloudflare supports larger multipart objects, but this project does not claim tested multi-terabyte transfers.
- Source network idle timeout: 120 seconds per fetch/read; source deadline: 30 minutes. This is not a guarantee that a client or upstream will keep the request alive for 30 minutes.
- Up to four reusable 8 MiB buffers (32 MiB of explicit part buffers, plus network chunks, SDK and runtime overhead); files up to 8 MiB use one PUT and retain SHA-256 metadata. Large files use multipart upload and a private `checksums/<key>` companion. Part buffers remain owned by their write until it settles; backpressure bounds the queue, SHA-256 follows source order, and completed parts are indexed by part number. Write the digest before completing the payload; on failure stop reading, settle in-flight writes, and abort/delete unpublished parts and receipt. A crash may still leave an orphan; configure lifecycle rules for both prefixes and incomplete multipart uploads.
- Receivers incrementally hash to disk and only publish the downloaded file after digest verification. ZIP expansion limits remain separate to protect against decompression bombs.
- References: [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [R2 limits](https://developers.cloudflare.com/r2/platform/limits/), [ChatGPT upload limits](https://help.openai.com/en/articles/8555545).

## Deployment

Configured endpoint: `https://chatgpt-file-transfer-mcp.wangran.workers.dev/mcp`. Local validation does not establish the currently deployed version or secret configuration.

Deployment verified on 2026-10-31 (Asia/Shanghai): v0.5.0, version `58e1b423-88e0-4469-918c-06cd753fcce2`, serves 100% of traffic. Anonymous MCP returns 401, OAuth resource metadata returns 200, and malformed download paths return 400. `OWNER_PASSWORD` and `DOWNLOAD_SECRET` remain encrypted Secret bindings.

Real plugin smoke tests passed for a 51-byte text file and a 184-byte ZIP. The ZIP was uploaded through `Cloudflare R2 Transfer`, downloaded with a signed Worker URL using `pc2_receive.py` on this development machine's D drive, verified against its SHA-256, and extracted with byte-for-byte matching contents. Worker logs confirm `upload_downloaded` and `upload_stored` for request `b59c8f30-9001-4cae-b98f-643c920420a5` on this version. This does not establish that the original 16-image ZIP has transferred, or that PC2 has run the updated receiver. Refresh the ChatGPT connection and start a new conversation before testing that original file.

The endpoint requires two Cloudflare secret bindings. Once configured, anonymous MCP requests return HTTP 401 and OAuth authorization is available.

1. Open **Cloudflare Dashboard → Workers & Pages → chatgpt-file-transfer-mcp → Settings → Variables and Secrets**.
2. Add **Secret** `OWNER_PASSWORD`: a random 32+ character passphrase. Save it in your password manager; you will enter it when ChatGPT prompts for OAuth consent.
3. Add **Secret** `DOWNLOAD_SECRET`: a **different** 32+ character random secret. This is used only for signed temporary GET URLs.
4. Deploy the resulting Worker version if the dashboard asks; then verify the MCP URL no longer returns 503. Anonymous access should be challenged by OAuth, not enabled.
5. In ChatGPT, add a **private custom MCP plugin** pointing to `https://chatgpt-file-transfer-mcp.wangran.workers.dev/mcp`, complete browser OAuth authorization, and verify the three tools.

Generate each random secret in a terminal, one at a time:

```powershell
uv run --no-project python -c "import secrets; print(secrets.token_urlsafe(36))"
```

**Do not commit secrets to Git or paste them into a chat.** Both must be stored only in Cloudflare's Secret bindings. If registering a private MCP plugin is not enabled for the current ChatGPT account/workspace, the user must enable it; do not weaken access controls.

## Local validation

Use Node.js 24.13+ and Python 3.13+. From this directory:

```powershell
npm ci
npm run check
python -m unittest discover -s tests -v
```

Commit `package-lock.json` alongside dependency changes. The Agents release and its MCP server peer dependency must match; CI uses `npm ci` to install the locked versions. `npm run check` typechecks, tests the upload pipeline, and bundles without publishing.

On 2026-12-08, local validation passed 19 Node tests and 11 Python tests, including independently recomputed SigV4 signatures and multipart failure cases. Wrangler/workerd with a local R2 binding accepted synthetic 0-byte, 1 MiB, and 128 MiB + 17-byte streams; the stored object size and recorded SHA-256 matched independent computations. This was not a production R2 download test.

## End-to-end test

1. After deployment, open the ChatGPT plugin connection, select **Refresh**, confirm updated metadata, and **start a new conversation**. Select a small non-sensitive attachment first. The MCP wire input is an **object**, for example `{"file":{"download_url":"https://…","file_id":"file_…","file_name":"transfer-smoke.txt"}}`. If the client exposes a local-path string adapter, pass the actual file path as its tool description requires; do not serialize this object into the path field or invent a download URL. A client-visible string alone does not establish stale server metadata.
2. Confirm `key` and `sha256` are returned and the private R2 object exists.
3. Call `get_download_url` and pass its URL + SHA-256 to the connected PC2 AgentDock.
4. AgentDock executes:

```powershell
uv run python pc2_receive.py --url "<temporary-url>" --sha256 "<64-hex>" --output inputs/storyboard_16_frames.zip --extract-to inputs/storyboard_16
```

5. Verify `01.png`–`16.png` and start the existing Task/Runner only after matching the complete archive hash.
6. Call `delete_file` to remove the transient R2 object.

## Upload diagnostics

An authenticated MCP request emits `mcp_authenticated` and returns an `X-Request-ID` header. Upload success and tool errors also return `request_id`. In Cloudflare Dashboard → this Worker → Observability → Logs, filter by the request ID. Application logs record:

- `upload_started`: the upload handler was entered after input validation.
- `upload_downloaded`: source bytes were received, with their size.
- `upload_stored`: R2 confirmed the write; includes multipart_parts, peak_parallel_parts and elapsed_ms.
- `upload_failed`: the failing stage, safe error code, and source HTTP status when available.

Error codes include `invalid_source`, `source_http_error`, `source_redirect_blocked`, `source_timeout`, `source_fetch_failed`, `source_read_failed`, `size_limit`, and `storage_write_failed`. Redirect responses are inspected in manual mode and rejected without following their target. URLs, file IDs, file names, credentials and raw exceptions are excluded from these logs. Invocation logs are disabled and query strings are redacted in the observability configuration.

If the client reports a safety block, preserve the exact error and time. An `upload_started` event proves the handler was reached. An authenticated request without that event can also mean an input-validation failure or a different MCP operation. Missing logs alone do not prove a platform block: first confirm logging, time range, retention, and that the request was expected to reach this Worker. Refreshing metadata does not override platform safety decisions.

For PC2, configure the receiver output under `D:\Users\yuminghui\Downloads\` as specified in the conversation. A Windows path belongs on PC2; it is not an attachment `download_url` for the Worker. The receiver identifies itself with `User-Agent: chatgpt-file-transfer-receiver/0.5` and rejects redirects.

## Safety and limitations

- Source URLs must use public HTTPS hostnames; private/literal IPs and redirects are blocked, and the Worker enables `global_fetch_strictly_public`. This is not a provider-specific allowlist.
- 5 GiB application input cap, size-enforced even when Content-Length is missing. Incorrect declared lengths are rejected for unencoded responses.
- Object keys are randomized and private. No R2 secrets reach PC2.
- The shared owner login supports multiple concurrent clients with independent OAuth grants and the same file permissions. Share the passphrase only with trusted operators; it does not provide separate user identities or file isolation. Apply Cloudflare WAF/rate-limiting rules to `/authorize` before production; add separate identities/ACLs before multi-user support.
- Receiver caps downloads at 5 GiB, ZIP members at 4096, and total declared uncompressed size at 250 MiB. It validates all member paths and rejects archive symlinks, Windows device names, and targets resolving outside the destination before extracting. Use a destination that other processes cannot modify concurrently; extraction is not transactional if an I/O or CRC error occurs.
- OAuth, build, plugin installation, file selection and full network transfer must pass real tests. Successful syntax checks are not proof of a deployed service.

References:
- https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/
- https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/
- https://developers.openai.com/plugins/reference
- https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/consent-page.md
- https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/
- https://docs.python.org/3/library/zipfile.html
- https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata
- https://developers.cloudflare.com/workers/observability/logs/workers-logs/
