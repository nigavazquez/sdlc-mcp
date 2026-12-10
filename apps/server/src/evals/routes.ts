import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../auth/oauth-bearer.js';
import { assertWorkspaceAccess } from '../mcp/tools/workspace-access.js';
import {
  EVAL_TOKEN_PREFIX,
  EvalRunBody,
  hashEvalToken,
  type EvalRunRow,
  type EvalStore,
} from './types.js';
import { lazyCounter, lazyHistogram } from '../telemetry/meter.js';

const runsTotal = lazyCounter('sdlc.evals.runs_total', {
  description: 'Corridas de evals reportadas, por workspace, disparador y resultado (pass = pass_rate >= threshold)',
});
const passRate = lazyHistogram('sdlc.evals.pass_rate', {
  description: 'pass_rate de cada reporte de evals, por workspace y versión del catálogo',
});

export interface EvalRoutesDeps {
  evalStore: EvalStore;
  /** Bearer del AS propio (el de /mcp y /gate/v1): la otra forma de reportar, con membresía. */
  authenticate: (req: AuthRequestLike) => Promise<TenantCtx>;
  logger?: FastifyBaseLogger;
  now?: () => Date;
}

/**
 * `POST /evals/v1/runs` (historia #424). Dos credenciales: el Bearer del AS con membresía al
 * workspace, o `Bearer sdlc_eval_<token>` con scope único de reporte de un workspace. El token no
 * se acepta en ninguna otra ruta: `/mcp` y `/gate/v1` lo verifican como JWT y lo rechazan.
 * El body es estricto (sólo resultados por caso): campos de más dan 400 y no se guarda nada.
 */
export function registerEvalRoutes(app: FastifyInstance, deps: EvalRoutesDeps): void {
  const log = deps.logger ?? app.log;
  const now = deps.now ?? (() => new Date());

  app.post('/evals/v1/runs', async (req, reply) => {
    const header = req.headers.authorization;
    const bearer = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() : undefined;

    let tenantId: string;
    let reportedBy: string;
    let tokenWorkspace: string | undefined;
    let ctx: TenantCtx | undefined;

    if (bearer?.startsWith(EVAL_TOKEN_PREFIX)) {
      const tok = await deps.evalStore.findTokenByHash(hashEvalToken(bearer));
      if (!tok || tok.revoked_at !== null) {
        return reply.code(401).send({ ok: false, error: 'Token de reporte inválido o revocado' });
      }
      tenantId = tok.tenant_id;
      reportedBy = `token:${tok.id}`;
      tokenWorkspace = tok.workspace_id;
    } else {
      try {
        ctx = await deps.authenticate(req);
      } catch (err) {
        if (err instanceof AuthError) return reply.code(err.status).send({ ok: false, error: err.message });
        throw err;
      }
      tenantId = ctx.tenantId;
      reportedBy = ctx.userId;
    }

    const parsed = EvalRunBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: 'Invalid input', issues: parsed.error.issues });
    }
    const body = parsed.data;

    if (tokenWorkspace !== undefined) {
      if (body.workspace !== tokenWorkspace) {
        return reply.code(403).send({ ok: false, error: 'El token de reporte no corresponde a ese workspace' });
      }
    } else {
      const denied = assertWorkspaceAccess(ctx!, body.workspace);
      if (denied) return reply.code(403).send({ ok: false, error: denied });
    }

    const row: EvalRunRow = {
      id: `evr_${randomBytes(8).toString('hex')}`,
      tenant_id: tenantId,
      workspace_id: body.workspace,
      catalog_version: body.catalog_version,
      catalog_digest: body.catalog_digest,
      git_sha: body.git_sha ?? null,
      trigger: body.trigger,
      threshold: body.threshold,
      pass_rate: body.pass_rate,
      target: body.target,
      agent: body.agent,
      model: body.model ?? null,
      cases: body.cases,
      reported_by: reportedBy,
      created_at: now().toISOString(),
    };
    await deps.evalStore.insertRun(row);
    log.info(
      {
        evt: 'evals.run.reported',
        catalog_version: row.catalog_version,
        workspace_id: row.workspace_id,
        target: row.target,
        trigger: row.trigger,
        pass_rate: row.pass_rate,
        cases: row.cases.length,
        reported_by: reportedBy,
      },
      'eval run stored',
    );
    runsTotal.add(1, {
      workspace: row.workspace_id,
      trigger: row.trigger,
      result: row.pass_rate >= row.threshold ? 'pass' : 'fail',
    });
    passRate.record(row.pass_rate, { workspace: row.workspace_id, catalog_version: row.catalog_version });
    return { ok: true, data: { id: row.id } };
  });
}
