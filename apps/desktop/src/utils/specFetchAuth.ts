/**
 * Authentication used when fetching an API specification (Swagger/OpenAPI JSON)
 * or discovering services via gRPC server reflection.
 *
 * This is deliberately separate from the folder's request auth (`settings.auth`):
 * changing how the spec is fetched never changes how endpoints authenticate.
 * Pure helpers, testable without rendering any UI.
 */

import type {
  CollectionAuthSettings,
  CollectionFolder,
  CollectionSettings,
} from '@api-lab/api-types';
import { resolveInheritedAuth, type ResolvedInheritedAuth } from './folderSettings.ts';
import {
  authFormFromSettings,
  buildAuthPayload,
  type AuthFormState,
  type AuthType,
} from './folderAuth.ts';

/** Default auth type for spec fetching: no authentication. */
export const DEFAULT_SPEC_AUTH_TYPE: AuthType = 'none';

export const SPEC_AUTH_TYPE_OPTIONS: { value: AuthType; label: string }[] = [
  { value: 'none', label: 'No Auth' },
  { value: 'inherit', label: 'Inherit auth from collection / folder' },
  { value: 'bearer', label: 'Bearer Token' },
  { value: 'basic', label: 'Basic Auth' },
  { value: 'custom', label: 'Custom Header' },
];

/** Reads a stored spec auth setting into editable form state (defaults to No Auth). */
export function specAuthFormFromSettings(
  auth: CollectionAuthSettings | undefined | null
): AuthFormState {
  const form = authFormFromSettings(auth);
  return { ...form, authType: auth?.auth_type || DEFAULT_SPEC_AUTH_TYPE };
}

/** Builds the persisted spec auth payload, keeping only fields relevant to the chosen type. */
export function buildSpecAuthPayload(form: AuthFormState): CollectionAuthSettings {
  return buildAuthPayload(form);
}

/** True when two spec auth forms would persist differently. */
export function isSpecAuthChanged(
  saved: CollectionAuthSettings | undefined | null,
  form: AuthFormState
): boolean {
  const a = buildSpecAuthPayload(specAuthFormFromSettings(saved));
  const b = buildSpecAuthPayload(form);
  return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * Resolves the auth actually used for fetching the spec.
 * - `inherit` follows the request auth chain from `folderId` (or the collection when
 *   there is no folder yet, e.g. when generating a new root folder).
 * - `none` (or an unresolvable inherit) returns null.
 */
export function resolveSpecFetchAuth(
  form: AuthFormState,
  collection: { id: string; name: string; settings?: CollectionSettings } | undefined,
  folders: CollectionFolder[],
  folderId: string | null | undefined
): CollectionAuthSettings | null {
  if (form.authType === 'none') return null;
  if (form.authType === 'inherit') {
    const inherited: ResolvedInheritedAuth | null = resolveInheritedAuth(collection, folders, folderId);
    return inherited ? inherited.auth : null;
  }
  return buildSpecAuthPayload(form);
}

/** Replaces `{{VAR}}` placeholders (case-insensitive fallback); unknown variables are kept as-is. */
export function substituteAuthVariables(text: string, variables?: Record<string, string>): string {
  if (!text || !variables) return text || '';
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, rawKey: string) => {
    if (rawKey in variables) return variables[rawKey];
    const lower = rawKey.toLowerCase();
    for (const [k, v] of Object.entries(variables)) {
      if (k.toLowerCase() === lower) return v;
    }
    return match;
  });
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Turns resolved auth into request headers (HTTP) / metadata (gRPC).
 * Header names are returned as typed; gRPC callers lower-case them natively.
 * Returns an empty object when there is nothing to send.
 */
export function buildSpecAuthHeaders(
  auth: CollectionAuthSettings | null | undefined,
  variables?: Record<string, string>
): Record<string, string> {
  if (!auth) return {};
  const type = String(auth.auth_type || '').toLowerCase();

  if (type === 'bearer') {
    const token = substituteAuthVariables(auth.token || '', variables).trim();
    if (!token) return {};
    return { Authorization: /^bearer\s/i.test(token) ? token : `Bearer ${token}` };
  }

  if (type === 'basic') {
    const username = substituteAuthVariables(auth.username || '', variables);
    const password = substituteAuthVariables(auth.password || '', variables);
    if (!username && !password) return {};
    return { Authorization: `Basic ${encodeBase64Utf8(`${username}:${password}`)}` };
  }

  if (type === 'custom') {
    const name = substituteAuthVariables(auth.header_name || '', variables).trim();
    const value = substituteAuthVariables(auth.header_value || '', variables).trim();
    if (!name || !value) return {};
    return { [name]: value };
  }

  return {};
}

/** Short label for the collapsed Authentication header, e.g. "Bearer". */
export function specAuthSummary(form: AuthFormState): string {
  const labels: Record<string, string> = {
    none: 'No Auth',
    inherit: 'Inherit',
    bearer: 'Bearer',
    basic: 'Basic',
    custom: 'Custom Header',
  };
  return labels[form.authType] ?? 'No Auth';
}

/** Adds a hint to 401/403 errors pointing users at the Authentication section. */
export function withAuthHint(message: string): string {
  if (/\b(401|403)\b|unauthenticated|unauthorized|permission[_ ]denied/i.test(message)) {
    return `${message}\nThe spec endpoint requires authentication. Configure it under Authentication.`;
  }
  return message;
}

export type SpecSourceKind = 'swagger' | 'grpc';

function sourcesKey(kind: SpecSourceKind): 'swagger_sources' | 'grpc_sources' {
  return kind === 'swagger' ? 'swagger_sources' : 'grpc_sources';
}

/**
 * Reads the saved spec Authentication for a generated root folder.
 * Folder settings (`spec_auth`) win; falls back to `collection.settings.<kind>_sources[folderId].spec_auth`.
 */
export function getStoredSpecAuth(
  folder: { id: string; settings?: unknown } | null | undefined,
  collectionSettings: Record<string, any> | undefined | null,
  kind: SpecSourceKind
): CollectionAuthSettings | undefined {
  if (!folder) return undefined;
  const fromFolder = (folder.settings as Record<string, any> | undefined)?.spec_auth;
  if (fromFolder && typeof fromFolder === 'object' && fromFolder.auth_type) return fromFolder;
  const fromSource = collectionSettings?.[sourcesKey(kind)]?.[folder.id]?.spec_auth;
  if (fromSource && typeof fromSource === 'object' && fromSource.auth_type) return fromSource;
  return undefined;
}

/** Returns `<kind>_sources` with `spec_auth` set on one folder's entry, preserving other keys. */
export function withSourceSpecAuth(
  collectionSettings: Record<string, any> | undefined | null,
  kind: SpecSourceKind,
  folderId: string,
  specAuth: CollectionAuthSettings
): Record<string, any> {
  const key = sourcesKey(kind);
  const sources = { ...(collectionSettings?.[key] || {}) };
  sources[folderId] = { ...(sources[folderId] || {}), spec_auth: specAuth };
  return sources;
}

export type CollectionLoadStatus = 'loading' | 'ready' | 'error';

/**
 * Inherit resolves from the collection, so it cannot be used until the collection has loaded.
 * Returns why submission is blocked, or null when it may proceed. Explicit types never wait.
 */
export function inheritBlockReason(form: AuthFormState, status: CollectionLoadStatus): string | null {
  if (form.authType !== 'inherit') return null;
  if (status === 'loading') return 'Loading collection auth to inherit…';
  if (status === 'error') return 'Could not load collection auth to inherit. Choose an explicit Auth Type or reopen this dialog.';
  return null;
}

/** True for loopback hosts, where plaintext is acceptable for local development. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(h)
  );
}

const PLAINTEXT_WARNING =
  'Credentials will be sent unencrypted to a non-local host. Anyone on the network path can read them; use HTTPS / TLS.';

/** Warning when credentials would go to a non-loopback `http://` spec URL; null otherwise. */
export function insecureHttpCredentialWarning(resolvedUrl: string, hasCredentials: boolean): string | null {
  if (!hasCredentials) return null;
  try {
    const url = new URL(resolvedUrl);
    if (url.protocol !== 'http:') return null;
    return isLoopbackHost(url.hostname) ? null : PLAINTEXT_WARNING;
  } catch {
    return null;
  }
}

/** Warning when credentials would go to a non-loopback gRPC target without TLS; null otherwise. */
export function insecureGrpcCredentialWarning(
  resolvedAddress: string,
  useTls: boolean,
  hasCredentials: boolean
): string | null {
  if (!hasCredentials) return null;
  const raw = resolvedAddress.trim();
  if (!raw) return null;
  if (/^(grpcs|https):\/\//i.test(raw)) return null;
  const forcedPlain = /^(grpc|http):\/\//i.test(raw);
  if (useTls && !forcedPlain) return null;
  const hostPort = raw.replace(/^[a-z]+:\/\//i, '').split('/')[0];
  const host = hostPort.startsWith('[') ? hostPort.slice(0, hostPort.indexOf(']') + 1) : hostPort.split(':')[0];
  return isLoopbackHost(host) ? null : PLAINTEXT_WARNING;
}
