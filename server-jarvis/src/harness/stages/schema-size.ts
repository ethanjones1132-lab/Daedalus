/** Bounds the rendered size of a strict JSON schema without running the model.
 *
 * The counts are deliberately pessimistic: every string is quoted, every
 * property name is quoted and followed by a colon, and arrays are filled to
 * their declared maximum. A shape that cannot be bounded is rejected rather
 * than silently undercounted: unbounded strings/arrays, open objects, `allOf`,
 * and branch combinators mixed with `properties` or `items`.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function branchesOf(node: Record<string, unknown>): unknown[] | undefined {
  if (Object.hasOwn(node, "allOf")) throw new Error("allOf cannot be bounded");
  const hasOneOf = Object.hasOwn(node, "oneOf");
  const hasAnyOf = Object.hasOwn(node, "anyOf");
  if (!hasOneOf && !hasAnyOf) return undefined;
  if (Object.hasOwn(node, "properties") || Object.hasOwn(node, "items")) {
    throw new Error("oneOf/anyOf mixed with properties or items cannot be bounded");
  }
  const branches: unknown[] = [];
  for (const key of ["oneOf", "anyOf"] as const) {
    if (!Object.hasOwn(node, key)) continue;
    const value = node[key];
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`${key} must be a non-empty array`);
    }
    branches.push(...value);
  }
  return branches;
}

function count(node: unknown): number {
  if (!isRecord(node)) throw new Error("schema node must be an object");
  const branches = branchesOf(node);
  if (branches !== undefined) {
    if (branches.length === 0) throw new Error("oneOf/anyOf must have at least one branch");
    return Math.max(...branches.map(count));
  }
  switch (node.type) {
    case "object": {
      const properties = node.properties;
      if (!isRecord(properties) || node.additionalProperties !== false) {
        throw new Error("object schema needs a properties record and additionalProperties: false");
      }
      let total = 2;
      for (const [key, child] of Object.entries(properties)) {
        total += key.length + 4 + count(child);
      }
      return total;
    }
    case "array": {
      const maxItems = node.maxItems;
      if (typeof maxItems !== "number" || !Number.isFinite(maxItems)) {
        throw new Error("array schema needs a finite maxItems");
      }
      const items = node.items;
      let child: number;
      if (Array.isArray(items)) {
        child = items.length === 0 ? 0 : Math.max(...items.map(count));
      } else {
        child = count(items);
      }
      return 2 + maxItems * (child + 1);
    }
    case "string": {
      const values = node.enum;
      if (Array.isArray(values) && values.length > 0
          && values.every((value) => typeof value === "string")) {
        return Math.max(...values.map((value) => (value as string).length)) + 2;
      }
      const maxLength = node.maxLength;
      if (typeof maxLength !== "number" || !Number.isFinite(maxLength)) {
        throw new Error("string schema needs a finite maxLength");
      }
      return maxLength + 2;
    }
    case "integer":
      return 7;
    case "boolean":
      return 5;
    default:
      throw new Error(`unsupported schema type: ${String(node.type)}`);
  }
}

/** Worst-case number of characters in a JSON reply that satisfies the schema. */
export function worstCaseChars(schema: object): number {
  return count(schema);
}

/** Worst-case completion tokens, at roughly 2.5 characters per token. */
export function worstCaseTokens(schema: object): number {
  return Math.ceil(worstCaseChars(schema) / 2.5);
}

// ---- Strict schema parsing, shared by the Frame and Plan v2 parsers ---------

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const INVALID_SCHEMA_VALUE = Symbol("invalid schema value");

function parseSchemaValue(value: unknown, schema: Record<string, unknown>): unknown | typeof INVALID_SCHEMA_VALUE {
  switch (schema["type"]) {
    case "object": {
      if (!isRecord(value) || schema["additionalProperties"] !== false) return INVALID_SCHEMA_VALUE;
      const properties = schema["properties"];
      if (!isRecord(properties)) return INVALID_SCHEMA_VALUE;
      const keys = Object.keys(properties);
      if (!hasExactlyKeys(value, keys)) return INVALID_SCHEMA_VALUE;
      const parsed: Record<string, unknown> = {};
      for (const key of keys) {
        const child = parseSchemaValue(value[key], properties[key] as Record<string, unknown>);
        if (child === INVALID_SCHEMA_VALUE) return INVALID_SCHEMA_VALUE;
        parsed[key] = child;
      }
      return parsed;
    }
    case "array": {
      if (!Array.isArray(value)) return INVALID_SCHEMA_VALUE;
      const maxItems = schema["maxItems"];
      const minItems = schema["minItems"];
      if (typeof maxItems !== "number" || value.length > maxItems) return INVALID_SCHEMA_VALUE;
      if (typeof minItems === "number" && value.length < minItems) return INVALID_SCHEMA_VALUE;
      const items = schema["items"];
      if (!isRecord(items)) return INVALID_SCHEMA_VALUE;
      const parsed: unknown[] = [];
      for (const item of value) {
        const child = parseSchemaValue(item, items);
        if (child === INVALID_SCHEMA_VALUE) return INVALID_SCHEMA_VALUE;
        parsed.push(child);
      }
      return parsed;
    }
    case "string": {
      if (typeof value !== "string") return INVALID_SCHEMA_VALUE;
      const enumValues = schema["enum"];
      if (Array.isArray(enumValues)) {
        return enumValues.includes(value) ? value : INVALID_SCHEMA_VALUE;
      }
      const maxLength = schema["maxLength"];
      if (typeof maxLength !== "number" || value.length > maxLength) return INVALID_SCHEMA_VALUE;
      const minLength = schema["minLength"];
      if (typeof minLength === "number" && value.length < minLength) return INVALID_SCHEMA_VALUE;
      return value;
    }
    case "integer":
      return typeof value === "number" && Number.isInteger(value) ? value : INVALID_SCHEMA_VALUE;
    case "boolean":
      return typeof value === "boolean" ? value : INVALID_SCHEMA_VALUE;
    default:
      return INVALID_SCHEMA_VALUE;
  }
}

/**
 * Parse a value strictly against a schema of the shape this module bounds
 * (closed objects, bounded arrays/strings, enums, integers, booleans), so a
 * parser and its schema cannot drift. Returns `undefined` on any violation;
 * a valid result is never `undefined`.
 */
export function parseStrictSchemaValue(value: unknown, schema: object): unknown | undefined {
  const result = parseSchemaValue(value, schema as Record<string, unknown>);
  return result === INVALID_SCHEMA_VALUE ? undefined : result;
}
