import { describe, expect, it } from 'bun:test';
import { asSchema, jsonSchema } from 'ai';
import { z } from 'zod';
import { bindToolsToSnapshot, createToolsSnapshot, refreshStaleToolsSnapshot, TOOLS_SNAPSHOT_SCHEMA_VERSION } from '../src/runner/tool-snapshot';
import { createAwaitHumanTool } from '../src/tools/await-human';

describe('tools snapshot', () => {
  it('captures tool names and binds snapshot schemas to current implementations', () => {
    const current = {
      approve: {
        description: 'current description',
        inputSchema: z.object({
          prompt: z.string(),
          count: z.number().optional()
        }),
        execute: async () => 'ok'
      }
    } as any;

    const snapshot = createToolsSnapshot(current);
    expect(snapshot.tools[0]).toMatchObject({
      name: 'approve',
      description: 'current description'
    });
    expect(snapshot.tools[0].inputSchema).toMatchObject({
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        count: { type: 'number' }
      },
      required: ['prompt']
    });

    const next = {
      approve: {
        description: 'edited implementation',
        inputSchema: z.object({ prompt: z.string(), extra: z.string() }),
        execute: async () => 'edited'
      },
      new_tool: {
        description: 'not visible to resumed run',
        inputSchema: z.object({}),
        execute: async () => 'new'
      }
    } as any;

    const bound = bindToolsToSnapshot(next, snapshot) as any;
    expect(Object.keys(bound)).toEqual(['approve']);
    expect(bound.approve.description).toBe('current description');
    expect(asSchema(bound.approve.inputSchema).jsonSchema).toEqual(snapshot.tools[0].inputSchema);
    expect(bound.approve.execute).toBe(next.approve.execute);
  });

  it('serializes refined/effected Zod schemas instead of degrading to a permissive object', () => {
    // record_metric's real shape: a top-level `.refine()` (cross-field rule)
    // wraps the object in ZodEffects. Before ZodEffects was handled this
    // snapshotted to `{ type: 'object', additionalProperties: true }` on every
    // suspend, silently dropping the tool's schema on resume.
    const current = {
      tools__record_metric: {
        description: 'record a metric',
        inputSchema: z.object({
          metric: z.string(),
          count: z.number().int().optional(),
          // inner `.refine()` (await_human's url fields use this shape) must
          // keep `type: string`, not collapse to `{}`.
          link: z.string().url().refine(() => true).optional(),
        }).refine((v) => v.count !== undefined, { message: 'need count' }),
        execute: async () => 'ok'
      }
    } as any;

    const snapshot = createToolsSnapshot(current);
    expect(snapshot.tools[0].inputSchema).toMatchObject({
      type: 'object',
      properties: {
        metric: { type: 'string' },
        count: { type: 'integer' },
        link: { type: 'string', format: 'uri' }
      },
      required: ['metric']
    });
  });

  it('keeps passthrough objects open so await_human blocks carry their fields after resume', () => {
    const snapshot = createToolsSnapshot({ await_human: createAwaitHumanTool() } as any);
    const schema = snapshot.tools[0].inputSchema as any;

    expect(schema.properties.blocks.items.additionalProperties).toBe(true);
    expect(schema.additionalProperties).toBe(false);
  });

  it('rebuilds schemas of a snapshot written by an older serializer, keeping its tool list', () => {
    const tools = { await_human: createAwaitHumanTool() } as any;
    const fresh = createToolsSnapshot(tools);
    const closedBlocks = JSON.parse(JSON.stringify(fresh.tools[0]));
    closedBlocks.inputSchema.properties.blocks.items.additionalProperties = false;
    const stale = {
      tools: [
        { ...closedBlocks, description: 'saved description' },
        { name: 'removed_tool', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
      ],
    };

    const refreshed = refreshStaleToolsSnapshot(stale, tools)!;
    expect(refreshed.schemaVersion).toBe(TOOLS_SNAPSHOT_SCHEMA_VERSION);
    expect(refreshed.tools.map((t) => t.name)).toEqual(['await_human', 'removed_tool']);
    expect(refreshed.tools[0].description).toBe('saved description');
    expect((refreshed.tools[0].inputSchema as any).properties.blocks.items.additionalProperties).toBe(true);
    expect(refreshed.tools[1]).toEqual(stale.tools[1]);
    expect(refreshStaleToolsSnapshot(fresh, tools)).toBeNull();
  });

  it('preserves optional-field guidance and constraints across resume', () => {
    const current = { await_human: createAwaitHumanTool() } as any;
    const snapshot = createToolsSnapshot(current);
    const schema = snapshot.tools[0].inputSchema as any;

    expect(schema.required).toEqual(['prompt']);
    expect(schema.properties.prompt.maxLength).toBe(300);
    expect(schema.properties.options.minItems).toBe(2);
    expect(schema.properties.options.description).toContain('pick among alternatives');
    expect(schema.properties.options.description).toContain('do not add "reject all"');
    expect(schema.properties.changes.items.properties.optionId.minLength).toBe(1);
    expect(schema.properties.changes.items.properties.optionId.description).toContain('Omit for an action');
    expect(schema.properties.reference.properties.url.format).toBe('uri');
    expect(schema.properties.reference.description).toContain('REQUIRED whenever');
  });

  it('stubs a snapshotted tool that was removed from the config instead of failing the resume', async () => {
    const bound = bindToolsToSnapshot({} as any, {
      tools: [{ name: 'missing_tool', inputSchema: { type: 'object' } }]
    }) as any;
    expect(bound.missing_tool).toBeDefined();
    const result = await bound.missing_tool.execute({});
    expect(result.success).toBe(false);
    expect(result.error).toContain('no longer available');
  });

  it('unwraps AI SDK jsonSchema() wrappers (MCP tools) instead of persisting the wrapper', () => {
    const mcpSchema = {
      type: 'object',
      properties: { channel_id: { type: 'string' } },
      required: ['channel_id']
    };
    const current = {
      mcp__slack__channels_list: {
        description: 'list channels',
        inputSchema: jsonSchema(mcpSchema as any),
        execute: async () => 'ok'
      }
    } as any;

    const snapshot = createToolsSnapshot(current);
    // The persisted schema must be the JSON Schema itself, not { jsonSchema: ... }:
    // Anthropic rejects a resumed request otherwise (input_schema.type: Field required).
    expect(snapshot.tools[0].inputSchema).toEqual(mcpSchema);

    const bound = bindToolsToSnapshot(current, snapshot) as any;
    expect(asSchema(bound.mcp__slack__channels_list.inputSchema).jsonSchema).toEqual(mcpSchema as any);
  });

  it('substitutes a permissive schema when serialization yields something the API would reject', () => {
    const current = {
      weird_tool: {
        description: 'schema shape the serializer does not understand',
        inputSchema: { foo: 'bar' } as any,
        execute: async () => 'ok'
      }
    } as any;

    const snapshot = createToolsSnapshot(current);
    // Must be resumable: Anthropic requires a top-level "type" on input_schema.
    expect(snapshot.tools[0].inputSchema).toEqual({ type: 'object', additionalProperties: true });
  });

  it('resumes legacy snapshots that persisted the { jsonSchema } wrapper', () => {
    const mcpSchema = { type: 'object', properties: {}, additionalProperties: false };
    const current = {
      mcp__slack__channels_me: {
        inputSchema: jsonSchema(mcpSchema as any),
        execute: async () => 'ok'
      }
    } as any;

    const bound = bindToolsToSnapshot(current, {
      tools: [{ name: 'mcp__slack__channels_me', inputSchema: { jsonSchema: mcpSchema } }]
    }) as any;
    expect(asSchema(bound.mcp__slack__channels_me.inputSchema).jsonSchema).toEqual(mcpSchema as any);
  });
});
