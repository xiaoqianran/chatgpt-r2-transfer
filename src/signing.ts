import { AwsClient } from "aws4fetch";

export const FILE_RETENTION_SECONDS = 12 * 3600;
export const DEFAULT_DOWNLOAD_TTL = FILE_RETENTION_SECONDS;
export const MAX_DOWNLOAD_TTL = FILE_RETENTION_SECONDS;

export function objectExpiresAt(uploaded: Date): number {
  return Math.floor(uploaded.getTime() / 1000) + FILE_RETENTION_SECONDS;
}

// Re-signing must never reset the object's lifetime.
export function downloadExpiry(uploaded: Date, now: number, requestedTtl = DEFAULT_DOWNLOAD_TTL): number | null {
  const expires = Math.min(objectExpiresAt(uploaded), now + requestedTtl);
  return Number.isSafeInteger(expires) && expires > now ? expires : null;
}
interface SigningEnv {
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}
export function hasR2Signer(env: SigningEnv): boolean {
  return /^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID ?? "") &&
    Boolean(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY);
}
export async function signR2Download(env: SigningEnv, key: string, ttl: number, now = Math.floor(Date.now() / 1000)): Promise<string> {
  if (!hasR2Signer(env)) throw new Error("R2 signing is not configured");
  if (!/^chatgpt\/[0-9a-f-]{36}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(key) ||
      !Number.isInteger(ttl) || ttl < 1 || ttl > MAX_DOWNLOAD_TTL || !Number.isSafeInteger(now)) throw new Error("Invalid download key or expiry");
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    service: "s3", region: "auto",
  });
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/chatgpt-transfer/${key}`);
  url.searchParams.set("X-Amz-Expires", String(ttl));
  const datetime = new Date(now * 1000).toISOString().replace(/[-:]|\.\d{3}/g, "");
  return (await client.sign(new Request(url, { method: "GET" }), { aws: { signQuery: true, datetime } })).url;
}
