import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { ToolRegistry } from './tools/index.js';
import {
  applyCatalogRefs,
  hasCatalogContent,
  serializeResponse,
  shapeResponse,
  splitCommonInput,
  type CatalogRefSource,
  type CommonInput,
} from './shape/index.js';

export interface BuildMcpOptions {
  registry: ToolRegistry;
  /**
   * Resolves the TenantCtx for the current request. The transport layer must
   * authenticate and inject this before tool calls reach the registry.
   */
  resolveCtx: () => TenantCtx;
  /**
   * ¿El workspace pidió respuestas completas? (`VERBOSE_RESPONSES`). Sin esto, nadie:
   * compacto por defecto salvo `verbose: true` en la llamada.
   */
  verboseWorkspace?: (workspaceId: string | undefined) => boolean;
  /**
   * El manifest del catálogo del server, para pasar a refs lo que el cliente declara en
   * `catalog` (ver mcp/shape/catalog-refs). Sin esto, el contenido viaja siempre inline.
   */
  catalogRefs?: () => Promise<CatalogRefSource>;
}

export function buildMcpServer(opts: BuildMcpOptions): McpServer {
  const server = new McpServer(
    {
      name: 'sdlc-mcp',
      version: '0.0.1',
    },
    {
      capabilities: { tools: {} },
    },
  );

  for (const tool of opts.registry.list()) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema.shape,
      },
      async (input: unknown) => {
        const ctx = opts.resolveCtx();
        const parsed = tool.inputSchema.parse(input ?? {});
        const result = await tool.handler(parsed, ctx);
        // Único punto de serialización del transporte MCP: acá se proyecta (después del
        // handler y sus guardas) y se serializa sin indentación. Ver mcp/shape.
        const { common, rest } = splitCommonInput(parsed);
        const withRefs = await resolveRefs(tool.name, result, common.catalog, opts.catalogRefs);
        const { response } = shapeResponse(tool.name, withRefs, {
          verbose: common.verbose,
          input: rest,
          ...(opts.verboseWorkspace ? { workspaceVerbose: opts.verboseWorkspace } : {}),
        });
        return {
          content: [{ type: 'text' as const, text: serializeResponse(response) }],
          // Las guardas de rol y de negocio devuelven `{ ok: false }` en vez de tirar. Sin
          // `isError`, un cliente MCP lee ese rechazo como un resultado exitoso.
          ...(isRejection(result) ? { isError: true } : {}),
        };
      },
    );
  }

  return server;
}

/**
 * Refs de catálogo antes de proyectar. Si el manifest no se puede armar, el contenido va
 * inline: un `catalog` nunca hace fallar una tool.
 */
async function resolveRefs(
  toolName: string,
  result: unknown,
  declared: CommonInput['catalog'],
  source: BuildMcpOptions['catalogRefs'],
): Promise<unknown> {
  if (!declared || !source || !hasCatalogContent(toolName)) return result;
  try {
    return applyCatalogRefs(toolName, result, declared, await source()).result;
  } catch {
    return result;
  }
}

function isRejection(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false;
}

export function describeTools(registry: ToolRegistry) {
  return registry.list().map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.inputSchema, { target: 'jsonSchema7' }),
  }));
}
