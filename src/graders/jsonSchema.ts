import { isPlainObject } from "../dataset.js";
import type { GraderResult } from "../types.js";
import { deepEqual } from "./deepEqual.js";
import { parseJsonOutput } from "./jsonParse.js";

type JsonSchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

function matchesJsonType(value: unknown, expected: JsonSchemaType): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
): string | null {
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const validTypes = allowed.filter(
      (t): t is JsonSchemaType => typeof t === "string",
    );
    if (validTypes.length !== allowed.length || validTypes.length === 0) {
      return `${path}: invalid schema "type" specification`;
    }
    const matched = validTypes.some((t) => matchesJsonType(value, t));
    if (!matched) {
      return `${path}: expected type ${validTypes.join("|")}, got ${describeType(value)}`;
    }
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) {
      return `${path}: invalid schema "enum" specification`;
    }
    const matched = schema.enum.some((candidate) => deepEqual(value, candidate));
    if (!matched) {
      return `${path}: value ${JSON.stringify(value)} not in enum`;
    }
  }

  if (typeof value === "string") {
    const codePoints = Array.from(value).length;
    if (typeof schema.minLength === "number" && codePoints < schema.minLength) {
      return `${path}: string length ${codePoints} < minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && codePoints > schema.maxLength) {
      return `${path}: string length ${codePoints} > maxLength ${schema.maxLength}`;
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path}: value ${value} < minimum ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path}: value ${value} > maximum ${schema.maximum}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path}: array length ${value.length} < minItems ${schema.minItems}`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path}: array length ${value.length} > maxItems ${schema.maxItems}`;
    }
    if (schema.items !== undefined) {
      if (!isPlainObject(schema.items)) {
        return `${path}: invalid schema "items" specification`;
      }
      for (let i = 0; i < value.length; i++) {
        const err = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
        if (err) return err;
      }
    }
  }

  if (isPlainObject(value)) {
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || !schema.required.every((k) => typeof k === "string")) {
        return `${path}: invalid schema "required" specification`;
      }
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
          return `${path}: missing required property "${reqKey}"`;
        }
      }
    }

    const props = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (schema.properties !== undefined && !props) {
      return `${path}: invalid schema "properties" specification`;
    }

    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          if (!isPlainObject(propSchema)) {
            return `${path}.${key}: invalid property schema`;
          }
          const err = validateAgainstSchema(value[key], propSchema, `${path}.${key}`);
          if (err) return err;
        }
      }
    }

    if (schema.additionalProperties !== undefined) {
      const extraKeys = Object.keys(value).filter(
        (key) => !props || !Object.prototype.hasOwnProperty.call(props, key),
      );
      if (schema.additionalProperties === false) {
        if (extraKeys.length > 0) {
          return `${path}: unexpected additional property "${extraKeys[0]}"`;
        }
      } else if (isPlainObject(schema.additionalProperties)) {
        for (const key of extraKeys) {
          const err = validateAgainstSchema(
            value[key],
            schema.additionalProperties,
            `${path}.${key}`,
          );
          if (err) return err;
        }
      } else if (typeof schema.additionalProperties !== "boolean") {
        return `${path}: invalid schema "additionalProperties" specification`;
      }
    }
  }

  return null;
}

export function gradeJsonSchema(
  output: string,
  spec: Record<string, unknown>,
): GraderResult {
  if (!isPlainObject(spec.schema)) {
    return {
      type: "json_schema",
      pass: false,
      reason: "invalid_schema_spec: schema must be an object",
    };
  }

  const parsed = parseJsonOutput(output);
  if (!parsed.ok) {
    return {
      type: "json_schema",
      pass: false,
      reason: parsed.reason,
    };
  }

  const err = validateAgainstSchema(parsed.value, spec.schema, "$");
  if (err) {
    return {
      type: "json_schema",
      pass: false,
      reason: err,
    };
  }

  return {
    type: "json_schema",
    pass: true,
    reason: "ok",
  };
}
