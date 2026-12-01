import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { ToolRegistry } from './tools/index.js';
import { withResponseSpan } from '../telemetry/tracing.js';
import {
  applyCatalogRefs,
  countCatalogInline,
  hasCatalogContent,
  responseIds,
  serializeResponse,
  shapeResponse,
  splitCommonInput,
  workspaceOf,
  type CatalogRefSource,
  type CatalogRefStats,
  type CommonInput,
} from './shape/index.js';

/** Lo que el borde MCP necesita de un logger: la forma de pino (`app.log`, `req.log`). */
export interface McpResponseLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
}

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
  /**
   * Destino del log `evt:"response"` de cada llamada y de los fallos del manifest. Sin
   * esto no se loguea (los tests que no lo miran).
   */
  logger?: McpResponseLogger;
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
      async (input: unknown) =>
        withResponseSpan(async (annotate) => {
          const ctx = opts.resolveCtx();
          const parsed = tool.inputSchema.parse(input ?? {});
          const result = await tool.handler(parsed, ctx);
          // Único punto de serialización del transporte MCP: acá se proyecta (después del
          // handler y sus guardas) y se serializa sin indentación. Ver mcp/shape.
          const { common, rest } = splitCommonInput(parsed);
          const refs = await resolveRefs(tool.name, result, common.catalog, opts.catalogRefs, opts.logger);
          const { response, mode } = shapeResponse(tool.name, refs.result, {
            verbose: common.verbose,
            input: rest,
            ...(opts.verboseWorkspace ? { workspaceVerbose: opts.verboseWorkspace } : {}),
          });
          const text = serializeResponse(response);
          const bytes = Buffer.byteLength(text, 'utf8');
          // Tamaño de respuesta (RFC optimizer-tokens, § Observability). Sólo números e
          // ids: nada del contenido.
          annotate({
            'sdlc.response.bytes': bytes,
            'sdlc.response.mode': mode,
            'sdlc.catalog.refs': refs.stats.refs,
            'sdlc.catalog.inline': refs.stats.inline,
          });
          opts.logger?.info(
            {
              evt: 'response',
              tool: tool.name,
              workspace: workspaceOf(result, rest) ?? null,
              bytes,
              mode,
              catalog_hit: refs.stats.hit,
              flow_id: null,
              story_id: null,
              ...responseIds(result, rest),
            },
            'mcp response',
          );
          return {
            content: [{ type: 'text' as const, text }],
            // Las guardas de rol y de negocio devuelven `{ ok: false }` en vez de tirar. Sin
            // `isError`, un cliente MCP lee ese rechazo como un resultado exitoso.
            ...(isRejection(result) ? { isError: true } : {}),
          };
        }),
    );
  }

  return server;
}

/**
 * Refs de catálogo antes de proyectar. Si el manifest no se puede armar, el contenido va
 * inline y queda un warn: un `catalog` nunca hace fallar una tool, pero el fallo no se
 * pierde (sin él, `catalog_hit:false` no tendría explicación).
 */
async function resolveRefs(
  toolName: string,
  result: unknown,
  declared: CommonInput['catalog'],
  source: BuildMcpOptions['catalogRefs'],
  logger: McpResponseLogger | undefined,
): Promise<{ result: unknown; stats: CatalogRefStats }> {
  const inline = () => ({ result, stats: { hit: false, refs: 0, inline: countCatalogInline(toolName, result) } });
  if (!declared || !source || !hasCatalogContent(toolName)) return inline();
  try {
    return applyCatalogRefs(toolName, result, declared, await source());
  } catch (err) {
    logger?.warn({ evt: 'catalog.refs_failed', tool: toolName, err }, 'catalog manifest unavailable; content inline');
    return inline();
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
