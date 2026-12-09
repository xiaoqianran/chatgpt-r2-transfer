import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { hasR2Signer, signR2Download, MAX_DOWNLOAD_TTL, DEFAULT_DOWNLOAD_TTL, objectExpiresAt, downloadExpiry } from "../src/signing.ts";

const env = { R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "test-access", R2_SECRET_ACCESS_KEY: "test-secret" };
const key = "chatgpt/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/file.png";
test("native S3 GET URL is independently verified by SigV4", async () => {
  assert.ok(hasR2Signer(env));
  const url = new URL(await signR2Download(env, key, 3600));
  assert.equal(url.hostname, env.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com");
  assert.equal(url.pathname, "/chatgpt-transfer/" + key);
  assert.equal(url.searchParams.get("X-Amz-Expires"), "3600");
  const signature = url.searchParams.get("X-Amz-Signature");
  const credential = url.searchParams.get("X-Amz-Credential");
  const date = url.searchParams.get("X-Amz-Date");
  const scope = credential.split("/").slice(1).join("/");
  assert.equal(scope, date.slice(0, 8) + "/auto/s3/aws4_request");
  assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
  const encode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const query = [...url.searchParams].filter(([k]) => k !== "X-Amz-Signature")
    .map(([k,v]) => [encode(k), encode(v)]).sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    .map(([k,v]) => k + "=" + v).join("&");
  const canonical = ["GET", url.pathname, query, "host:" + url.host + "\n", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const hmac = (k,v) => createHmac("sha256",k).update(v).digest();
  const signingKey = ["auto", "s3", "aws4_request"].reduce(hmac, hmac("AWS4" + env.R2_SECRET_ACCESS_KEY, date.slice(0,8)));
  assert.equal(signature, createHmac("sha256", signingKey).update(stringToSign).digest("hex"));
  assert.ok(!url.href.includes(env.R2_SECRET_ACCESS_KEY));
});
test("signer refuses absent configuration, arbitrary paths and out of range expiration", async () => {
  assert.equal(hasR2Signer({}), false);
  assert.equal(hasR2Signer({ ...env, R2_ACCOUNT_ID: "invalid" }), false);
  await assert.rejects(signR2Download({}, key, 3600));
  await assert.rejects(signR2Download(env, "other/file", 3600));
  await assert.rejects(signR2Download(env, key, MAX_DOWNLOAD_TTL + 1));
  assert.equal(new URL(await signR2Download(env, key, MAX_DOWNLOAD_TTL)).searchParams.get("X-Amz-Expires"), String(MAX_DOWNLOAD_TTL));
});

test("object lifetime is fixed at twelve hours, even when signing again", () => {
  const uploaded = new Date("2026-12-09T00:00:00.999Z");
  const start = Math.floor(uploaded.getTime() / 1000);
  assert.equal(DEFAULT_DOWNLOAD_TTL, 43200);
  assert.equal(MAX_DOWNLOAD_TTL, 43200);
  assert.equal(objectExpiresAt(uploaded), start + 43200);
  assert.equal(downloadExpiry(uploaded, start), start + 43200);
  assert.equal(downloadExpiry(uploaded, start + 36000), start + 43200);
  assert.equal(downloadExpiry(uploaded, start + 36000, 60), start + 36060);
  assert.equal(downloadExpiry(uploaded, start + 43199), start + 43200);
  assert.equal(downloadExpiry(uploaded, start + 43200), null);
  assert.equal(downloadExpiry(uploaded, start + 43201), null);
});
test("native signature uses the exact shared signing second and remaining TTL", async () => {
  const uploaded = new Date("2026-12-09T00:00:00Z");
  const now = objectExpiresAt(uploaded) - 1;
  const expires = downloadExpiry(uploaded, now);
  const url = new URL(await signR2Download(env, key, expires - now, now));
  assert.equal(url.searchParams.get("X-Amz-Date"), "20261209T115959Z");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "1");
  await assert.rejects(signR2Download(env, key, 0, now));
});
