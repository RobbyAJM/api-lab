import type {
  FixConnectRequest,
  FixDirection,
  FixEndpointConfig,
  FixLogLevel,
  FixMessageEvent,
  FixSessionEvent,
  FixSessionStatus,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import type { FixDictionary } from './fixDictionary';

export const FIX_ADMIN_MESSAGE_TYPES = new Set(['0', '1', '2', '3', '4', '5', 'A']);
export const FIX_MESSAGE_LIMIT = 2000;
export const FIX_TRANSPORT_LOG_LIMIT = 200;
export const FIX_TRANSCRIPT_ORDER_STORAGE_KEY = 'api_lab_fix_transcript_order';
export const DEFAULT_FIX_TRANSCRIPT_ORDER: FixTranscriptOrder = 'desc';

export type FixTranscriptOrder = 'desc' | 'asc';

export interface FixTranscriptMessage extends FixMessageEvent {
  id: string;
}

export interface FixStatusMeta {
  label: string;
  className: string;
  dotClassName: string;
  active: boolean;
}

export interface FixTransportLogEntry {
  id: string;
  timestamp: string;
  level: FixLogLevel;
  detail: string;
}

export interface FixSessionRuntimeState {
  status?: FixSessionStatus;
  detail?: string;
  error?: string;
  messages: FixTranscriptMessage[];
  transportLogs: FixTransportLogEntry[];
  connectedAt?: string;
}

export interface FixMessageFilter {
  direction: 'all' | FixDirection;
  query: string;
  showAdmin: boolean;
}

/**
 * Creates an empty runtime transcript for a new native session.
 */
export function createEmptyFixSessionState(): FixSessionRuntimeState {
  return {
    status: 'connecting',
    messages: [],
    transportLogs: [],
  };
}

/**
 * Applies one native FIX event to a transcript without mutating prior state.
 */
export function applyFixTranscriptEvent(
  current: FixSessionRuntimeState,
  event: FixSessionEvent,
  idFactory: () => string = createFixMessageId
): FixSessionRuntimeState {
  if (event.kind === 'message' && event.message) {
    const message: FixTranscriptMessage = {
      ...event.message,
      id: idFactory(),
    };
    return {
      ...current,
      error: undefined,
      messages: prependCapped(current.messages, message, FIX_MESSAGE_LIMIT),
    };
  }

  if (event.kind === 'transport') {
    const entry: FixTransportLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: event.timestamp,
      level: event.level || 'info',
      detail: event.detail || '',
    };
    return {
      ...current,
      transportLogs: appendCapped(
        current.transportLogs,
        entry,
        FIX_TRANSPORT_LOG_LIMIT
      ),
    };
  }

  if (event.kind === 'error') {
    return {
      ...current,
      status: 'error',
      error: event.detail || 'FIX session error',
      detail: event.detail || 'FIX session error',
    };
  }

  if (event.kind === 'state' && event.status) {
    if (event.status === 'disconnected' && current.error) {
      return {
        ...current,
        status: 'error',
        detail: event.detail || current.detail,
      };
    }
    return {
      ...current,
      status: event.status,
      detail: event.detail,
      error: event.status === 'connecting' ? undefined : current.error,
      connectedAt:
        event.status === 'logged_on'
          ? event.timestamp
          : event.status === 'connecting'
          ? undefined
          : current.connectedAt,
    };
  }

  return current;
}

/**
 * Creates the persisted configuration for a new FIX endpoint.
 */
export function createDefaultFixEndpointConfig(): FixEndpointConfig {
  return unwrapAppLogic<FixEndpointConfig>(appLogic.fixDefaultConfig());
}

/**
 * Normalizes an API endpoint config into a complete FIX editor configuration.
 * Unknown and missing values fall back to safe defaults.
 */
export function normalizeFixEndpointConfig(raw?: Record<string, any> | null): FixEndpointConfig {
  return unwrapAppLogic<FixEndpointConfig>(appLogic.fixNormalizeConfig(JSON.stringify(raw ?? null)));
}

/**
 * Converts editor state into the exact request consumed by the native runner.
 */
export function toFixConnectRequest(config: FixEndpointConfig): FixConnectRequest {
  const { message_draft: _messageDraft, ...request } = config;
  return request;
}

/**
 * Formats SOH-delimited FIX content for readable display.
 */
export function formatFixRaw(raw: string, delimiter = '|'): string {
  return appLogic.fixFormatRaw(raw, delimiter);
}

/**
 * Returns true when raw FIX text contains literal SOH (0x01) bytes.
 */
export function hasRawSohDelimiter(raw: string): boolean {
  return raw.includes('\u0001');
}

/**
 * Parses tag/value fields for a draft preview or structured builder.
 * Credential fields (554, 925) are masked by default for preview safety;
 * pass `{ maskSensitive: false }` when round-tripping editable drafts.
 */
export function parseFixDraftFields(
  raw: string,
  options?: { maskSensitive?: boolean }
): [string, string][] {
  return unwrapAppLogic<[string, string][]>(
    appLogic.fixParseDraftFields(raw, options?.maskSensitive !== false)
  );
}

/**
 * Validates a draft application message without requiring a native round trip.
 */
export function validateFixDraft(raw: string): string | null {
  return appLogic.fixValidateDraft(raw) || null;
}

/**
 * Returns the display state and styling for a FIX session.
 */
export function getFixStatusMeta(status: FixSessionStatus | undefined): FixStatusMeta {
  return unwrapAppLogic<FixStatusMeta>(appLogic.fixStatusMeta(status ?? ''));
}

/**
 * Whether a status represents a live native session.
 */
export function isFixSessionActive(status: FixSessionStatus | undefined): boolean {
  return appLogic.fixIsSessionActive(status ?? '');
}

/**
 * Filters a FIX transcript by direction, admin visibility, and tag/value text.
 */
export function filterFixMessages<T extends FixMessageEvent>(
  messages: T[],
  filter: FixMessageFilter
): T[] {
  const query = filter.query.trim().toLowerCase();
  return messages.filter((message) => {
    if (!filter.showAdmin && message.is_admin) return false;
    if (filter.direction !== 'all' && message.direction !== filter.direction) return false;
    if (!query) return true;
    const searchable = `${message.message_type} ${message.raw} ${message.fields
      .map(([tag, value]) => `${tag}=${value}`)
      .join(' ')}`.toLowerCase();
    return searchable.includes(query);
  });
}

/**
 * Orders a newest-first transcript for display.
 */
export function orderFixMessages<T extends FixMessageEvent>(
  messages: T[],
  order: FixTranscriptOrder
): T[] {
  return order === 'desc' ? messages : [...messages].reverse();
}

/**
 * Loads the persisted transcript order. Invalid or unavailable values default
 * to newest-first.
 */
export function getStoredFixTranscriptOrder(
  storage?: Pick<Storage, 'getItem'> | null
): FixTranscriptOrder {
  const target =
    storage === undefined
      ? typeof window !== 'undefined'
        ? window.localStorage
        : null
      : storage;
  if (!target) return DEFAULT_FIX_TRANSCRIPT_ORDER;
  try {
    return target.getItem(FIX_TRANSCRIPT_ORDER_STORAGE_KEY) === 'asc'
      ? 'asc'
      : DEFAULT_FIX_TRANSCRIPT_ORDER;
  } catch {
    return DEFAULT_FIX_TRANSCRIPT_ORDER;
  }
}

/**
 * Persists the transcript order for future FIX sessions.
 */
export function setStoredFixTranscriptOrder(
  order: FixTranscriptOrder,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const target =
    storage === undefined
      ? typeof window !== 'undefined'
        ? window.localStorage
        : null
      : storage;
  if (!target) return;
  try {
    target.setItem(FIX_TRANSCRIPT_ORDER_STORAGE_KEY, order);
  } catch {
    // A blocked storage backend should not prevent transcript interaction.
  }
}

/**
 * Returns the human-readable MsgType name for common FIX messages.
 */
export function getFixMessageTypeLabel(messageType: string): string {
  return appLogic.fixMessageTypeLabel(messageType);
}

/**
 * Formats a PascalCase FIX dictionary message name as readable words
 * (e.g. `MarketDataRequest` -> `Market Data Request`, `IOI` -> `IOI`).
 */
export function formatFixMessageName(name: string): string {
  return appLogic.fixFormatMessageName(name);
}

/**
 * Resolves a human-readable MsgType label using the active FIX dictionary first,
 * falling back to the built-in common MsgType label map.
 */
export function resolveFixMessageTypeLabel(
  messageType: string,
  dictionary?: FixDictionary | null
): string {
  if (!messageType) return '';
  const dictMessage = dictionary?.messageByMsgType(messageType);
  if (dictMessage) {
    return formatFixMessageName(dictMessage.name);
  }
  return getFixMessageTypeLabel(messageType);
}

/**
 * Compact inbound/outbound summary for the transcript.
 */
export function getFixMessageSummary(message: FixMessageEvent): string {
  const { is_admin, message_type, direction, fields } = message;
  return appLogic.fixMessageSummary(JSON.stringify({ is_admin, message_type, direction, fields }));
}

/**
 * Formats an ISO timestamp as `HH:mm:ss.SSS` in local time.
 */
export function formatFixTimestamp(raw?: string): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (value: number, length = 2) => String(value).padStart(length, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds()
  )}.${pad(date.getMilliseconds(), 3)}`;
}

function appendCapped<T>(items: T[], item: T, limit: number): T[] {
  if (items.length < limit) return [...items, item];
  return [...items.slice(items.length - limit + 1), item];
}

function prependCapped<T>(items: T[], item: T, limit: number): T[] {
  if (limit <= 0) return [];
  if (items.length < limit) return [item, ...items];
  return [item, ...items.slice(0, limit - 1)];
}

let fixMessageSequence = 0;

function createFixMessageId(): string {
  fixMessageSequence += 1;
  return `fix-${Date.now().toString(36)}-${fixMessageSequence.toString(36)}`;
}

/** Short badge label for a BeginString: "FIX.4.4" → "FIX 4.4"; unknown values pass through. */
export function formatFixBeginStringLabel(beginString: string | null | undefined): string {
  return appLogic.fixBeginStringLabel(beginString || '');
}
