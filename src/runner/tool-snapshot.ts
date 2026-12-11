import { jsonSchema, type ToolSet } from 'ai';
import type { ToolsSnapshot } from '../session/types';
import { logger } from '../utils/logger';
import { APPROVAL_RUNTIME_INPUT_SCHEMA } from '../tools/tool-contract';

type JsonSchema = Record<string, unknown>;

function zodToJsonSchema(schema: any): JsonSchema | undefined {
  if (!schema?._def?.typeName) return undefined;

  const description = schema.description ?? schema._def.description;
  const withDescription = (base: JsonSchema): JsonSchema =>
    description ? { ...base, description } : base;

  switch (schema._def.typeName) {
    case 'ZodString': {
      const result: JsonSchema = { type: 'string' };
      for (const check of schema._def.checks ?? []) {
        if (check.kind === 'min') result.minLength = check.value;
        else if (check.kind === 'max') result.maxLength = check.value;
        else if (check.kind === 'length') {
          result.minLength = check.value;
          result.maxLength = check.value;
        } else if (check.kind === 'url') result.format = 'uri';
        else if (check.kind === 'email') result.format = 'email';
        else if (check.kind === 'uuid') result.format = 'uuid';
        else if (check.kind === 'datetime') result.format = 'date-time';
        else if (check.kind === 'date') result.format = 'date';
        else if (check.kind === 'time') result.format = 'time';
      }
      return withDescription(result);
    }
    case 'ZodNumber': {
      const result: JsonSchema = { type: 'number' };
      for (const check of schema._def.checks ?? []) {
        if (check.kind === 'int') result.type = 'integer';
        else if (check.kind === 'min') {
          if (check.inclusive === false) result.exclusiveMinimum = check.value;
          else result.minimum = check.value;
        } else if (check.kind === 'max') {
          if (check.inclusive === false) result.exclusiveMaximum = check.value;
          else result.maximum = check.value;
        } else if (check.kind === 'multipleOf') result.multipleOf = check.value;
      }
      return withDescription(result);
    }
    case 'ZodBoolean':
      return withDescription({ type: 'boolean' });
    case 'ZodLiteral':
      return withDescription({ const: schema._def.value });
    case 'ZodEnum':
      return withDescription({ type: 'string', enum: schema._def.values });
    case 'ZodArray': {
      const items = zodToJsonSchema(schema._def.type) ?? {};
      const result: JsonSchema = { type: 'array', items };
      if (schema._def.minLength?.value !== undefined) result.minItems = schema._def.minLength.value;
      if (schema._def.maxLength?.value !== undefined) result.maxItems = schema._def.maxLength.value;
      if (schema._def.exactLength?.value !== undefined) {
        result.minItems = schema._def.exactLength.value;
        result.maxItems = schema._def.exactLength.value;
      }
      return withDescription(result);
    }
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodDefault':
    case 'ZodReadonly':
    case 'ZodCatch':
      return withDescription(zodToJsonSchema(schema._def.innerType) ?? {});
    // Wrappers that decorate an inner schema under a different key than
    // `innerType`. Without these, a tool whose inputSchema is refined /
    // transformed / branded / piped falls through to the `default` below,
    // returns undefined, and gets JSON.stringify'd into Zod internals with no
    // top-level "type" - so it snapshots to a permissive `{}` on suspend and
    // loses its real shape on resume. `record_metric`'s top-level `.refine()`
    // and `await_human`'s `.refine()`d url fields both hit this.
    case 'ZodEffects': // .refine() / .superRefine() / .transform() / .preprocess()
      return withDescription(zodToJsonSchema(schema._def.schema) ?? {});
    case 'ZodBranded': // .brand()
      return withDescription(zodToJsonSchema(schema._def.type) ?? {});
    case 'ZodPipeline': // .pipe() - the input side is what validates tool args
      return withDescription(zodToJsonSchema(schema._def.in) ?? {});
    case 'ZodRecord':
      return withDescription({ type: 'object', additionalProperties: true });
    case 'ZodUnknown':
    case 'ZodAny':
      return withDescription({});
    case 'ZodObject': {
      const shape = typeof schema._def.shape === 'function'
        ? schema._def.shape()
        : schema._def.shape;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, value] of Object.entries(shape ?? {})) {
        const child: any = value;
        properties[key] = zodToJsonSchema(child) ?? {};
        if (child?._def?.typeName !== 'ZodOptional' && child?._def?.typeName !== 'ZodDefault') {
          required.push(key);
        }
      }

      return withDescription({
        type: 'object',
        properties,
        ...(required.length > 0 && { required }),
        additionalProperties: schema._def.unknownKeys === 'passthrough'
      });
    }
    case 'ZodUnion': {
      const options = schema._def.options
        ?.map((option: unknown) => zodToJsonSchema(option))
        .filter(Boolean);
      return withDescription({ anyOf: options?.length ? options : [{}] });
    }
    default:
      return undefined;
  }
}

function unwrapJsonSchemaWrapper(schema: unknown): JsonSchema | undefined {
  // AI SDK `jsonSchema()` wrapper (how MCP tool schemas arrive): the real
  // JSON Schema lives under `.jsonSchema`. Serializing the wrapper itself
  // stores { jsonSchema: {...} }, which the Anthropic API rejects on resume
  // ("input_schema.type: Field required").
  const inner = (schema as { jsonSchema?: unknown } | null | undefined)?.jsonSchema;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return inner as JsonSchema;
  }
  return undefined;
}

function serializeInputSchema(schema: unknown): unknown {
  const target = unwrapJsonSchemaWrapper(schema) ?? schema;

  const converted = zodToJsonSchema(target);
  if (converted) return converted;

  try {
    return JSON.parse(JSON.stringify(target));
  } catch {
    return { type: 'object', additionalProperties: true };
  }
}

function isUsableInputSchema(schema: unknown): boolean {
  // The Anthropic API requires input_schema to be an object with a top-level
  // "type"; anything else 400s the RESUMED request, i.e. after the human has
  // already spent their approval. Catch it at suspend time instead.
  return !!schema && typeof schema === 'object' && !Array.isArray(schema) &&
    typeof (schema as { type?: unknown }).type === 'string';
}

/**
 * Bump when serializeInputSchema changes what it writes. A suspended run whose
 * snapshot is older gets its schemas rebuilt on resume, so a serializer bug
 * fixed after it paused no longer rejects its tool calls (version 1: Zod
 * passthrough objects stopped being snapshotted as closed).
 */
export const TOOLS_SNAPSHOT_SCHEMA_VERSION = 1;

function snapshotInputSchema(name: string, tool: any): unknown {
  const inputSchema = serializeInputSchema(tool.inputSchema);
  if (isUsableInputSchema(inputSchema)) return inputSchema;
  logger.warn(
    `Tool "${name}" snapshotted to an unusable input schema (no top-level "type"); ` +
    `substituting a permissive object schema so the session can still resume. ` +
    `serializeInputSchema does not understand this tool's schema shape.`
  );
  return { type: 'object', additionalProperties: true };
}

export function createToolsSnapshot(tools: ToolSet): ToolsSnapshot {
  return {
    schemaVersion: TOOLS_SNAPSHOT_SCHEMA_VERSION,
    tools: Object.entries(tools).map(([name, tool]: [string, any]) => {
      return {
        name,
        ...(tool.description && { description: tool.description }),
        inputSchema: snapshotInputSchema(name, tool)
      };
    })
  };
}

/**
 * A snapshot written by an older serializer, with the schemas of tools the
 * agent still has rebuilt from today's code. The tool list and descriptions
 * stay as saved; removed tools keep their saved schema. Null when the
 * snapshot is current.
 */
export function refreshStaleToolsSnapshot(snapshot: ToolsSnapshot, currentTools: ToolSet): ToolsSnapshot | null {
  if ((snapshot.schemaVersion ?? 0) >= TOOLS_SNAPSHOT_SCHEMA_VERSION) return null;
  const current = currentTools as Record<string, any>;
  return {
    ...snapshot,
    schemaVersion: TOOLS_SNAPSHOT_SCHEMA_VERSION,
    tools: snapshot.tools.map((tool) =>
      current[tool.name] ? { ...tool, inputSchema: snapshotInputSchema(tool.name, current[tool.name]) } : tool
    ),
  };
}

export function bindToolsToSnapshot(currentTools: ToolSet, snapshot: ToolsSnapshot): ToolSet {
  const missing = snapshot.tools
    .map(tool => tool.name)
    .filter(name => !(name in currentTools));

  // Agent configs legitimately evolve while a session sits suspended (a
  // subagent or MCP server removed, a tool renamed). Failing the resume here
  // would brick the session AFTER the human already spent their decision - so
  // bind a stub instead: the snapshot schema keeps the model-facing tool list
  // consistent with the session history, and only an actual CALL to the
  // removed tool errors (as a tool result the model can react to).
  if (missing.length > 0) {
    logger.warn(
      `Resuming with tool(s) removed from the agent config since this session started: ${missing.join(', ')}. ` +
      `Calls to them will return an error result.`
    );
  }

  const bound: ToolSet = {};
  for (const snap of snapshot.tools) {
    const current = (currentTools as Record<string, any>)[snap.name];
    // Unwrap here too: snapshots written before the serializer unwrapped the
    // AI SDK wrapper persisted { jsonSchema: {...} }; those sessions must
    // still resume.
    const snapSchema = unwrapJsonSchemaWrapper(snap.inputSchema) ?? snap.inputSchema;
    (bound as Record<string, any>)[snap.name] = {
      ...(current ?? {
        execute: async () => ({
          success: false,
          error: `Tool "${snap.name}" is no longer available: it was removed from the agent configuration after this session started. Continue without it.`
        })
      }),
      ...(snap.description !== undefined && { description: snap.description }),
      ...(current?.inputSchema !== undefined && { [APPROVAL_RUNTIME_INPUT_SCHEMA]: current.inputSchema }),
      ...(snapSchema !== undefined && { inputSchema: jsonSchema(snapSchema as any) })
    };
  }

  return bound;
}
