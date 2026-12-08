/**
 * Example crypto snippets for request scripts, kept outside the React component so the
 * unit tests run exactly this code.
 *
 * - Encrypt body: AES-256-GCM with a shared key from `ENCRYPTION_KEY` (standard base64).
 *   The body becomes a JSON envelope `{ "iv": "<base64>", "data": "<base64>" }`.
 * - Decrypt response: opens an `{ iv, data }` envelope with the same key; anything else
 *   (plain JSON, text, empty or 204 bodies) passes through untouched.
 * - Sign query: adds `ts`, sorts the params, HMAC-SHA256s the query string with
 *   `SIGNING_SECRET` and adds `sig`.
 *
 * Keys and helpers are cached in `pm.context` (per send, in memory only). Scripts can't use
 * `export` / `import`. Written with String.raw so regex backslashes survive; the code must
 * not contain `${` (it would be interpolated here).
 */

/** Pre-request: encrypt the body into an `{ iv, data }` envelope. */
export const ENCRYPT_BODY_SNIPPET_CODE = String.raw`// Encrypt body (AES-GCM, shared key). ENCRYPTION_KEY = 32-byte key, standard base64.
// Scripts can't use export / import: helpers live here and are shared through pm.context.
const toBase64 = (bytes) => {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const rawKey = fromBase64((pm.environment.get("ENCRYPTION_KEY") || "").trim());
if (rawKey.length !== 32) throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt", "decrypt"]);

// Cached for the Before Response script of this send.
pm.context.crypto = {
  key,
  toBase64,
  fromBase64,
  encrypt: async (plaintext) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
    return { iv: toBase64(iv), data: toBase64(data) };
  },
  decrypt: async (envelope) => {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(envelope.iv) }, key, fromBase64(envelope.data)
    );
    return new TextDecoder().decode(plain);
  },
};

// Only raw bodies (JSON, text, ...) are encrypted; form, file and empty bodies pass through.
if (pm.request.body.mode === "raw") {
  // Resolve {{variables}} first: once encrypted, the sender can no longer substitute them.
  const plaintext = pm.variables.replaceIn(pm.request.body.raw);
  const envelope = await pm.context.crypto.encrypt(plaintext);
  pm.request.bodyType = "json"; // set before the body so it is written as JSON
  pm.request.body = JSON.stringify(envelope);
  pm.request.headers.upsert({ key: "Content-Type", value: "application/json" });
  pm.request.headers.upsert({ key: "X-Payload-Format", value: "envelope-v1" });
}
`;

/** Before Response: open an `{ iv, data }` envelope with the cached key. */
export const DECRYPT_RESPONSE_SNIPPET_CODE = String.raw`// Decrypt response (AES-GCM) with the key cached by the Pre-request script.
// Only { "iv": "...", "data": "..." } envelopes are decrypted; other bodies pass through.
const helpers = pm.context.crypto;
let envelope = null;
try {
  envelope = pm.response.text() ? pm.response.json() : null;
} catch {
  envelope = null; // not JSON: leave it alone
}
if (
  helpers &&
  envelope && typeof envelope === "object" &&
  typeof envelope.iv === "string" && typeof envelope.data === "string"
) {
  // The plaintext as is: JSON stays JSON text, anything else stays text.
  pm.response.setBody(await helpers.decrypt(envelope));
}
`;

/** Pre-request: sign the query string with HMAC-SHA256. */
export const SIGN_QUERY_SNIPPET_CODE = String.raw`// Sign query string (HMAC-SHA256) with SIGNING_SECRET; adds ts and sig params.
const query = pm.request.url.query;

// Resolve {{variables}} in keys and values, then drop every old ts / sig row (also when the
// key was a template that resolves to one of them) and add a fresh ts.
const resolve = (text) => {
  const once = pm.variables.replaceIn(text ?? "");
  // The sender substitutes {{variables}} once more in what we send, so a value that would
  // still change (a variable holding another {{placeholder}}) could not match the signature.
  if (pm.variables.replaceIn(once) !== once) {
    throw new Error("Query value " + JSON.stringify(text) + " resolves to another {{placeholder}}; it cannot be signed");
  }
  return once;
};
const params = query
  .all()
  .map(({ key, value }) => [resolve(key), resolve(value)])
  .filter(([key]) => key !== "ts" && key !== "sig");
params.push(["ts", String(Math.floor(Date.now() / 1000))]);

// Canonical string: params sorted by key, URL-encoded.
params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const canonical = new URLSearchParams(params).toString();

const secret = pm.environment.get("SIGNING_SECRET");
if (!secret) throw new Error("Set SIGNING_SECRET in the environment");
const hmacKey = await crypto.subtle.importKey(
  "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
);
const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(canonical)));
const sig = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");

// Send exactly the signed params (resolved and sorted), then the signature.
query.clear();
for (const [key, value] of params) query.add({ key, value });
query.add({ key: "sig", value: sig });
`;
