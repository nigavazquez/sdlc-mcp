import type {
  DocPublishInput,
  DocRef,
  DocStoreAdapter,
  DocStoreKind,
} from '@sdlc/adapters-contracts';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import type { IntegrationConfigStore, IntegrationRef } from '../integrations/types.js';
import { GoogleDriveDocStoreAdapter } from './google-drive-docstore.js';
import { defaultDiagramRenderer } from '../docs/mermaid.js';
import { GitHubRepoDocStoreAdapter } from './github-repo-docstore.js';

/**
 * Destinos de documentos de un flow: el principal (sincrónico, el que manda) y los
 * secundarios (copias en segundo plano). Con un solo destino `secondaries` es vacío.
 */
export interface ResolvedDocStores {
  primary: DocStoreAdapter;
  secondaries: DocStoreAdapter[];
}

/**
 * Con destinos secundarios el principal es obligatorio: si no se puede armar (falta el secret,
 * config incompleta) la tool falla nombrándolo y no guarda nada.
 */
export class PrimaryDocStoreUnavailableError extends Error {
  constructor(
    readonly kind: string,
    cause: Error,
  ) {
    super(
      `El destino principal (${kind}) no se pudo armar: ${cause.message}. ` +
        'Hay destinos secundarios configurados, así que el principal es obligatorio. No se guardó nada.',
    );
    this.name = 'PrimaryDocStoreUnavailableError';
  }
}

export interface DocStoreProvider {
  resolve(ctx: TenantCtx, flow: Flow): Promise<ResolvedDocStores>;
}

/** Envuelve un adapter para los tests y los fallbacks: un solo destino, sin secundarios. */
export function singleDocStore(adapter: DocStoreAdapter): ResolvedDocStores {
  return { primary: adapter, secondaries: [] };
}

export interface ConfigBackedDocStoreProviderDeps {
  configStore: IntegrationConfigStore;
}

export class ConfigBackedDocStoreProvider implements DocStoreProvider {
  constructor(private readonly deps: ConfigBackedDocStoreProviderDeps) {}

  async resolve(ctx: TenantCtx, flow: Flow): Promise<ResolvedDocStores> {
    let configs = await this.deps.configStore.getDocStoreConfigs(ctx.tenantId, flow.project);
    // El flow fija un subconjunto de los destinos al abrirse (`doc_stores`); el orden de
    // la config manda, así que el principal sigue siendo el primero que quedó.
    if (flow.doc_stores !== undefined) {
      const permitidos = new Set(flow.doc_stores);
      configs = configs.filter((c) => permitidos.has(c.kind));
    }
    const [primaryCfg, ...secondaryCfgs] = configs;
    // El principal falla fuerte (la tool falla); un secundario que no se puede armar
    // (credencial faltante, config incompleta) falla como copia: queda en el reintento.
    let primary: DocStoreAdapter;
    try {
      primary = await this.build(ctx, primaryCfg);
    } catch (err) {
      // Sin secundarios el error sigue siendo no fatal para las tools (el sha256 es el ancla).
      if (secondaryCfgs.length > 0) {
        throw new PrimaryDocStoreUnavailableError(primaryCfg?.kind ?? 'repo', err as Error);
      }
      throw err;
    }
    const secondaries: DocStoreAdapter[] = [];
    for (const cfg of secondaryCfgs) {
      try {
        const adapter = await this.build(ctx, cfg);
        if (!isNoOpDocStoreAdapter(adapter)) secondaries.push(adapter);
      } catch (err) {
        secondaries.push(new BrokenDocStoreAdapter(cfg.kind as DocStoreKind, err as Error));
      }
    }
    return { primary, secondaries };
  }

  private async build(ctx: TenantCtx, cfg: IntegrationRef | undefined): Promise<DocStoreAdapter> {
    if (!cfg || cfg.kind === 'repo') {
      return new NoOpDocStoreAdapter();
    }
    switch (cfg.kind) {
      case 'google-drive': {
        if (!cfg.secret_ref) {
          throw new Error(
            'google-drive doc_store requires a secret_ref for the credentials JSON ' +
              '(service_account or authorized_user)',
          );
        }
        // Sin default: un workspace sin destino explícito publicaría en la unidad de otro
        // workspace (o de otro cliente). Mejor fallar al resolver que filtrar documentos.
        const s = cfg.settings ?? {};
        const hasShared = typeof s.sharedDriveId === 'string' && s.sharedDriveId !== '';
        const hasFolder = typeof s.rootFolderId === 'string' && s.rootFolderId !== '';
        if (hasShared === hasFolder) {
          throw new Error(
            'google-drive doc_store requires exactly one of settings.sharedDriveId ' +
              '(shared drive) or settings.rootFolderId (My Drive folder, "root" for its top)',
          );
        }
        const credentialsJson = await ctx.resolveSecret(cfg.secret_ref);
        const diagramRenderer = defaultDiagramRenderer();
        return new GoogleDriveDocStoreAdapter({
          ...(diagramRenderer ? { diagramRenderer } : {}),
          credentialsJson,
          location: hasShared
            ? { sharedDriveId: s.sharedDriveId as string }
            : { rootFolderId: s.rootFolderId as string },
        });
      }
      case 'github-repo': {
        if (!cfg.secret_ref) {
          throw new Error('github-repo doc_store requires a secret_ref for the GitHub token');
        }
        const s = cfg.settings ?? {};
        if (typeof s.owner !== 'string' || typeof s.repo !== 'string') {
          throw new Error('github-repo doc_store requires settings.owner and settings.repo');
        }
        const token = await ctx.resolveSecret(cfg.secret_ref);
        return new GitHubRepoDocStoreAdapter({
          token,
          owner: s.owner,
          repo: s.repo,
          ...(typeof s.branch === 'string' ? { branch: s.branch } : {}),
          ...(typeof s.basePath === 'string' ? { basePath: s.basePath } : {}),
          ...(typeof s.apiBaseUrl === 'string' ? { apiBaseUrl: s.apiBaseUrl } : {}),
        });
      }
      default:
        throw new Error(`unknown doc_store kind: ${cfg.kind}`);
    }
  }
}

/**
 * Discriminante explícito del doc store no-op.
 *
 * Mismo criterio (y mismo motivo) que `isNoOpPullRequestAdapter`: las tools que
 * cierran un gate necesitan poder distinguirlo del adapter real —el no-op no
 * publica nada y devuelve un DocRef stub, así que dejarlo pasar en submit_adr
 * fabrica un registro fantasma—. Se expone como propiedad en vez de resolverlo
 * con `instanceof` porque `instanceof` se rompe silenciosamente cuando el módulo
 * se carga dos veces (ESM + CJS, o dobles de test) y la dirección del fallo es
 * fail-open: el no-op pasaría por adapter real.
 */
export function isNoOpDocStoreAdapter(adapter: DocStoreAdapter): boolean {
  return (adapter as Partial<NoOpDocStoreAdapter>).is_noop === true;
}

/**
 * No-op fallback used when no doc_store is configured for the tenant/project.
 * Returns a stub DocRef so the tool flow continues without Drive publication.
 */
export class NoOpDocStoreAdapter implements DocStoreAdapter {
  readonly kind: DocStoreKind = 'repo';

  /** Marca leída por `isNoOpDocStoreAdapter`; ver el comentario de esa función. */
  readonly is_noop = true as const;

  async publish(_input: DocPublishInput, _ctx: TenantCtx): Promise<DocRef> {
    return { id: 'noop', url: '' };
  }

  async fetch(_id: string, _ctx: TenantCtx): Promise<{ markdown: string; version: string }> {
    return { markdown: '', version: 'noop' };
  }
}

/** Secundario que no se pudo armar: cada operación falla con el motivo original. */
export class BrokenDocStoreAdapter implements DocStoreAdapter {
  constructor(
    readonly kind: DocStoreKind,
    private readonly cause: Error,
  ) {}

  async publish(_input: DocPublishInput, _ctx: TenantCtx): Promise<DocRef> {
    throw this.cause;
  }

  async fetch(_id: string, _ctx: TenantCtx): Promise<{ markdown: string; version: string }> {
    throw this.cause;
  }
}
