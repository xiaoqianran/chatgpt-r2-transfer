import { createHash } from "node:crypto";
import { z } from "zod";

export const MAX_BYTES = 5 * 1024 ** 3;
export const PART_BYTES = 8 * 1024 ** 2;
export const PART_CONCURRENCY = 4;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const IDLE_TIMEOUT_MS = 120_000;
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid"];

export const fileSchema = z.object({
  download_url: z.string(),
  file_id: z.string().min(1),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
}).strict();

export class UploadError extends Error {
  code: string;
  sourceStatus?: number;
  constructor(code: string, message: string, sourceStatus?: number) {
    super(message);
    this.code = code;
    this.sourceStatus = sourceStatus;
  }
}

function sourceUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new UploadError("invalid_source", "The attachment download URL is invalid."); }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const ipLiteral = /^\[.*\]$/.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host);
  const domain = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) &&
    host.split(".").every(part => part.length <= 63 && !part.startsWith("-") && !part.endsWith("-"));
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !domain || ipLiteral || host === "localhost" ||
      BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix)) ||
      host === "169.254.169.254.nip.io") {
    throw new UploadError("invalid_source", "Attachment URL must use a public HTTPS hostname.");
  }
  return url;
}

function cleanName(value = "upload.bin"): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 100) || "upload.bin";
}

type UploadBucket = Pick<R2Bucket, "put" | "createMultipartUpload" | "delete">;
export const checksumKey = (key: string) => `checksums/${key}`;

// Multipart metadata is immutable at completion. Keep the digest in a private,
// non-downloadable companion object, written BEFORE publishing the payload.
export async function storedSha256(bucket: Pick<R2Bucket, "get">, object: R2Object): Promise<string | null> {
  const metadata = object.customMetadata?.sha256;
  if (metadata && /^[a-f0-9]{64}$/.test(metadata)) return metadata;
  const receipt = await bucket.get(checksumKey(object.key));
  if (!receipt || receipt.size !== 64) return null;
  const digest = await receipt.text();
  return /^[a-f0-9]{64}$/.test(digest) ? digest : null;
}

interface UploadLimits { maxBytes?: number; partBytes?: number; idleMs?: number; totalMs?: number; partConcurrency?: 1 | 2 | 3 | 4 }

export async function uploadFile(
  file: z.infer<typeof fileSchema>, bucket: UploadBucket, requestId: string, limits: UploadLimits = {},
) {
  const maxBytes = limits.maxBytes ?? MAX_BYTES;
  const partBytes = limits.partBytes ?? PART_BYTES;
  const concurrency = limits.partConcurrency ?? PART_CONCURRENCY;
  const idleMs = limits.idleMs ?? IDLE_TIMEOUT_MS;
  const totalMs = limits.totalMs ?? TOTAL_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutError = () => new UploadError("source_timeout", "Attachment transfer deadline or idle timeout exceeded.");
  const deadline = setTimeout(() => controller.abort(timeoutError()), totalMs);
  let stage = "validate_source";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let multipart: R2MultipartUpload | undefined;
  const pending: { buffer: Uint8Array<ArrayBuffer>; done: Promise<void> }[] = [];
  let partFailure: UploadError | undefined;
  let activeParts = 0, peakParts = 0, allocatedBytes = 0;
  const startedAt = Date.now();
  let receiptWritten = false;
  let published = false;
  const key = `chatgpt/${crypto.randomUUID()}/${cleanName(file.file_name)}`;
  const metadata = { contentType: file.mime_type || "application/octet-stream" };

  // Bound individual network waits, not the entire file to 30 seconds.
  async function networkWait<T>(operation: () => Promise<T>): Promise<T> {
    if (controller.signal.aborted) throw timeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const stop = new Promise<never>((_, reject) => {
        abort = () => reject(timeoutError());
        controller.signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => controller.abort(timeoutError()), idleMs);
      });
      return await Promise.race([operation(), stop]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort) controller.signal.removeEventListener("abort", abort);
    }
  }

  console.info({ event: "upload_started", request_id: requestId });
  try {
    const url = sourceUrl(file.download_url);
    stage = "download";
    const response = await networkWait(() => fetch(url.toString(), {
      redirect: "manual", signal: controller.signal, headers: { "Accept-Encoding": "identity" },
    }));
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new UploadError("source_redirect_blocked", "Attachment source returned a redirect; no redirect was followed.", response.status);
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new UploadError("source_http_error", "Attachment source is unavailable; select the file again for a fresh URL.", response.status);
    }
    stage = "read_source";
    const length = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    const declared = length === null ? null : Number(length);
    if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(declared))) {
      await response.body.cancel().catch(() => {});
      throw new UploadError("source_read_failed", "Attachment source returned an invalid Content-Length.");
    }
    if (declared !== null && declared > maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new UploadError("size_limit", "Attachment exceeds server safety cap of " + maxBytes + " bytes.");
    }
    reader = response.body.getReader();
    const hash = createHash("sha256");
    const exactLength = !encoding || encoding === "identity" ? declared : null;
    let buffer = new Uint8Array(exactLength === null ? partBytes : Math.min(partBytes, exactLength));
    allocatedBytes = buffer.byteLength;
    let used = 0;
    let total = 0;
    const parts: R2UploadedPart[] = [];
    let partNumber = 0;
    async function flush() {
      stage = "storage";
      if (controller.signal.aborted) throw partFailure ?? timeoutError();
      multipart ??= await bucket.createMultipartUpload(key, { httpMetadata: metadata });
      if (controller.signal.aborted) throw partFailure ?? timeoutError();
      const number = ++partNumber;
      const owned = buffer;
      const value = owned.subarray(0, used);
      // Keep the buffer exclusively owned by this write until it settles.
      // Record by part number: completion order may differ from source order.
      const done = (async () => {
        peakParts = Math.max(peakParts, ++activeParts);
        try {
          parts[number - 1] = await multipart!.uploadPart(number, value);
        } catch {
          partFailure ??= new UploadError("storage_write_failed", "R2 could not upload a multipart block.");
          controller.abort(partFailure);
        } finally {
          activeParts--;
        }
      })();
      pending.push({ buffer: owned, done });
      used = 0;
      if (pending.length === concurrency) {
        // Any completed part releases its buffer; a slow earlier part must not
        // stall the other slots. The parts array still preserves source order.
        const completed = await Promise.race(pending.map(async part => {
          await part.done;
          return part;
        }));
        pending.splice(pending.indexOf(completed), 1);
        if (controller.signal.aborted) throw partFailure ?? timeoutError();
        buffer = completed.buffer;
      } else {
        buffer = new Uint8Array(partBytes);
        allocatedBytes += buffer.byteLength;
      }
      stage = "read_source";
    }
    for (;;) {
      const { done, value } = await networkWait(() => reader!.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new UploadError("size_limit", "Attachment exceeds server safety cap of " + maxBytes + " bytes.");
      if (exactLength !== null && total > exactLength) throw new UploadError("source_read_failed", "Attachment exceeds declared Content-Length.");
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        // Delay the first full part until more data arrives: small objects need
        // only one PUT, even when Content-Length is absent.
        if (used === partBytes) await flush();
        const count = Math.min(partBytes - used, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + count), used);
        used += count;
        offset += count;
      }
    }
    if (exactLength !== null && total !== exactLength) {
      throw new UploadError("source_read_failed", "Attachment Content-Length does not match received bytes.");
    }
    if (controller.signal.aborted) throw timeoutError();
    const sha256 = hash.digest("hex");
    console.info({ event: "upload_downloaded", request_id: requestId, size: total });
    stage = "storage";
    if (multipart) {
      if (used) await flush();
      stage = "storage";
      await Promise.all(pending.map(part => part.done));
      if (controller.signal.aborted) throw partFailure ?? timeoutError();
      // Set flag before PUT to cover ambiguous write failures.
      receiptWritten = true;
      const receipt = await bucket.put(checksumKey(key), sha256);
      if (!receipt) throw new UploadError("storage_write_failed", "R2 did not confirm the checksum write.");
      if (controller.signal.aborted) throw timeoutError();
      const object = await multipart.complete(parts);
      if (!object) throw new UploadError("storage_write_failed", "R2 did not confirm multipart completion.");
      published = true;
    } else {
      const object = await bucket.put(key, buffer.subarray(0, used), {
        httpMetadata: metadata, customMetadata: { sha256 }, sha256,
      });
      if (!object) throw new UploadError("storage_write_failed", "R2 did not confirm the write.");
      published = true;
    }
    console.info({ event: "upload_stored", request_id: requestId, size: total,
      multipart_parts: partNumber, peak_parallel_parts: peakParts, elapsed_ms: Date.now() - startedAt,
      part_bytes: partBytes, part_concurrency: concurrency, allocated_part_bytes: allocatedBytes });
    return { key, size: total, sha256, request_id: requestId };
  } catch (error) {
    // Stop reading first; settle every in-flight part before aborting storage.
    const failure = partFailure ?? (error instanceof UploadError ? error :
      controller.signal.aborted ? timeoutError() :
      ["download", "read_source"].includes(stage) ? new UploadError(
        error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "source_timeout" :
          stage === "read_source" ? "source_read_failed" : "source_fetch_failed",
        "Could not download the attachment (network, timeout or interrupted stream).",
      ) : new UploadError(stage === "storage" ? "storage_write_failed" : "upload_failed", "The Worker could not complete the upload."));
    if (partFailure) stage = "storage";
    controller.abort(failure);
    await Promise.all(pending.map(part => part.done));
    if (multipart && !published) {
      await multipart.abort().catch(() => {});
      // If complete() succeeded remotely but the response was lost, remove
      // the unpublished payload as well as its receipt.
      await bucket.delete(receiptWritten ? [key, checksumKey(key)] : key).catch(() => {});
    }
    console.error({ event: "upload_failed", request_id: requestId, stage,
      code: failure.code, source_status: failure.sourceStatus });
    throw failure;
  } finally {
    clearTimeout(deadline);
    controller.abort();
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
