import { test } from "node:test";
import assert from "node:assert/strict";
import { senderDomain, evaluateSenderDomain, preflightSender } from "./sender-preflight.mjs";
import { redactFailureRecord } from "./redact-pii.mjs";

const VERIFIED_DOMAINS = [{ name: "carroll.consulting", status: "verified" }];

test("senderDomain parses bare and display-name addresses", () => {
  assert.equal(senderDomain("digest@carroll.consulting"), "carroll.consulting");
  assert.equal(senderDomain("AI Digest <digest@carroll.consulting>"), "carroll.consulting");
  assert.equal(senderDomain("Digest <DIGEST@Carroll.Consulting>"), "carroll.consulting");
});

test("senderDomain returns null for unusable input", () => {
  for (const bad of [undefined, null, "", "not-an-address", "trailing@", "<>"]) {
    assert.equal(senderDomain(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("a verified domain passes", () => {
  assert.equal(evaluateSenderDomain("digest@carroll.consulting", VERIFIED_DOMAINS), null);
});

test("Resend shared senders pass without appearing in the domain list", () => {
  assert.equal(evaluateSenderDomain("onboarding@resend.dev", []), null);
  assert.equal(evaluateSenderDomain("onboarding@resend.com", []), null);
});

// The 2026-12-15 regression: domain registered but lapsed, all records failed.
test("an unverified domain is blocked", () => {
  const failure = evaluateSenderDomain("digest@carroll.consulting", [
    { name: "carroll.consulting", status: "failed" },
  ]);
  assert.equal(failure?.kind, "RESEND_PREFLIGHT_DOMAIN_UNVERIFIED");
  assert.match(failure.summary, /not verified/);
  assert.match(failure.detail, /failed/);
});

test("a pending domain is blocked too", () => {
  const failure = evaluateSenderDomain("digest@carroll.consulting", [
    { name: "carroll.consulting", status: "pending" },
  ]);
  assert.equal(failure?.kind, "RESEND_PREFLIGHT_DOMAIN_UNVERIFIED");
});

test("a domain absent from the account is blocked", () => {
  const failure = evaluateSenderDomain("digest@somewhere-else.com", VERIFIED_DOMAINS);
  assert.equal(failure?.kind, "RESEND_PREFLIGHT_DOMAIN_MISSING");
  assert.match(failure.detail, /carroll\.consulting=verified/);
});

test("an unparseable FROM_EMAIL is blocked", () => {
  const failure = evaluateSenderDomain("not-an-address", VERIFIED_DOMAINS);
  assert.equal(failure?.kind, "RESEND_PREFLIGHT_CONFIG");
});

const FULL_ENV = {
  RESEND_API_KEY: "re_test",
  FROM_EMAIL: "digest@carroll.consulting",
  TO_EMAIL: "someone@example.com",
};
const neverCalled = () => assert.fail("fetch should not have been called");

test("missing secrets are reported before any network call", async () => {
  for (const key of ["RESEND_API_KEY", "FROM_EMAIL", "TO_EMAIL"]) {
    const env = { ...FULL_ENV, [key]: "" };
    const failure = await preflightSender({ env, fetchImpl: neverCalled });
    assert.equal(failure?.kind, "RESEND_PREFLIGHT_CONFIG");
    assert.match(failure.summary, new RegExp(key));
  }
});

test("a verified domain passes the full check", async () => {
  const failure = await preflightSender({
    env: FULL_ENV,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: VERIFIED_DOMAINS }) }),
  });
  assert.equal(failure, null);
});

test("a rejected API key is blocked", async () => {
  const failure = await preflightSender({
    env: FULL_ENV,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  });
  assert.equal(failure?.kind, "RESEND_PREFLIGHT_AUTH");
});

// Inconclusive outcomes must never block a digest that would otherwise ship —
// the real send remains the backstop.
test("network failure does not block the run", async () => {
  const failure = await preflightSender({
    env: FULL_ENV,
    fetchImpl: async () => { throw new Error("ECONNRESET"); },
  });
  assert.equal(failure, null);
});

test("a Resend 5xx does not block the run", async () => {
  const failure = await preflightSender({
    env: FULL_ENV,
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(failure, null);
});

test("an unexpected payload does not block the run", async () => {
  for (const body of [{}, { data: null }, { data: "nope" }]) {
    const failure = await preflightSender({
      env: FULL_ENV,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }),
    });
    assert.equal(failure, null, `expected no block for ${JSON.stringify(body)}`);
  }
});

// These records are written to cache/last-failure.json through
// redactFailureRecord(), whose EMAIL_RE rewrites any literal address to
// [REDACTED_EMAIL]. Naming the shared sender as a full address would therefore
// erase the one instruction the reader needs, so the hints name a domain only.
test("hints survive PII redaction with no address scrubbed out", () => {
  const records = [
    evaluateSenderDomain("not-an-address", []),
    evaluateSenderDomain("digest@carroll.consulting", [{ name: "carroll.consulting", status: "failed" }]),
    evaluateSenderDomain("digest@gone.example", VERIFIED_DOMAINS),
  ];
  for (const record of records) {
    assert.ok(record, "expected a failure record");
    const hint = redactFailureRecord(record).hint;
    assert.doesNotMatch(hint, /REDACTED/, `hint was redacted: ${hint}`);
    assert.match(hint, /resend\.dev/, `hint lost the shared-sender pointer: ${hint}`);
  }
});

test("unparseable JSON does not block the run", async () => {
  const failure = await preflightSender({
    env: FULL_ENV,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }),
  });
  assert.equal(failure, null);
});
