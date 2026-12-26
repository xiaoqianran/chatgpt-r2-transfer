import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, mock, test } from "node:test";
import { z } from "zod";
import { PART_BYTES, PART_CONCURRENCY, fileSchema, uploadFile, checksumKey, storedSha256 } from "../src/upload.ts";

const file = {
  download_url: "https://files.oaiusercontent.com/attachment?token=do-not-log",
  file_id: "file-private-id",
  file_name: "private-name.zip",
  mime_type: "application/zip",
};
const requestId = "test-request-id";
let logs;

beforeEach(() => {
  logs = [];
  mock.method(console, "info", value => logs.push(value));
  mock.method(console, "error", value => logs.push(value));
});
afterEach(() => mock.restoreAll());

test("file contract requires URL and ID, declares optional name and MIME, rejects string input", () => {
  const schema = z.toJSONSchema(fileSchema);
  assert.deepEqual(schema.required, ["download_url", "file_id"]);
  assert.deepEqual(Object.keys(schema.properties).sort(), ["download_url", "file_id", "file_name", "mime_type"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(fileSchema.safeParse(JSON.stringify(file)).success, false);
  assert.equal(fileSchema.safeParse({ download_url: file.download_url, file_id: file.file_id }).success, true);
});

test("upload stores exact bytes and matching digest; logs contain no attachment secrets", async () => {
  const bytes = new TextEncoder().encode("small authorized test file");
  const fetch = mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(bytes);
  });
  const put = mock.fn(async (key, stored, options) => {
    assert.match(key, /^chatgpt\/[0-9a-f-]{36}\/private-name.zip$/);
    assert.deepEqual(stored, bytes);
    assert.equal(options.httpMetadata.contentType, "application/zip");
    assert.equal(options.customMetadata.sha256, createHash("sha256").update(bytes).digest("hex"));
    return {};
  });
  const result = await uploadFile(file, { put }, requestId);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(put.mock.callCount(), 1);
  assert.equal(result.size, bytes.byteLength);
  assert.equal(result.request_id, requestId);
  assert.deepEqual(logs.map(log => log.event), ["upload_started", "upload_downloaded", "upload_stored"]);
  for (const secret of Object.values(file)) assert.ok(!JSON.stringify(logs).includes(secret));
});

test("untrusted URLs fail before any outbound call or write", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => assert.fail("must not fetch"));
  const put = mock.fn(async () => assert.fail("must not write"));
  for (const url of ["invalid", "http://chatgpt.com/file", "https://chatgpt.com.evil.test/file",
    "https://localhost/file", "https://service.internal/file", "https://metadata.google.internal/file",
    "https://user:password@chatgpt.com/file", "https://127.0.0.1/file",
    "https://[::1]/file", "https://2130706433/file", "https://10.0.0.1/file",
    "https://example.com:8443/file", "https://printer.local/file"]) {
    await assert.rejects(uploadFile({ ...file, download_url: url }, { put }, requestId), { code: "invalid_source" });
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(put.mock.callCount(), 0);
});

test("public HTTPS attachment hosts are not provider-specific", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response("ok"));
  const put = mock.fn(async () => ({}));
  for (const hostname of ["downloads.example.org", "oaisdmntprwestus.blob.core.windows.net", "files.oaiusercontent.com"]) {
    await uploadFile({ ...file, download_url: `https://${hostname}/file` }, { put }, requestId);
  }
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(put.mock.callCount(), 3);
});

test("expired source is distinguished from R2 failure without exposing the URL", async () => {
  mock.method(globalThis, "fetch", async () => new Response("expired", { status: 403 }));
  const put = mock.fn(async () => assert.fail("must not write"));
  await assert.rejects(uploadFile(file, { put }, requestId), { code: "source_http_error", sourceStatus: 403 });
  assert.equal(put.mock.callCount(), 0);
  assert.equal(logs.at(-1).stage, "download");
  assert.equal(logs.at(-1).source_status, 403);
  assert.ok(!JSON.stringify(logs).includes("do-not-log"));
});

test("download timeout returns its own code and never writes", async () => {
  mock.method(globalThis, "fetch", async () => { throw new DOMException(file.download_url, "TimeoutError"); });
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId), { code: "source_timeout" });
  assert.ok(!JSON.stringify(logs).includes("do-not-log"));
});

test("redirects are identified without fetching their target", async () => {
  const fetch = mock.method(globalThis, "fetch", async () => new Response(null, {
    status: 302, headers: { Location: "http://127.0.0.1/private" },
  }));
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId),
    { code: "source_redirect_blocked", sourceStatus: 302 });
  assert.equal(fetch.mock.callCount(), 1);
});

test("invalid declared length is a source error, not a size limit", async () => {
  let cancelled = false;
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { headers: { "Content-Length": "invalid" } }));
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId),
    { code: "source_read_failed", message: "Attachment source returned an invalid Content-Length." });
  assert.equal(cancelled, true);
});

test("exact server cap is accepted without a declared client limit", async () => {
  const bytes = Uint8Array.of(1, 2, 3, 4);
  mock.method(globalThis, "fetch", async () => new Response(bytes));
  const result = await uploadFile(file, { put: async (_key, stored) => {
    assert.deepEqual(stored, bytes);
    return {};
  } }, requestId, { maxBytes: 4, partBytes: 16 });
  assert.equal(result.size, 4);
});

test("large declared content cancels the source without writing", async () => {
  let cancelled = false;
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { headers: { "Content-Length": String(26 * 1024 * 1024) } }));
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId, { maxBytes: 25 * 1024 ** 2, partBytes: 32 * 1024 ** 2 }), { code: "size_limit", message: "Attachment exceeds server safety cap of 26214400 bytes." });
  assert.equal(cancelled, true);
});

test("streaming size cap works without Content-Length and cancels oversized body", async () => {
  let cancelled = false;
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId, { maxBytes: 25 * 1024 ** 2, partBytes: 32 * 1024 ** 2 }), { code: "size_limit", message: "Attachment exceeds server safety cap of 26214400 bytes." });
  assert.equal(cancelled, true);
});

test("interrupted stream never produces a partial R2 object", async () => {
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error(file.download_url)); },
  })));
  await assert.rejects(uploadFile(file, { put: () => assert.fail("must not write") }, requestId), { code: "source_read_failed" });
  assert.ok(!JSON.stringify(logs).includes("do-not-log"));
});

test("R2 failure is identifiable and raw storage exceptions are not logged", async () => {
  mock.method(globalThis, "fetch", async () => new Response("test"));
  await assert.rejects(uploadFile(file, { put: async () => { throw new Error("private R2 exception"); } }, requestId), { code: "storage_write_failed" });
  assert.equal(logs.at(-1).stage, "storage");
  assert.ok(!JSON.stringify(logs).includes("private R2 exception"));
  await assert.rejects(uploadFile(file, { put: async () => null }, requestId), { code: "storage_write_failed" });
});

function mockBucket({ failPart, failComplete, partDelay } = {}) {
  const receipts = new Map(), payloads = new Map();
  let aborted = 0, active = 0, peak = 0;
  const uploaded = [], order = [], buffers = new Set();
  const bucket = {
    async put(key, data, opts) {
      if (key.startsWith("checksums/")) receipts.set(key, data);
      else payloads.set(key, { bytes: Buffer.from(data), customMetadata: opts.customMetadata });
      return {};
    },
    async createMultipartUpload(key) {
      return {
        async uploadPart(partNumber, bytes) {
          peak = Math.max(peak, ++active);
          buffers.add(bytes.buffer);
          const original = Buffer.from(bytes);
          try {
            if (partDelay) await partDelay(partNumber);
            if (partNumber === failPart) throw new Error("part failed");
            assert.deepEqual(Buffer.from(bytes), original, "in-flight buffer must not be overwritten");
            uploaded[partNumber - 1] = Buffer.from(bytes);
            order.push(partNumber);
            return { partNumber, etag: String(partNumber) };
          } finally { active--; }
        },
        async complete(parts) {
          assert.equal(active, 0);
          assert.equal(parts.length, uploaded.length);
          assert.deepEqual(parts.map(part => part.partNumber), uploaded.map((_, i) => i + 1));
          assert.ok(receipts.has(checksumKey(key)), "digest must exist before publication");
          if (failComplete) throw new Error("complete failed");
          payloads.set(key, { bytes: Buffer.concat(uploaded) });
          return {};
        },
        async abort() { assert.equal(active, 0, "must settle writes before abort"); aborted++; },
      };
    },
    async delete(keys) {
      for (const key of [keys].flat()) { receipts.delete(key); payloads.delete(key); }
    },
    async get(key) {
      const value = receipts.get(key);
      return value ? { size: value.length, text: async () => value } : null;
    },
  };
  return { bucket, receipts, payloads, uploaded, order, buffers, get peak() { return peak; }, get aborted() { return aborted; } };
}
function segmented(bytes, sizes) {
  let offset = 0, index = 0;
  return new ReadableStream({
    pull(c) {
      if (offset === bytes.length) { c.close(); return; }
      const next = Math.min(bytes.length, offset + sizes[index++ % sizes.length]);
      c.enqueue(bytes.subarray(offset, next)); offset = next;
    },
  });
}
test("randomized chunk boundaries preserve exact bytes and SHA-256 across part boundaries", async () => {
  for (const length of [0, 1, 15, 16, 17, 31, 32, 33, 251, 1024]) {
    const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 73 + length) % 256));
    for (const sizes of [[1], [7, 31, 3], [61, 1, 16]]) {
      const store = mockBucket();
      const f = mock.method(globalThis, "fetch", async () => new Response(segmented(bytes, sizes)));
      const result = await uploadFile(file, store.bucket, requestId, { partBytes: 16, maxBytes: 2048 });
      assert.equal(result.size, length);
      assert.deepEqual(store.payloads.get(result.key).bytes, bytes);
      assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(await storedSha256(store.bucket, { key: result.key, customMetadata: store.payloads.get(result.key).customMetadata }), result.sha256);
      if (length > 16) assert.ok(store.uploaded.slice(0, -1).every(p => p.length === 16));
      else assert.equal(store.uploaded.length, 0);
      f.mock.restore();
    }
  }
});
test("default four buffers overlap writes and preserve ordering and bytes", async () => {
  assert.equal(PART_BYTES, 8 * 1024 ** 2);
  assert.equal(PART_CONCURRENCY, 4);
  const bytes = Buffer.from(Array.from({ length: 16 * 8 + 7 }, (_, i) => i % 251));
  const store = mockBucket({ partDelay: n => delay(n % 2 === 1 ? 25 : 1) });
  mock.method(globalThis, "fetch", async () => new Response(segmented(bytes, [9, 33, 7])));
  const result = await uploadFile(file, store.bucket, requestId, { partBytes: 16 });
  assert.equal(store.peak, 4);
  assert.equal(store.buffers.size, 4);
  assert.notEqual(store.order[0], 1);
  assert.deepEqual(store.payloads.get(result.key).bytes, bytes);
  assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(logs.at(-1).peak_parallel_parts, 4);
  assert.equal(logs.at(-1).allocated_part_bytes, 64);
  assert.equal(logs.at(-1).multipart_parts, 9);
});

test("a slow oldest part does not block reuse of a completed buffer", async () => {
  let release, fifthStartedWhileFirstPending = false, firstReleased = false;
  const first = new Promise(resolve => { release = resolve; });
  const fallback = setTimeout(() => { firstReleased = true; release(); }, 500);
  const bytes = Buffer.from(Array.from({ length: 16 * 8 + 7 }, (_, i) => i % 251));
  const store = mockBucket({ partDelay: number => {
    if (number === 5) { fifthStartedWhileFirstPending = !firstReleased; release(); }
    if (number === 1) return first;
    return delay(10);
  } });
  mock.method(globalThis, "fetch", async () => new Response(bytes));
  try {
    const result = await uploadFile(file, store.bucket, requestId, { partBytes: 16 });
    assert.equal(fifthStartedWhileFirstPending, true, "fifth part must start without waiting for first");
    assert.equal(store.peak, 4);
    assert.equal(store.buffers.size, 4);
    assert.deepEqual(store.payloads.get(result.key).bytes, bytes);
    assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
  } finally { clearTimeout(fallback); }
});

test("parallel part failure drains four writes before aborting, never publishes", async () => {
  const store = mockBucket({ failPart: 4, partDelay: n => delay(n === 4 ? 1 : 25) });
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array(96)));
  await assert.rejects(uploadFile(file, store.bucket, requestId, { partBytes: 16 }), { code: "storage_write_failed" });
  assert.equal(store.peak, 4);
  assert.equal(store.aborted, 1);
  assert.equal(store.payloads.size, 0);
  assert.equal(store.receipts.size, 0);
  assert.equal(logs.at(-1).stage, "storage");
});

test("exact default part boundary uses one PUT", async () => {
  const bytes = new Uint8Array(PART_BYTES).fill(7);
  const store = mockBucket();
  mock.method(globalThis, "fetch", async () => new Response(bytes));
  const result = await uploadFile(file, store.bucket, requestId);
  assert.equal(store.uploaded.length, 0);
  assert.equal(logs.at(-1).allocated_part_bytes, PART_BYTES);
  assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(store.payloads.get(result.key).bytes, Buffer.from(bytes));
});

test("source failure during pending write drains before abort and preserves source error", async () => {
  const store = mockBucket({ partDelay: () => delay(25) });
  let sent = false;
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(c) {
      if (!sent) { sent = true; c.enqueue(new Uint8Array(17)); }
      else c.error(new Error("interrupted"));
    },
  }, { highWaterMark: 0 })));
  await assert.rejects(uploadFile(file, store.bucket, requestId, { partBytes: 16 }), { code: "source_read_failed" });
  assert.equal(store.aborted, 1);
  assert.equal(store.payloads.size, 0);
  assert.equal(store.receipts.size, 0);
});

test("serial fallback uses one reusable buffer", async () => {
  const bytes = new Uint8Array(80).fill(9);
  const store = mockBucket({ partDelay: () => delay(1) });
  mock.method(globalThis, "fetch", async () => new Response(bytes));
  const result = await uploadFile(file, store.bucket, requestId, { partBytes: 16, partConcurrency: 1 });
  assert.equal(store.peak, 1);
  assert.equal(store.buffers.size, 1);
  assert.deepEqual(store.payloads.get(result.key).bytes, Buffer.from(bytes));
});

test("multipart failure aborts upload and removes private digest", async () => {
  for (const config of [{ failPart: 2 }, { failComplete: true }]) {
    const store = mockBucket(config);
    const f = mock.method(globalThis, "fetch", async () => new Response(new Uint8Array(80)));
    await assert.rejects(uploadFile(file, store.bucket, requestId, { partBytes: 16 }), { code: "storage_write_failed" });
    assert.equal(store.aborted, 1);
    assert.equal(store.receipts.size, 0);
    assert.equal(store.payloads.size, 0);
    f.mock.restore();
  }
});
test("truncated declared length cannot publish", async () => {
  const store = mockBucket();
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array(48), { headers: { "Content-Length": "49" } }));
  await assert.rejects(uploadFile(file, store.bucket, requestId, { partBytes: 16 }), { code: "source_read_failed" });
  assert.equal(store.aborted, 1);
  assert.equal(store.payloads.size, 0);
});
test("idle source aborts without publication", async () => {
  const store = mockBucket();
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ pull() {} })));
  await assert.rejects(uploadFile(file, store.bucket, requestId, { idleMs: 15, totalMs: 1000 }), { code: "source_timeout" });
  assert.equal(store.payloads.size, 0);
});
test("multipart size limit aborts already uploaded parts", async () => {
  const store = mockBucket();
  mock.method(globalThis, "fetch", async () => new Response(segmented(Buffer.alloc(90), [12])));
  await assert.rejects(uploadFile(file, store.bucket, requestId, { maxBytes: 64, partBytes: 16 }), { code: "size_limit" });
  assert.equal(store.aborted, 1);
  assert.equal(store.payloads.size, 0);
});
test("large streamed input keeps individual writes bounded", async () => {
  const length = 128 * 1024 ** 2 + 17, part = PART_BYTES;
  const block = new Uint8Array(1024 ** 2).fill(21);
  let remaining = length, uploaded = 0, maxPart = 0, partCount = 0;
  const reference = createHash("sha256");
  const bucket = {
    async createMultipartUpload() { return {
      async uploadPart(partNumber, bytes) {
        uploaded += bytes.length; maxPart = Math.max(maxPart, bytes.length); partCount++;
        reference.update(bytes); return { partNumber, etag: String(partNumber) };
      },
      async complete(parts) { assert.equal(parts.length, partCount); return {}; },
      async abort() { assert.fail("unexpected abort"); },
    }; },
    async put(key, value) { assert.equal(value, reference.digest("hex")); return {}; },
    async delete() { assert.fail("unexpected delete"); },
  };
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(c) {
      if (!remaining) { c.close(); return; }
      const size = Math.min(remaining, block.length);
      c.enqueue(block.subarray(0, size)); remaining -= size;
    },
  })));
  const result = await uploadFile(file, bucket, requestId);
  assert.equal(result.size, length); assert.equal(uploaded, length); assert.equal(maxPart, part);
  assert.equal(partCount, Math.ceil(length / part));
  assert.equal(logs.at(-1).allocated_part_bytes, PART_BYTES * PART_CONCURRENCY);
});
