import type { z } from 'zod';
import { APPROVALS_OFF, type ApprovalPolicy } from '../../approvals/policy.js';
import { makeRequestApprovalTool } from './request-approval.js';
import { makeRequestReleaseApprovalTool } from './request-release-approval.js';
import type { Catalog } from '@sdlc/catalog';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { DocStoreProvider } from '../../adapters/doc-store-provider.js';
import { NoOpDocStoreAdapter, singleDocStore } from '../../adapters/doc-store-provider.js';
import type { PullRequestProvider } from '../../adapters/pull-request-provider.js';
import { NoOpPullRequestAdapter } from '../../adapters/pull-request-provider.js';
import type { FlowStore } from '../../state/index.js';
import { makeWhoamiTool } from './whoami.js';
import { makeListRolesTool } from './list-roles.js';
import { makeGetRolePromptTool } from './get-role-prompt.js';
import { makeStartFlowTool } from './start-flow.js';
import { makeGetFlowStateTool } from './get-flow-state.js';
import { makeFindFlowsTool } from './find-flows.js';
import { makeSubmitPrdTool } from './submit-prd.js';
import { makeSubmitChangeNoteTool } from './submit-change-note.js';
import { makeValidatePrdTool } from './validate-prd.js';
import { makeGenerateRfcSkeletonTool } from './generate-rfc-skeleton.js';
import { makeSubmitRfcTool } from './submit-rfc.js';
import { makeSubmitBacklogDraftTool } from './submit-backlog-draft.js';
import { makeValidateRfcTool } from './validate-rfc.js';
import { makeProposeBreakdownTool } from './propose-breakdown.js';
import { makeCreateEpicTool } from './create-epic.js';
import { makeCreateStoriesTool } from './create-stories.js';
import { makeLinkSubtasksTool } from './link-subtasks.js';
import { makeExportBacklogTool } from './export-backlog.js';
import { makeSyncBacklogTool } from './sync-backlog.js';
import { makeClaimStoryTool, type ClaimStoryGate } from './claim-story.js';
import { makeReportProgressTool } from './report-progress.js';
import { makeGetImplementationContextTool } from './get-implementation-context.js';
import { makeGenerateQaPlanTool } from './generate-qa-plan.js';
import { makeSubmitQaResultsTool } from './submit-qa-results.js';
import { makeSubmitFlowQaResultsTool } from './submit-flow-qa-results.js';
import { makeBlockStoryTool } from './block-story.js';
import { makeDiscardStoryTool } from './discard-story.js';
import { makeSubmitAdrTool } from './submit-adr.js';
import { makeVerifyArtifactTool } from './verify-artifact.js';
import { makeRequestCodeReviewTool } from './request-code-review.js';
import { makeSubmitReviewOutcomeTool } from './submit-review-outcome.js';
import { makeSubmitReviewCandidatesTool } from './submit-review-candidates.js';
import { makeAbortFlowTool } from './abort-flow.js';
import { makeSyncTicketSpecTool } from './sync-ticket-spec.js';
import type { Labels } from '../../config/labels.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import type { AdminStore } from '../../admin/store.js';
import type { SignoffLogger } from './self-signoff.js';
import type { CapabilityLogger } from './task-system-capabilities.js';
import { splitCommonInput, withCommonInput } from '../shape/common-input.js';
import { withCallScope } from '../call-scope.js';

export interface ToolDef<
  Shape extends z.ZodRawShape = z.ZodRawShape,
  Schema extends z.ZodObject<Shape> = z.ZodObject<Shape>,
> {
  name: string;
  description: string;
  inputSchema: Schema;
  handler: (input: z.infer<Schema>, ctx: TenantCtx) => Promise<unknown>;
}

export interface ToolRegistry {
  list(): ToolDef[];
  get(name: string): ToolDef | undefined;
}

export interface BuildRegistryDeps {
  catalog: Catalog;
  store: FlowStore;
  taskSystemProvider: TaskSystemProvider;
  /** Optional: defaults to a NoOpDocStoreAdapter (no Drive publishing). */
  docStoreProvider?: DocStoreProvider;
  /** Optional: defaults to a NoOpPullRequestProvider (PR calls are no-ops in dev/test). */
  pullRequestProvider?: PullRequestProvider;
  /**
   * Opcional: sin esto la ruta de documentos cae al `workspace_id` en vez de derivarse
   * del modelo (group + workspace). Los tests que arman registries mínimos no lo pasan.
   */
  adminStore?: AdminStore;
  /** Logger de las decisiones de firma propia (`evt: "signoff"`). El server pasa `app.log`. */
  signoffLogger?: SignoffLogger;
  /** Logger de `task_system.capability_skipped` (transiciones salteadas). El server pasa un child de `app.log`. */
  capabilityLogger?: CapabilityLogger;
  /** Log de `flow.archived_write_rejected`. El server pasa `app.log`. */
  archivedLogger?: { warn(obj: Record<string, unknown>, msg?: string): void };
  /** Log de `flow.search` (sólo números). El server pasa `app.log`. */
  searchLogger?: { info(obj: Record<string, unknown>, msg?: string): void };
  /** Opcional: sin esto `claim_story` no emite `gate_lease` (ver ClaimStoryGate). */
  gate?: ClaimStoryGate;
  /** Qué workspaces exigen aprobación de fases. Default: ninguno (comportamiento de antes). */
  approvals?: ApprovalPolicy;
  /** Nombres visibles de flow/story en los documentos publicados. Default: flow/story. */
  labels?: Labels;
  /** Config de integración por workspace (los tres ejes). Sin esto `start_flow` rechaza los overrides. */
  integrationConfig?: IntegrationConfigStore;
}

const _noopDocStoreProvider: DocStoreProvider = {
  resolve: async () => singleDocStore(new NoOpDocStoreAdapter()),
};

const _noopPullRequestProvider: PullRequestProvider = {
  resolve: async () => new NoOpPullRequestAdapter(),
};

export function buildToolRegistry(deps: BuildRegistryDeps): ToolRegistry {
  const {
    catalog,
    store,
    taskSystemProvider,
    docStoreProvider = _noopDocStoreProvider,
    pullRequestProvider = _noopPullRequestProvider,
    adminStore,
    signoffLogger,
    capabilityLogger,
    gate,
    approvals = APPROVALS_OFF,
    labels,
  } = deps;
  // Dependencias de la política de firma propia, compartidas por las tools que firman.
  const signoff = {
    ...(adminStore ? { adminStore } : {}),
    ...(signoffLogger ? { logger: signoffLogger } : {}),
  };
  const tools: ToolDef[] = [
    makeWhoamiTool(catalog, adminStore) as unknown as ToolDef,
    makeListRolesTool(catalog) as unknown as ToolDef,
    makeGetRolePromptTool(catalog, store) as unknown as ToolDef,
    makeStartFlowTool(store, deps.integrationConfig, { taskSystemProvider, docStoreProvider, adminStore, approvals, labels }) as unknown as ToolDef,
    makeGetFlowStateTool(store, adminStore, approvals) as unknown as ToolDef,
    makeFindFlowsTool(store, { ...(deps.searchLogger ? { logger: deps.searchLogger } : {}) }) as unknown as ToolDef,
    makeRequestApprovalTool(store, approvals) as unknown as ToolDef,
    makeRequestReleaseApprovalTool(store, deps.integrationConfig, approvals) as unknown as ToolDef,
    makeSubmitPrdTool(store, docStoreProvider, adminStore, approvals) as unknown as ToolDef,
    makeSubmitChangeNoteTool(store, taskSystemProvider, docStoreProvider, adminStore, deps.integrationConfig) as unknown as ToolDef,
    makeValidatePrdTool(store) as unknown as ToolDef,
    makeGenerateRfcSkeletonTool(store, catalog) as unknown as ToolDef,
    makeSubmitRfcTool(store, docStoreProvider, adminStore, approvals) as unknown as ToolDef,
    makeValidateRfcTool(store) as unknown as ToolDef,
    makeProposeBreakdownTool(store, catalog) as unknown as ToolDef,
    makeSubmitBacklogDraftTool(store, docStoreProvider, adminStore, approvals, labels) as unknown as ToolDef,
    makeExportBacklogTool(store) as unknown as ToolDef,
    makeCreateEpicTool(store, taskSystemProvider, approvals, deps.integrationConfig) as unknown as ToolDef,
    makeCreateStoriesTool(store, taskSystemProvider, approvals, deps.integrationConfig) as unknown as ToolDef,
    makeLinkSubtasksTool(store, taskSystemProvider) as unknown as ToolDef,
    makeSyncBacklogTool(store) as unknown as ToolDef,
    makeClaimStoryTool(store, taskSystemProvider, catalog, gate, capabilityLogger, deps.integrationConfig) as unknown as ToolDef,
    makeReportProgressTool(store, taskSystemProvider, capabilityLogger, pullRequestProvider) as unknown as ToolDef,
    makeGetImplementationContextTool(store, catalog, { taskSystemProvider, integrations: deps.integrationConfig, pullRequestProvider, ...(signoffLogger ? { logger: signoffLogger } : {}) }) as unknown as ToolDef,
    makeGenerateQaPlanTool(store) as unknown as ToolDef,
    makeSubmitQaResultsTool(store, taskSystemProvider, {
      ...(adminStore ? { adminStore } : {}),
      ...(deps.pullRequestProvider ? { pullRequestProvider: deps.pullRequestProvider } : {}),
      ...(deps.signoffLogger ? { logger: deps.signoffLogger } : {}),
      ...(capabilityLogger ? { capabilityLogger } : {}),
    }) as unknown as ToolDef,
    makeSubmitFlowQaResultsTool(store, {
      taskSystemProvider,
      ...(adminStore ? { adminStore } : {}),
      ...(deps.signoffLogger ? { logger: deps.signoffLogger } : {}),
    }) as unknown as ToolDef,
    makeBlockStoryTool(store, taskSystemProvider, capabilityLogger) as unknown as ToolDef,
    makeDiscardStoryTool(store, taskSystemProvider, capabilityLogger) as unknown as ToolDef,
    makeSubmitAdrTool(store, docStoreProvider, adminStore) as unknown as ToolDef,
    makeVerifyArtifactTool(store, docStoreProvider) as unknown as ToolDef,
    makeRequestCodeReviewTool(store, pullRequestProvider, signoff, deps.integrationConfig, signoffLogger, gate) as unknown as ToolDef,
    makeSubmitReviewOutcomeTool(store, pullRequestProvider, { catalog, taskSystemProvider, signoff, ...(deps.integrationConfig ? { integrations: deps.integrationConfig } : {}) }) as unknown as ToolDef,
    makeSubmitReviewCandidatesTool(store, catalog, deps.integrationConfig) as unknown as ToolDef,
    makeAbortFlowTool(store) as unknown as ToolDef,
    makeSyncTicketSpecTool(store, {
      taskSystemProvider,
      docStoreProvider,
      adminStore,
      approvals,
      labels,
      integrations: deps.integrationConfig,
    }) as unknown as ToolDef,
  ];
  const all = tools.map(withCommonTool).map((t) => withArchivedLog(t, deps.archivedLogger));
  const byName = new Map(all.map((t) => [t.name, t]));
  return {
    list: () => all,
    get: (name) => byName.get(name),
  };
}

/**
 * Todas las tools aceptan el input común (`verbose`, `catalog`; RFC optimizer-tokens).
 * El handler lo recibe ya separado: lo usa el borde MCP, no la lógica de la tool.
 */
function withCommonTool(tool: ToolDef): ToolDef {
  return {
    ...tool,
    inputSchema: withCommonInput(tool.inputSchema) as unknown as ToolDef['inputSchema'],
    handler: (input, ctx) => tool.handler(splitCommonInput(input).rest as typeof input, ctx),
  };
}

/**
 * Registra `flow.archived_write_rejected` (tool y flow, nada más) cuando una tool rechaza
 * porque el flow es historial de un workspace unido. No cambia la respuesta.
 */
function withArchivedLog(tool: ToolDef, logger: BuildRegistryDeps['archivedLogger']): ToolDef {
  if (!logger) return tool;
  return {
    ...tool,
    handler: async (input, ctx) => {
      const { result, flowId } = await withCallScope(async (scope) => {
        const r = await tool.handler(input, ctx);
        return { result: r, flowId: scope.archivedWriteRejected };
      });
      if (flowId) logger.warn({ evt: 'flow.archived_write_rejected', tool: tool.name, flow_id: flowId }, 'flow.archived_write_rejected');
      return result;
    },
  };
}
