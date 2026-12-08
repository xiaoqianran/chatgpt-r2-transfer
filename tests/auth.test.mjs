import assert from "node:assert/strict";
import { test } from "node:test";
import { authHandler } from "../src/auth.ts";

test("authorization refuses absent owner configuration", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize"), {});
  assert.equal(response.status, 503);
});

test("12-character owner configuration passes minimum and malformed OAuth request is rejected", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize"), {
    OWNER_PASSWORD: "a".repeat(12),
  });
  assert.equal(response.status, 400);
});

test("invalid passphrase cannot approve consent", async () => {
  const form = new URLSearchParams({decision: "approve", handle: "test", password: "wrong"});
  const response = await authHandler.fetch(new Request("https://example.com/authorize", {
    method: "POST", body: form,
  }), { OWNER_PASSWORD: "a".repeat(12) });
  assert.equal(response.status, 403);
});

test("11-character owner configuration is rejected", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize"), {
    OWNER_PASSWORD: "a".repeat(11),
  });
  assert.equal(response.status, 503);
});

test("longer owner configuration is accepted and consent form enforces minimum 12", async () => {
  const response = await authHandler.fetch(new Request("https://example.com/authorize?client_id=test&response_type=code"), {
    OWNER_PASSWORD: "a".repeat(24),
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({}),
      describeConsent: async () => ({clientName: "Test", redirectHost: "example.com", scope: []}),
      beginConsent: async () => ({headers: new Headers(), handle: "test"}),
    },
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /minlength="12"/);
});
