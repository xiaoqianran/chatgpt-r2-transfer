import assert from "node:assert/strict";
import { test } from "node:test";
import { authHandler } from "../src/auth.ts";

test("authorization refuses absent owner configuration", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize"), {});
  assert.equal(response.status, 503);
});

test("existing owner configuration stays compatible and malformed OAuth request is rejected", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize"), {
    OWNER_PASSWORD: "test-fixture",
  });
  assert.equal(response.status, 400);
});

test("invalid passphrase cannot approve consent", async () => {
  const form = new URLSearchParams({decision: "approve", handle: "test", password: "wrong"});
  const response = await authHandler.fetch(new Request("https://example.com/authorize", {
    method: "POST", body: form,
  }), { OWNER_PASSWORD: "test-fixture" });
  assert.equal(response.status, 403);
});
