import { AwsClient } from "aws4fetch";

export const DEFAULT_DOWNLOAD_TTL = 3600;
export const MAX_DOWNLOAD_TTL = 7 * 24 * 3600;
interface SigningEnv {
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}
export function hasR2Signer(env: SigningEnv): boolean {
  return /^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID ?? "") &&
    Boolean(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY);
}
export async function signR2Download(env: SigningEnv, key: string, ttl: number): Promise<string> {
  if (!hasR2Signer(env)) throw new Error("R2 signing is not configured");
  if (!/^chatgpt\/[0-9a-f-]{36}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(key) ||
      !Number.isInteger(ttl) || ttl < 60 || ttl > MAX_DOWNLOAD_TTL) throw new Error("Invalid download key or expiry");
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    service: "s3", region: "auto",
  });
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/chatgpt-transfer/${key}`);
  url.searchParams.set("X-Amz-Expires", String(ttl));
  return (await client.sign(new Request(url, { method: "GET" }), { aws: { signQuery: true } })).url;
}
