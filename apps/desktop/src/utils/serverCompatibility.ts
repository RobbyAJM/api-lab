/**
 * Whether the app and its server match. The rules and the wording live in
 * packages/app-logic/src/version.rs.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';

export interface ServerMismatch {
  /** The side that has to be updated. */
  outdated: 'server' | 'app';
  message: string;
}

/** The oldest server this build works with, from the root Cargo.toml; empty outside Vite builds. */
function buildTimeMinServerVersion(): string {
  return typeof __MIN_SERVER_VERSION__ === 'string' ? __MIN_SERVER_VERSION__ : '';
}

/** How the app and its server do not match, or null when they do or a version is unknown. */
export function serverMismatch(
  clientVersion: string,
  serverVersion: string | null | undefined,
  minServerVersion = buildTimeMinServerVersion()
): ServerMismatch | null {
  return unwrapAppLogic<ServerMismatch | null>(
    appLogic.versionServerMismatch(clientVersion, serverVersion ?? '', minServerVersion)
  );
}

/** Why the server has to be upgraded before installing `update`, or null. */
export function updateServerWarning(
  update: { version: string; minServerVersion?: string } | null,
  serverVersion: string | null | undefined
): string | null {
  if (!update) return null;
  return unwrapAppLogic<string | null>(
    appLogic.versionUpdateWarning(update.version, update.minServerVersion ?? '', serverVersion ?? '')
  );
}
