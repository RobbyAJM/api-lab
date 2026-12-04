/**
 * Folder-level authorization form state and effective auth resolution.
 * Pure helpers shared by the folder settings dialogs (generic, Swagger, Reflection)
 * and testable without rendering any UI.
 */

import type {
  CollectionAuthSettings,
  CollectionFolder,
  CollectionSettings,
} from '@api-lab/api-types';
import { resolveInheritedAuth, type ResolvedInheritedAuth } from './folderSettings.ts';

export type AuthType = CollectionAuthSettings['auth_type'];

export interface AuthFormState {
  authType: AuthType;
  token: string;
  username: string;
  password: string;
  headerName: string;
  headerValue: string;
}

export const AUTH_TYPE_OPTIONS: { value: AuthType; label: string }[] = [
  { value: 'inherit', label: 'Inherit auth from parent' },
  { value: 'none', label: 'No Auth (Disable inheritance)' },
  { value: 'bearer', label: 'Bearer Token' },
  { value: 'basic', label: 'Basic Auth' },
  { value: 'custom', label: 'Custom Header' },
];

/** Reads a stored folder auth setting into editable form state (defaults to inherit). */
export function authFormFromSettings(auth: CollectionAuthSettings | undefined | null): AuthFormState {
  return {
    authType: auth?.auth_type || 'inherit',
    token: auth?.token || '',
    username: auth?.username || '',
    password: auth?.password || '',
    headerName: auth?.header_name || 'Authorization',
    headerValue: auth?.header_value || '',
  };
}

/** Builds the persisted auth payload, keeping only fields relevant to the chosen type. */
export function buildAuthPayload(form: AuthFormState): CollectionAuthSettings {
  return {
    auth_type: form.authType,
    token: form.authType === 'bearer' ? form.token.trim() : undefined,
    username: form.authType === 'basic' ? form.username.trim() : undefined,
    password: form.authType === 'basic' ? form.password : undefined,
    header_name: form.authType === 'custom' ? form.headerName.trim() : undefined,
    header_value: form.authType === 'custom' ? form.headerValue.trim() : undefined,
  };
}

/** Returns folder settings with the auth payload applied, preserving every other key. */
export function withFolderAuth(
  existingSettings: Record<string, any> | undefined | null,
  form: AuthFormState
): Record<string, any> {
  return { ...(existingSettings || {}), auth: buildAuthPayload(form) };
}

export interface EffectiveAuth {
  auth: CollectionAuthSettings;
  sourceType: 'endpoint' | 'folder' | 'collection';
  sourceId: string;
  sourceName: string;
}

/**
 * Resolves the auth a request will actually use through the chain
 * endpoint -> folder(s) (deepest first) -> collection.
 *
 * - Endpoint auth other than `inherit`/`none` wins.
 * - Endpoint `none` disables auth.
 * - Otherwise the nearest folder with explicit auth wins; a folder set to `none`
 *   stops inheritance; `inherit` folders are skipped.
 * - Falls back to collection auth. Returns null when nothing applies.
 */
export function resolveEffectiveAuth(
  endpoint: { id: string; name: string; folder_id?: string | null; config?: Record<string, any> },
  collection: { id: string; name: string; settings?: CollectionSettings } | undefined,
  folders: CollectionFolder[]
): EffectiveAuth | null {
  const epAuth = endpoint.config?.auth as CollectionAuthSettings | undefined;
  const epType = String(epAuth?.auth_type || 'inherit').toLowerCase();
  if (epType === 'none') return null;
  if (epAuth && epType !== 'inherit') {
    return { auth: epAuth, sourceType: 'endpoint', sourceId: endpoint.id, sourceName: endpoint.name };
  }
  const inherited: ResolvedInheritedAuth | null = resolveInheritedAuth(collection, folders, endpoint.folder_id);
  return inherited ? { ...inherited } : null;
}
