import { appLogic, unwrapAppLogic } from './appLogic.ts';

/**
 * Dictionary-backed FIX metadata used by the parsed message inspector.
 *
 * The JSON files are pinned copies of the Apache-2.0 Boar FIX dictionary data,
 * generated from QuickFIX / FIX Repository structure plus FIX Orchestra prose.
 */

export type FixReqd = 'Y' | 'N' | 'C';

export interface FixEnumValue {
  value: string;
  name: string;
  description: string;
}

export interface FixFieldDefinition {
  tag: number;
  name: string;
  type: string;
  enumValues?: FixEnumValue[];
  isGroupCounter?: boolean;
  lengthField?: number;
  description?: string;
}

export interface FixDataTypeDefinition {
  name: string;
  base: 'int' | 'float' | 'char' | 'String' | 'data';
  parent?: string;
  formatPattern?: string;
  lengthPrefixed?: boolean;
  multiValueDelimiter?: string;
  description?: string;
}

export interface FixFieldMember {
  kind: 'field';
  tag: number;
  reqd: FixReqd;
}

export interface FixComponentMember {
  kind: 'component';
  name: string;
  reqd: FixReqd;
}

export interface FixGroupMember {
  kind: 'group';
  counterTag: number;
  reqd: FixReqd;
  members: FixMemberRef[];
}

export type FixMemberRef = FixFieldMember | FixComponentMember | FixGroupMember;

export interface FixComponentDefinition {
  name: string;
  members: FixMemberRef[];
}

export interface FixMessageDefinition {
  name: string;
  msgType: string;
  category: 'admin' | 'app';
  members: FixMemberRef[];
}

export interface FixDictionaryJSON {
  version: string;
  beginString: string;
  datatypes: Record<string, FixDataTypeDefinition>;
  fields: Record<string, FixFieldDefinition>;
  components: Record<string, FixComponentDefinition>;
  messages: FixMessageDefinition[];
  coverageGaps?: Array<{
    kind: string;
    where: string;
    detail: string;
  }>;
}

/**
 * Runtime index over one bundled FIX dictionary. Lookups the views make while rendering
 * stay here; the protocol logic (message scopes, parsing, the builder) runs in Rust
 * (packages/app-logic/src/fix), which receives the dictionary once and then refers to it
 * by `handle`.
 */
export class FixDictionary {
  readonly data: FixDictionaryJSON;
  readonly fieldsByTag = new Map<number, FixFieldDefinition>();
  readonly fieldsByName = new Map<string, FixFieldDefinition>();
  readonly messagesByType = new Map<string, FixMessageDefinition>();

  constructor(data: FixDictionaryJSON) {
    this.data = data;
    for (const field of Object.values(data.fields)) {
      this.fieldsByTag.set(field.tag, field);
      this.fieldsByName.set(field.name, field);
    }
    for (const message of data.messages) {
      if (!this.messagesByType.has(message.msgType)) {
        this.messagesByType.set(message.msgType, message);
      }
    }
  }

  get version(): string {
    return this.data.version;
  }

  get beginString(): string {
    return this.data.beginString;
  }

  /** The Rust registry handle of this dictionary's data, registered on first use. */
  get handle(): number {
    let handle = registeredHandles.get(this.data);
    if (handle === undefined) {
      handle = unwrapAppLogic<number>(appLogic.fixRegisterDictionary(JSON.stringify(this.data)));
      registeredHandles.set(this.data, handle);
    }
    return handle;
  }

  fieldByTag(tag: number | string): FixFieldDefinition | undefined {
    const numeric = typeof tag === 'number' ? tag : Number(tag);
    return Number.isInteger(numeric) ? this.fieldsByTag.get(numeric) : undefined;
  }

  fieldByName(name: string): FixFieldDefinition | undefined {
    return this.fieldsByName.get(name);
  }

  messageByMsgType(msgType: string): FixMessageDefinition | undefined {
    return this.messagesByType.get(msgType);
  }

  componentByName(name: string): FixComponentDefinition | undefined {
    return Object.prototype.hasOwnProperty.call(this.data.components, name)
      ? this.data.components[name]
      : undefined;
  }

  /**
   * Full QuickFIX/FIX Orchestra description for a field's datatype.
   */
  datatypeForField(field: FixFieldDefinition): FixDataTypeDefinition | undefined {
    return this.data.datatypes[field.type];
  }
}

const registeredHandles = new WeakMap<FixDictionaryJSON, number>();

/** The Rust handle of a dictionary, or -1 for none. */
export function fixDictionaryHandle(dictionary: FixDictionary | null | undefined): number {
  return dictionary ? dictionary.handle : -1;
}

/**
 * A field definition as the Rust bridge takes it: empty for none, the tag when it is the
 * dictionary's own definition, else the definition as JSON.
 */
export function fixDefinitionRef(
  dictionary: FixDictionary | null | undefined,
  definition: FixFieldDefinition | undefined
): string {
  if (!definition) return '';
  return dictionary && dictionary.fieldByTag(definition.tag) === definition
    ? String(definition.tag)
    : JSON.stringify(definition);
}

/**
 * Creates a synchronous dictionary index, primarily for tests and tools.
 */
export function createFixDictionary(data: FixDictionaryJSON): FixDictionary {
  return new FixDictionary(data);
}

const dictionaryCache = new Map<string, Promise<FixDictionary | null>>();

const DICTIONARY_LOADERS: Record<string, () => Promise<unknown>> = {
  'FIX.4.2': () => import('../data/fix/fix42.json'),
  'FIX.4.4': () => import('../data/fix/fix44.json'),
};

/**
 * Lazily loads and caches the dictionary matching a FIX BeginString.
 *
 * Unknown or custom BeginString values return `null`; callers then use the raw
 * flat message view.
 */
export function loadFixDictionary(
  beginString?: string | null
): Promise<FixDictionary | null> {
  const normalized = beginString?.trim() || '';
  const loader = DICTIONARY_LOADERS[normalized];
  if (!loader) return Promise.resolve(null);
  const cached = dictionaryCache.get(normalized);
  if (cached) return cached;

  const pending = loader()
    .then((module) => {
      const data = unwrapDictionaryModule(module);
      return data ? new FixDictionary(data) : null;
    })
    .catch(() => null);
  dictionaryCache.set(normalized, pending);
  return pending;
}

function unwrapDictionaryModule(module: unknown): FixDictionaryJSON | null {
  if (!module || typeof module !== 'object') return null;
  const candidate =
    'default' in module
      ? (module as { default?: unknown }).default
      : module;
  if (!candidate || typeof candidate !== 'object') return null;
  const value = candidate as Partial<FixDictionaryJSON>;
  return value.beginString && value.fields && value.messages
    ? (candidate as FixDictionaryJSON)
    : null;
}
