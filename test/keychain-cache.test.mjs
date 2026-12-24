import { test } from "node:test";
import assert from "node:assert/strict";
import { platform } from "node:os";
import { encodeForKeychain, decodeFromKeychain, writeToCache, readFromCache, clearCache, cacheBackend } from "../src/keys.mjs";

// Shaped like a GitHub App key: header, 25 base64 lines, footer. Not a key.
const pemLike = ["-----BEGIN RSA PRIVATE KEY-----", ...Array.from({ length: 25 }, (_, i) => "QUJD".repeat(16) + String(i).padStart(1, "0")), "-----END RSA PRIVATE KEY-----"].join("\n");

test("single-line keys pass through the keychain codec untouched", () => {
  for (const v of ["sk-ant-api03-abc", "AIzaSyExample", "sk-proj-123", "5358451"]) {
    assert.equal(encodeForKeychain(v), v);
    assert.equal(decodeFromKeychain(v), v);
  }
});

test("a multi-line value is stored without newlines and reads back identical", () => {
  const stored = encodeForKeychain(pemLike);
  assert.ok(stored.startsWith("b64:"));
  assert.doesNotMatch(stored, /[^\x20-\x7e]/, "stored form must be printable ASCII, or `security -w` hex-encodes it");
  assert.equal(decodeFromKeychain(stored), pemLike);
});

test("non-ASCII and marker-prefixed values round-trip too", () => {
  for (const v of ["clé\tavecé", "b64:not-really-encoded", "ends with newline\n"]) {
    const stored = encodeForKeychain(v);
    assert.ok(stored.startsWith("b64:"));
    assert.equal(decodeFromKeychain(stored), v);
  }
});

test("entries cached before the codec existed decode unchanged", () => {
  assert.equal(decodeFromKeychain("legacy-plain-value"), "legacy-plain-value");
});

// Real Keychain round-trip. Writes one throwaway entry under the api-oracle
// service and removes it. Opt in: ORACLE_KEYCHAIN_TEST=1 on macOS.
test("macOS Keychain round-trips a PEM-shaped value", { skip: !(platform() === "darwin" && process.env.ORACLE_KEYCHAIN_TEST === "1" && cacheBackend() === "keychain") }, () => {
  const field = "ORACLE_TEST_MULTILINE";
  try {
    assert.equal(writeToCache(field, pemLike), "keychain");
    assert.equal(readFromCache(field), pemLike);
  } finally {
    clearCache(field);
  }
  assert.equal(readFromCache(field), null);
});
