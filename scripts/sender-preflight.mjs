// Pre-flight validation of the Resend sender configuration.
//
// Why this exists: the Resend call is the *last* step of send-digest.mjs, so a
// broken sender (lapsed domain, missing secret, revoked key) is only discovered
// after Stage 1 and Stage 2 have both run. On 2026-12-15 that cost a full
// Haiku + Sonnet cycle — research, 7 candidates, a written digest — before the
// send came back `403 The carroll.consulting domain is not verified`. Checking
// the sender up front turns that into a two-second failure.
//
// Design rule: only block on a *definitive* negative. An inconclusive check
// (network blip, Resend 5xx, unexpected payload) must not stop a digest that
// would otherwise have shipped, so those paths warn and continue — the real
// send is still there as the backstop.

// `limit` guards against a paginated domain list: a FROM_EMAIL domain sitting
// past the default page would otherwise look absent and be blocked as a
// definitive negative. Resend ignores the parameter if it does not paginate.
const DOMAINS_ENDPOINT = "https://api.resend.com/domains?limit=100";
const PREFLIGHT_TIMEOUT_MS = 15_000;

// Resend's shared senders need no domain of your own, and never appear in
// GET /domains — so a FROM_EMAIL on one of these skips the verification check
// rather than failing it as "domain not found".
const SHARED_SENDER_DOMAINS = new Set(["resend.dev", "resend.com"]);

const VERIFIED = "verified";

// Hints below deliberately name the shared sender by its DOMAIN rather than as
// a full address. redactFailureRecord() runs redactPii() over `hint`, and its
// EMAIL_RE would rewrite any literal address to [REDACTED_EMAIL] — which is
// right for a recipient but would gut the one instruction worth reading. The
// domain alone has no "@", so it survives into cache/last-failure.json intact.
const SHARED_SENDER_HINT =
  "set FROM_EMAIL to Resend's shared onboarding sender on the resend.dev domain (listed at https://resend.com/domains; it only delivers to your own Resend account address)";

// Accepts both bare addresses and "Display Name <addr@host>" — Resend allows
// either in `from`, and the workflow passes FROM_EMAIL through untouched.
export function senderDomain(address) {
  const angled = /<([^>]*)>\s*$/.exec(address ?? "");
  const bare = (angled ? angled[1] : (address ?? "")).trim();
  const at = bare.lastIndexOf("@");
  if (at === -1 || at === bare.length - 1) return null;
  return bare.slice(at + 1).toLowerCase();
}

// Decides pass/fail from an already-fetched domain list. Split out from the
// network call so the decision table is unit-testable without stubbing fetch.
// Returns null to proceed, or a recordFailure()-shaped object to stop.
export function evaluateSenderDomain(fromEmail, domains) {
  const domain = senderDomain(fromEmail);
  if (!domain) {
    return {
      kind: "RESEND_PREFLIGHT_CONFIG", subjectTag: "CONFIG", stage: "Sender pre-flight",
      summary: "FROM_EMAIL is not a usable email address.",
      hint: `Set the FROM_EMAIL GitHub secret to an address on a verified domain, or ${SHARED_SENDER_HINT}. Then re-dispatch.`,
      detail: "FROM_EMAIL parsed to no domain part.",
    };
  }

  if (SHARED_SENDER_DOMAINS.has(domain)) {
    console.log(`Sender pre-flight: ${domain} is a Resend shared sender — no domain verification required.`);
    return null;
  }

  const match = domains.find((d) => String(d?.name ?? "").toLowerCase() === domain);

  if (!match) {
    return {
      kind: "RESEND_PREFLIGHT_DOMAIN_MISSING", subjectTag: "CONFIG", stage: "Sender pre-flight",
      summary: `The FROM_EMAIL domain "${domain}" is not registered on this Resend account.`,
      hint: `Add and verify the domain at https://resend.com/domains, or ${SHARED_SENDER_HINT}. Then re-dispatch.`,
      detail: `Domains on the account: ${domains.map((d) => `${d?.name}=${d?.status}`).join(", ") || "(none)"}`,
    };
  }

  if (String(match.status).toLowerCase() !== VERIFIED) {
    return {
      kind: "RESEND_PREFLIGHT_DOMAIN_UNVERIFIED", subjectTag: "CONFIG", stage: "Sender pre-flight",
      summary: `The FROM_EMAIL domain "${domain}" is registered but not verified (status: ${match.status}).`,
      // The failure email itself goes out through this same FROM_EMAIL, so it
      // cannot be delivered while the sender is broken. Point at the committed
      // record instead of implying an alert is on its way.
      hint: `Re-add the DNS records shown at https://resend.com/domains and verify, or ${SHARED_SENDER_HINT}. Note that no alert email can reach you while the sender is broken — cache/last-failure.json on main is the record. Then re-dispatch.`,
      detail: `Domain status reported by Resend: ${match.status}`,
    };
  }

  console.log(`Sender pre-flight: ${domain} is verified on Resend.`);
  return null;
}

// Checks the sender before any paid model call. Returns null to proceed, or a
// recordFailure()-shaped object to stop. `fetchImpl` is injectable for tests.
export async function preflightSender({ env = process.env, fetchImpl = fetch } = {}) {
  const missing = ["RESEND_API_KEY", "FROM_EMAIL", "TO_EMAIL"].filter((k) => !env[k]);
  if (missing.length > 0) {
    return {
      kind: "RESEND_PREFLIGHT_CONFIG", subjectTag: "CONFIG", stage: "Sender pre-flight",
      summary: `Missing required send configuration: ${missing.join(", ")}.`,
      hint: "Set the missing GitHub secret(s) under Settings → Secrets and variables → Actions, then re-dispatch.",
      detail: `Absent or empty environment variable(s): ${missing.join(", ")}`,
    };
  }

  let res;
  try {
    res = await fetchImpl(DOMAINS_ENDPOINT, {
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` },
      signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS),
    });
  } catch (err) {
    // Inconclusive — let the real send decide.
    console.warn(`Sender pre-flight: could not reach Resend (${err.message}); continuing to the real send.`);
    return null;
  }

  // A bad key is definitive and would fail the send too, so stop here.
  if (res.status === 401) {
    return {
      kind: "RESEND_PREFLIGHT_AUTH", subjectTag: "AUTH", stage: "Sender pre-flight",
      summary: "Resend rejected the API key.",
      hint: "Generate a new key at https://resend.com/api-keys, update the RESEND_API_KEY GitHub secret, then re-dispatch.",
      detail: "HTTP 401 from GET /domains.",
    };
  }

  if (!res.ok) {
    console.warn(`Sender pre-flight: Resend returned ${res.status} listing domains; continuing to the real send.`);
    return null;
  }

  let domains;
  try {
    const body = await res.json();
    domains = Array.isArray(body?.data) ? body.data : null;
  } catch {
    domains = null;
  }
  if (!domains) {
    console.warn("Sender pre-flight: unexpected domain-list payload; continuing to the real send.");
    return null;
  }

  return evaluateSenderDomain(env.FROM_EMAIL, domains);
}
