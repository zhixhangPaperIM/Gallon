export function schemaError(value: unknown, schema: Record<string, unknown>, location = "$"): string | undefined {
  const type = schema.type;
  if (typeof type === "string") {
    const matches = type === "object"
      ? Boolean(value && typeof value === "object" && !Array.isArray(value))
      : type === "array"
        ? Array.isArray(value)
        : type === "string"
          ? typeof value === "string"
          : type === "number"
            ? typeof value === "number" && Number.isFinite(value)
            : type === "boolean"
              ? typeof value === "boolean"
              : true;
    if (!matches) return `${location} must be a ${type}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    return `${location} must match one of enum values`;
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    for (let index = 0; index < value.length; index += 1) {
      const error = schemaError(value[index], schema.items as Record<string, unknown>, `${location}[${index}]`);
      if (error) return error;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && object[key] === undefined) {
        return `${location}.${key} is required`;
      }
    }
    const properties = schema.properties;
    if (properties && typeof properties === "object") {
      for (const [key, childSchema] of Object.entries(properties)) {
        if (object[key] !== undefined && childSchema && typeof childSchema === "object") {
          const error = schemaError(
            object[key],
            childSchema as Record<string, unknown>,
            `${location}.${key}`,
          );
          if (error) return error;
        }
      }
    }
  }
  return undefined;
}
