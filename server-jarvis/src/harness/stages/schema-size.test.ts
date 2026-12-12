import { describe, expect, it } from "bun:test";
import { frameSchema } from "./frame";
import { planSchema } from "./plan";
import { worstCaseChars, worstCaseTokens } from "./schema-size";

describe("worstCaseChars", () => {
  it("worstCaseChars of a known small schema equals the hand count", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        s: { type: "string", maxLength: 10 },
        a: { type: "array", maxItems: 2, items: { type: "string", enum: ["ab", "abc"] } },
      },
    };
    // object braces 2 + ("s": 1 + 4 + string(10 + 2)) + ("a": 1 + 4 +
    // array braces 2 + 2 * (longest enum value 3 + 2 quotes + 1 separator))
    const handCount = 2 + (1 + 4 + (10 + 2)) + (1 + 4 + (2 + 2 * ((3 + 2) + 1)));
    expect(handCount).toBe(38);
    expect(worstCaseChars(schema)).toBe(handCount);
  });

  it("a string without maxLength throws", () => {
    expect(() => worstCaseChars({ type: "string" })).toThrow();
  });

  it("an array without maxItems throws", () => {
    expect(() => worstCaseChars({
      type: "array",
      items: { type: "boolean" },
    })).toThrow();
  });

  it("oneOf and anyOf count their largest branch", () => {
    const schema = {
      oneOf: [{ type: "integer" }, { type: "boolean" }],
    };
    expect(worstCaseChars(schema)).toBe(7);
    expect(worstCaseChars({ anyOf: [{ type: "boolean" }, { type: "integer" }] })).toBe(7);
  });

  it("an object without a properties record throws", () => {
    expect(() => worstCaseChars({ type: "object", additionalProperties: false })).toThrow();
  });

  it("an object without additionalProperties: false throws", () => {
    const properties = { s: { type: "boolean" } };
    expect(() => worstCaseChars({ type: "object", properties })).toThrow();
    expect(() => worstCaseChars({ type: "object", properties, additionalProperties: true })).toThrow();
    expect(() => worstCaseChars({ type: "object", properties, additionalProperties: {} })).toThrow();
  });

  it("a combinator mixed with properties or items throws", () => {
    const properties = { s: { type: "boolean" } };
    expect(() => worstCaseChars({
      type: "object",
      additionalProperties: false,
      properties,
      oneOf: [{ type: "boolean" }],
    })).toThrow();
    expect(() => worstCaseChars({
      type: "object",
      additionalProperties: false,
      properties,
      anyOf: [{ type: "boolean" }],
    })).toThrow();
    expect(() => worstCaseChars({
      type: "array",
      maxItems: 2,
      items: { type: "boolean" },
      oneOf: [{ type: "boolean" }],
    })).toThrow();
    expect(() => worstCaseChars({
      type: "array",
      maxItems: 2,
      items: { type: "boolean" },
      anyOf: [{ type: "boolean" }],
    })).toThrow();
  });

  it("allOf throws anywhere in the schema", () => {
    expect(() => worstCaseChars({
      type: "object",
      additionalProperties: false,
      properties: { s: { type: "boolean" } },
      allOf: [{ type: "object", additionalProperties: false, properties: {} }],
    })).toThrow();
    expect(() => worstCaseChars({
      oneOf: [{ allOf: [{ type: "boolean" }] }],
    })).toThrow();
    expect(() => worstCaseChars({
      type: "object",
      additionalProperties: false,
      properties: { s: { allOf: [{ type: "boolean" }] } },
    })).toThrow();
  });

  it("the in-repo v2 frame and plan schemas stay boundable", () => {
    for (const schema of [frameSchema("M", "build"), planSchema("M")]) {
      expect(() => worstCaseChars(schema)).not.toThrow();
      expect(worstCaseTokens(schema)).toBeGreaterThan(0);
    }
  });
});

describe("worstCaseTokens", () => {
  it("rounds the worst-case character count up to whole tokens", () => {
    // A string of 6 characters renders with two quotes: 8 / 2.5 = 3.2 -> 4.
    expect(worstCaseChars({ type: "string", maxLength: 6 })).toBe(8);
    expect(worstCaseTokens({ type: "string", maxLength: 6 })).toBe(4);
  });
});
