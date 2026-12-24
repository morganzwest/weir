// SCIM 2.0 protocol pieces with no database access (RFC 7643, RFC 7644, ADR 0003, T7.4): the
// error type, the filter subset, PATCH operation parsing for Users and Groups (including the
// quirks Microsoft Entra ID and Okta send), list paging, and the static discovery documents.

export const SCIM_SCHEMAS = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  group: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  enterpriseUser: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
  serviceProviderConfig: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  resourceType: 'urn:ietf:params:scim:schemas:core:2.0:ResourceType',
  schema: 'urn:ietf:params:scim:schemas:core:2.0:Schema',
} as const;

/** RFC 7644 §3.12 `scimType` values Weir sends. */
export type ScimErrorType =
  | 'invalidFilter'
  | 'uniqueness'
  | 'mutability'
  | 'invalidSyntax'
  | 'invalidPath'
  | 'noTarget'
  | 'invalidValue'
  | 'tooMany';

/** An error the api renders with the SCIM error schema (RFC 7644 §3.12), not problem details. */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly scimType?: ScimErrorType,
  ) {
    super(detail);
    this.name = 'ScimError';
  }

  toJSON() {
    return {
      schemas: [SCIM_SCHEMAS.error],
      status: String(this.status),
      ...(this.scimType ? { scimType: this.scimType } : {}),
      detail: this.detail,
    };
  }
}

export const scimNotFound = (kind: 'User' | 'Group') => new ScimError(404, `${kind} not found.`);

// --- Filters ---------------------------------------------------------------------------------

/** Attributes a list may be filtered on, lower case. */
type ScimFilterAttribute = 'username' | 'externalid' | 'displayname' | 'emails' | 'id';

export interface ScimFilter {
  attribute: ScimFilterAttribute;
  op: 'eq' | 'sw';
  value: string;
}

const FILTERABLE: Record<'User' | 'Group', readonly ScimFilterAttribute[]> = {
  User: ['username', 'externalid', 'displayname', 'emails', 'id'],
  Group: ['displayname', 'externalid', 'id'],
};

// `attr op "value"`, where attr may carry the core schema URN, and Entra's
// `emails[type eq "work"].value` probe. Strings are JSON strings (RFC 7644 §3.4.2.2).
const FILTER =
  /^\s*(?:urn:ietf:params:scim:schemas:core:2\.0:(?:User|Group):)?([A-Za-z][\w.]*(?:\[\s*type\s+eq\s+"[A-Za-z]+"\s*\]\.value)?)\s+(eq|sw)\s+("(?:[^"\\]|\\.)*")\s*$/i;

/**
 * Parses the supported subset: one `eq` or `sw` comparison on userName, externalId,
 * displayName, id or the work email. Anything else is `400 invalidFilter` (ADR 0003).
 */
export function parseScimFilter(
  resource: 'User' | 'Group',
  filter: string | undefined,
): ScimFilter | null {
  if (filter === undefined || filter.trim() === '') return null;
  const match = FILTER.exec(filter);
  if (!match) {
    throw new ScimError(
      400,
      'Only one eq or sw comparison on userName, externalId, displayName or id is supported.',
      'invalidFilter',
    );
  }
  const [, rawPath = '', rawOp = '', rawValue = ''] = match;
  const path = rawPath.toLowerCase().replace(/\s+/g, ' ');
  const attribute: ScimFilterAttribute | null =
    path === 'username'
      ? 'username'
      : path === 'externalid'
        ? 'externalid'
        : path === 'displayname'
          ? 'displayname'
          : path === 'id'
            ? 'id'
            : path === 'emails.value' || /^emails\[type eq "work"\]\.value$/.test(path)
              ? 'emails'
              : null;
  if (!attribute || !FILTERABLE[resource].includes(attribute)) {
    throw new ScimError(400, `Filtering on ${rawPath} is not supported.`, 'invalidFilter');
  }
  let value: string;
  try {
    value = JSON.parse(rawValue) as string;
  } catch {
    throw new ScimError(400, 'The filter value is not a valid string.', 'invalidFilter');
  }
  return { attribute, op: rawOp.toLowerCase() as 'eq' | 'sw', value };
}

// --- Paging ----------------------------------------------------------------------------------

const SCIM_MAX_RESULTS = 200;
const SCIM_DEFAULT_COUNT = 100;

export interface ScimPage {
  /** 1-based (RFC 7644 §3.4.2.4). */
  startIndex: number;
  count: number;
}

const intParam = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^-?\d{1,9}$/.test(value.trim())) return null;
  return Number.parseInt(value, 10);
};

/** `startIndex` below 1 is 1; `count` below 0 is 0 and above the maximum is the maximum. */
export function parseScimPage(query: { startIndex?: unknown; count?: unknown }): ScimPage {
  const start = intParam(query.startIndex);
  const count = intParam(query.count);
  return {
    startIndex: start === null || start < 1 ? 1 : start,
    count: count === null ? SCIM_DEFAULT_COUNT : Math.min(Math.max(count, 0), SCIM_MAX_RESULTS),
  };
}

export function listResponse<T>(resources: T[], total: number, page: ScimPage) {
  return {
    schemas: [SCIM_SCHEMAS.list],
    totalResults: total,
    startIndex: page.startIndex,
    itemsPerPage: resources.length,
    Resources: resources,
  };
}

// --- Values ----------------------------------------------------------------------------------

/** Entra sends booleans as the strings "True" and "False" in PATCH (ADR 0003). */
function scimBoolean(value: unknown, attribute: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  throw new ScimError(400, `${attribute} must be true or false.`, 'invalidValue');
}

function scimString(value: unknown, attribute: string, max = 255): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > max) {
    throw new ScimError(
      400,
      `${attribute} must be a string of up to ${max} characters.`,
      'invalidValue',
    );
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** userName is the work email, lower-cased (ADR 0003). */
function scimUserName(value: unknown): string {
  const name = scimString(value, 'userName', 254);
  if (!name || !EMAIL.test(name)) {
    throw new ScimError(400, 'userName must be the person’s work email address.', 'invalidValue');
  }
  return name.toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Case-insensitive property read (SCIM attribute names are case-insensitive). */
function prop(object: Record<string, unknown>, name: string): unknown {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(object)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

const hasProp = (object: Record<string, unknown>, name: string) =>
  Object.keys(object).some((key) => key.toLowerCase() === name.toLowerCase());

/** The work (or primary, or only) email of an `emails` array. */
function workEmail(emails: unknown): string | null {
  if (!Array.isArray(emails)) return null;
  const items = emails.filter(isRecord);
  const pick =
    items.find((e) => String(prop(e, 'type') ?? '').toLowerCase() === 'work') ??
    items.find((e) => prop(e, 'primary') === true || prop(e, 'primary') === 'True') ??
    items[0];
  const value = pick ? prop(pick, 'value') : undefined;
  return typeof value === 'string' ? value : null;
}

// --- Users -----------------------------------------------------------------------------------

/** What a User request may change. Absent keys are left alone; null clears. */
export interface ScimUserChanges {
  userName?: string;
  externalId?: string | null;
  active?: boolean;
  givenName?: string | null;
  familyName?: string | null;
  displayName?: string | null;
  /** The work email; must equal userName when both are known. */
  email?: string | null;
}

/** Reads a User resource body (POST and PUT). Unknown attributes are ignored (RFC 7643 §2). */
export function parseScimUser(
  body: unknown,
  mode: 'create' | 'replace',
): ScimUserChanges & {
  userName: string;
} {
  if (!isRecord(body))
    throw new ScimError(400, 'The body must be a User resource.', 'invalidSyntax');
  const changes: ScimUserChanges & { userName: string } = {
    userName: scimUserName(prop(body, 'userName')),
    externalId: scimString(prop(body, 'externalId'), 'externalId'),
    displayName: scimString(prop(body, 'displayName'), 'displayName'),
  };
  const name = prop(body, 'name');
  if (isRecord(name)) {
    changes.givenName = scimString(prop(name, 'givenName'), 'name.givenName');
    changes.familyName = scimString(prop(name, 'familyName'), 'name.familyName');
  } else if (mode === 'replace') {
    changes.givenName = null;
    changes.familyName = null;
  }
  if (hasProp(body, 'active')) changes.active = scimBoolean(prop(body, 'active'), 'active');
  else if (mode === 'create') changes.active = true;
  const email = workEmail(prop(body, 'emails'));
  if (email !== null) changes.email = email.trim().toLowerCase();
  return changes;
}

interface PatchOperation {
  op: 'add' | 'replace' | 'remove';
  path: string | null;
  value: unknown;
}

/** Reads a PatchOp body: `op` is case-insensitive (Entra sends "Replace", "Add", "Remove"). */
function parsePatchOperations(body: unknown): PatchOperation[] {
  if (!isRecord(body))
    throw new ScimError(400, 'The body must be a PatchOp message.', 'invalidSyntax');
  const ops = prop(body, 'Operations');
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new ScimError(400, 'Operations must be a non-empty array.', 'invalidSyntax');
  }
  if (ops.length > 1000) throw new ScimError(400, 'Too many operations.', 'tooMany');
  return ops.map((raw) => {
    if (!isRecord(raw))
      throw new ScimError(400, 'Each operation must be an object.', 'invalidSyntax');
    const op = String(prop(raw, 'op') ?? '').toLowerCase();
    if (op !== 'add' && op !== 'replace' && op !== 'remove') {
      throw new ScimError(400, 'op must be add, replace or remove.', 'invalidSyntax');
    }
    const path = prop(raw, 'path');
    if (path !== undefined && typeof path !== 'string') {
      throw new ScimError(400, 'path must be a string.', 'invalidPath');
    }
    return { op, path: path?.trim() ? path.trim() : null, value: prop(raw, 'value') };
  });
}

/** Strips the core schema URN prefix from a path (`urn:…:User:name.givenName` → `name.givenName`). */
const normalisePath = (path: string) =>
  path.replace(/^urn:ietf:params:scim:schemas:core:2\.0:(?:User|Group):/i, '').toLowerCase();

/** Turns PATCH operations on a User into changes (ADR 0003). Unknown attributes are ignored. */
export function parseUserPatch(body: unknown): ScimUserChanges {
  const changes: ScimUserChanges = {};
  const apply = (path: string, value: unknown, remove: boolean) => {
    switch (path) {
      case 'active':
        if (remove) throw new ScimError(400, 'active cannot be removed.', 'mutability');
        changes.active = scimBoolean(value, 'active');
        return;
      case 'username':
        if (remove) throw new ScimError(400, 'userName cannot be removed.', 'mutability');
        changes.userName = scimUserName(value);
        return;
      case 'externalid':
        changes.externalId = remove ? null : scimString(value, 'externalId');
        return;
      case 'displayname':
        changes.displayName = remove ? null : scimString(value, 'displayName');
        return;
      case 'name.givenname':
        changes.givenName = remove ? null : scimString(value, 'name.givenName');
        return;
      case 'name.familyname':
        changes.familyName = remove ? null : scimString(value, 'name.familyName');
        return;
      case 'name':
        if (remove) {
          changes.givenName = null;
          changes.familyName = null;
        } else if (isRecord(value)) {
          if (hasProp(value, 'givenName'))
            changes.givenName = scimString(prop(value, 'givenName'), 'name.givenName');
          if (hasProp(value, 'familyName'))
            changes.familyName = scimString(prop(value, 'familyName'), 'name.familyName');
        }
        return;
      case 'emails':
        if (remove) changes.email = null;
        else {
          const email = workEmail(Array.isArray(value) ? value : [value]);
          if (email !== null) changes.email = email.trim().toLowerCase();
        }
        return;
      default:
        if (/^emails\[type eq "work"\]\.value$/.test(path) || path === 'emails.value') {
          changes.email = remove
            ? null
            : (scimString(value, 'emails.value', 254)?.toLowerCase() ?? null);
        }
      // Other attributes (title, phoneNumbers, the enterprise extension, ...) are not stored.
    }
  };
  for (const operation of parsePatchOperations(body)) {
    const remove = operation.op === 'remove';
    if (operation.path === null) {
      if (remove) throw new ScimError(400, 'remove needs a path.', 'noTarget');
      if (!isRecord(operation.value)) {
        throw new ScimError(
          400,
          'An operation without a path needs an object value.',
          'invalidValue',
        );
      }
      for (const [key, value] of Object.entries(operation.value)) {
        apply(normalisePath(key), value, false);
      }
    } else {
      apply(normalisePath(operation.path).replace(/\s+/g, ' '), operation.value, remove);
    }
  }
  return changes;
}

// --- Groups ----------------------------------------------------------------------------------

/** What a Group PATCH changes. Member IDs are SCIM User IDs (membership IDs). */
export interface ScimGroupChanges {
  displayName?: string;
  externalId?: string | null;
  /** Replaces the whole member list. */
  setMembers?: string[] | undefined;
  addMembers: string[];
  removeMembers: string[];
  /** `remove` on `members` without a value or filter: every member leaves. */
  removeAllMembers: boolean;
}

function memberValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return items.map((item) => {
    const id = isRecord(item) ? prop(item, 'value') : item;
    if (typeof id !== 'string' || id === '') {
      throw new ScimError(400, 'Each member needs a value with the User id.', 'invalidValue');
    }
    return id;
  });
}

function groupDisplayName(value: unknown): string {
  const name = scimString(value, 'displayName');
  if (!name) throw new ScimError(400, 'displayName is required.', 'invalidValue');
  return name;
}

/** Reads a Group resource body (POST and PUT). */
export function parseScimGroup(body: unknown): {
  displayName: string;
  externalId: string | null;
  members: string[];
} {
  if (!isRecord(body))
    throw new ScimError(400, 'The body must be a Group resource.', 'invalidSyntax');
  return {
    displayName: groupDisplayName(prop(body, 'displayName')),
    externalId: scimString(prop(body, 'externalId'), 'externalId'),
    members: memberValues(prop(body, 'members')),
  };
}

const MEMBER_FILTER_PATH = /^members\s*\[\s*value\s+eq\s+("(?:[^"\\]|\\.)*")\s*\]$/i;

/** Turns PATCH operations on a Group into changes (Entra and Okta forms, ADR 0003). */
export function parseGroupPatch(body: unknown): ScimGroupChanges {
  const changes: ScimGroupChanges = { addMembers: [], removeMembers: [], removeAllMembers: false };
  const setField = (key: string, value: unknown) => {
    const path = normalisePath(key);
    if (path === 'displayname') changes.displayName = groupDisplayName(value);
    else if (path === 'externalid') changes.externalId = scimString(value, 'externalId');
    else if (path === 'members') {
      changes.setMembers = memberValues(value);
      changes.addMembers = [];
      changes.removeMembers = [];
      changes.removeAllMembers = false;
    }
    // `id` (Okta repeats it) and unknown attributes are ignored.
  };
  for (const { op, path, value } of parsePatchOperations(body)) {
    if (path === null) {
      if (op === 'remove') throw new ScimError(400, 'remove needs a path.', 'noTarget');
      if (!isRecord(value)) {
        throw new ScimError(
          400,
          'An operation without a path needs an object value.',
          'invalidValue',
        );
      }
      for (const [key, field] of Object.entries(value)) setField(key, field);
      continue;
    }
    const filtered = MEMBER_FILTER_PATH.exec(path);
    if (filtered) {
      if (op !== 'remove') throw new ScimError(400, 'Use add with path members.', 'invalidPath');
      changes.removeMembers.push(JSON.parse(filtered[1] ?? '""') as string);
      continue;
    }
    const lower = normalisePath(path);
    if (lower === 'members') {
      if (op === 'add') changes.addMembers.push(...memberValues(value));
      else if (op === 'replace') setField('members', value);
      else if (value === undefined || value === null) {
        changes.removeAllMembers = true;
        changes.setMembers = undefined;
        changes.addMembers = [];
        changes.removeMembers = [];
      } else changes.removeMembers.push(...memberValues(value));
      continue;
    }
    if (lower === 'displayname') {
      if (op === 'remove') throw new ScimError(400, 'displayName cannot be removed.', 'mutability');
      changes.displayName = groupDisplayName(value);
      continue;
    }
    if (lower === 'externalid') {
      changes.externalId = op === 'remove' ? null : scimString(value, 'externalId');
      continue;
    }
    throw new ScimError(400, `The path ${path} is not supported on Groups.`, 'invalidPath');
  }
  return changes;
}

// --- Discovery documents (RFC 7643 §5 to §7) ---------------------------------------------------

export function serviceProviderConfig(baseUrl: string) {
  return {
    schemas: [SCIM_SCHEMAS.serviceProviderConfig],
    documentationUri: 'https://weir.morganwest.me/docs/security-and-sso',
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: SCIM_MAX_RESULTS },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: 'oauthbearertoken',
        name: 'Bearer token',
        description: 'The SCIM token from Settings > Security, sent as Authorization: Bearer.',
        primary: true,
      },
    ],
    meta: {
      resourceType: 'ServiceProviderConfig',
      location: `${baseUrl}/ServiceProviderConfig`,
    },
  };
}

export function resourceTypes(baseUrl: string) {
  return [
    {
      schemas: [SCIM_SCHEMAS.resourceType],
      id: 'User',
      name: 'User',
      endpoint: '/Users',
      description: 'A member of the organisation',
      schema: SCIM_SCHEMAS.user,
      schemaExtensions: [],
      meta: { resourceType: 'ResourceType', location: `${baseUrl}/ResourceTypes/User` },
    },
    {
      schemas: [SCIM_SCHEMAS.resourceType],
      id: 'Group',
      name: 'Group',
      endpoint: '/Groups',
      description: 'A group that can map to an organisation role',
      schema: SCIM_SCHEMAS.group,
      schemaExtensions: [],
      meta: { resourceType: 'ResourceType', location: `${baseUrl}/ResourceTypes/Group` },
    },
  ];
}

const attr = (
  name: string,
  extra: Partial<{
    type: string;
    multiValued: boolean;
    required: boolean;
    mutability: string;
    returned: string;
    uniqueness: string;
    caseExact: boolean;
    subAttributes: unknown[];
    referenceTypes: string[];
    description: string;
  }> = {},
) => ({
  name,
  type: 'string',
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...extra,
});

export function scimSchemas(baseUrl: string) {
  return [
    {
      schemas: [SCIM_SCHEMAS.schema],
      id: SCIM_SCHEMAS.user,
      name: 'User',
      description: 'A member of the organisation',
      attributes: [
        attr('userName', { required: true, uniqueness: 'server', description: 'Work email' }),
        attr('externalId', { caseExact: true }),
        attr('name', {
          type: 'complex',
          subAttributes: [
            attr('givenName'),
            attr('familyName'),
            attr('formatted', { mutability: 'readOnly' }),
          ],
        }),
        attr('displayName'),
        attr('active', { type: 'boolean' }),
        attr('emails', {
          type: 'complex',
          multiValued: true,
          subAttributes: [attr('value'), attr('type'), attr('primary', { type: 'boolean' })],
        }),
        attr('groups', {
          type: 'complex',
          multiValued: true,
          mutability: 'readOnly',
          subAttributes: [
            attr('value', { mutability: 'readOnly' }),
            attr('display', { mutability: 'readOnly' }),
          ],
        }),
      ],
      meta: { resourceType: 'Schema', location: `${baseUrl}/Schemas/${SCIM_SCHEMAS.user}` },
    },
    {
      schemas: [SCIM_SCHEMAS.schema],
      id: SCIM_SCHEMAS.group,
      name: 'Group',
      description: 'A group that can map to an organisation role',
      attributes: [
        attr('displayName', { required: true, uniqueness: 'server' }),
        attr('externalId', { caseExact: true }),
        attr('members', {
          type: 'complex',
          multiValued: true,
          subAttributes: [
            attr('value', { mutability: 'immutable' }),
            attr('display', { mutability: 'readOnly' }),
          ],
        }),
      ],
      meta: { resourceType: 'Schema', location: `${baseUrl}/Schemas/${SCIM_SCHEMAS.group}` },
    },
  ];
}
