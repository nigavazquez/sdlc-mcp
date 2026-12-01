import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { ToolRegistry } from './tools/index.js';
import { withResponseSpan } from '../telemetry/tracing.js';
import {
  applyCatalogRefs,
  applySkillsHave,
  skillsHaveApplies,
  countCatalogInline,
  countSkills,
  hasCatalogContent,
  responseIds,
  serializeResponse,
  shapeResponse,
  splitCommonInput,
  workspaceOf,
  type CatalogClaims,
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
   * Catálogo declarado por sesión (`PUT /catalog/claim`, historia #131). Si la llamada no
   * trae `catalog`, se usa el claim del usuario autenticado de esa llamada (tenant +
   * user_id del ctx). Sin esto, sólo cuenta el `catalog` del input.
   */
  catalogClaims?: Pick<CatalogClaims, 'get'>;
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
          const { declared, source } = declaredCatalog(common, ctx, opts.catalogClaims);
          const refs = await resolveRefs(tool.name, result, declared, opts.catalogRefs, opts.logger);
          const skillsHave = (rest as { skills_have?: string[] } | null)?.skills_have;
          const withHave = skillsHave?.length && skillsHaveApplies(tool.name, common.verbose)
            ? applySkillsHave(refs.result, skillsHave, await opts.catalogRefs?.().catch(() => undefined))
            : refs.result;
          const { response, mode } = shapeResponse(tool.name, withHave, {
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
            'sdlc.catalog.hit': refs.stats.hit,
            'sdlc.catalog.source': source ?? 'none',
          });
          opts.logger?.info(
            {
              evt: 'response',
              tool: tool.name,
              workspace: workspaceOf(result, rest) ?? null,
              bytes,
              mode,
              catalog_hit: refs.stats.hit,
              // De dónde salió el catálogo declarado: el input de la llamada o el claim de
              // la sesión. `null` si no hubo ninguno.
              catalog_source: source,
              flow_id: null,
              story_id: null,
              ...(tool.name === 'claim_story' ? skillsLog(response) : {}),
              ...(tool.name === 'get_role_prompt' ? modelHintLog(result) : {}),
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

/** El `model_hint` que sirvió get_role_prompt (de la fase, antes de proyectar); nada si no hay. */
function modelHintLog(result: unknown): { model_hint?: string } {
  const hint = (result as { data?: { model_hint?: unknown } } | null)?.data?.model_hint;
  return typeof hint === 'string' ? { model_hint: hint } : {};
}

/** `skills_sent` y `skills_ref` del log de claim_story (#160): sólo números. */
function skillsLog(response: unknown): { skills_sent?: number; skills_ref?: number } {
  const c = countSkills(response);
  return c ? { skills_sent: c.sent, skills_ref: c.ref } : {};
}

/**
 * El catálogo que cuenta para esta llamada: el `catalog` del input gana; si no viene, el
 * claim del usuario autenticado (nunca el de otro: la clave es el ctx de la llamada). Si
 * el claim tiene otro digest, `applyCatalogRefs` lo trata como un miss y va todo inline.
 *
 * Con `verbose: true` el claim no aplica: es la salida que la skill skill-catalogo-local le
 * da al agente cuando falta el archivo de una ref (el agente no escribe `catalog`, así que
 * no tiene otra forma de pedir el contenido). Un `catalog` explícito sí aplica con
 * `verbose`, como antes de la #131.
 */
function declaredCatalog(
  common: CommonInput,
  ctx: TenantCtx,
  claims: BuildMcpOptions['catalogClaims'],
): { declared: CommonInput['catalog']; source: 'input' | 'claim' | null } {
  if (common.catalog) return { declared: common.catalog, source: 'input' };
  if (common.verbose === true) return { declared: undefined, source: null };
  const claimed = claims?.get({ tenantId: ctx.tenantId, userId: ctx.userId });
  return claimed ? { declared: claimed, source: 'claim' } : { declared: undefined, source: null };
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
