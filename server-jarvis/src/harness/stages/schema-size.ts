/** Bounds the rendered size of a strict JSON schema without running the model.
 *
 * The counts are deliberately pessimistic: every string is quoted, every
 * property name is quoted and followed by a colon, and arrays are filled to
 * their declared maximum. A schema that cannot be bounded (an unbounded
 * string or array) is rejected rather than silently undercounted.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function branchesOf(node: Record<string, unknown>): unknown[] | undefined {
  const oneOf = node.oneOf;
  if (Array.isArray(oneOf)) return oneOf;
  const anyOf = node.anyOf;
  if (Array.isArray(anyOf)) return anyOf;
  return undefined;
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
      let total = 2;
      if (isRecord(properties)) {
        for (const [key, child] of Object.entries(properties)) {
          total += key.length + 4 + count(child);
        }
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
