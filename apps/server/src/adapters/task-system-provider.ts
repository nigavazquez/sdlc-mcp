import type { Flow } from '@sdlc/core';
import type { TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { IntegrationConfigStore } from '../integrations/types.js';
import type { InMemoryTaskSystemAdapter } from './in-memory-task-system.js';
import { AzureDevOpsTaskSystemAdapter } from './azure-devops-task-system.js';
import { LinearTaskSystemAdapter } from './linear-task-system.js';
import { NotionSettings } from './notion-settings.js';
import { NotionTaskSystemAdapter } from './notion-task-system.js';
import { JiraSettings, JiraTaskSystemAdapter } from './jira-task-system.js';
export { JIRA_KEY_RE, JiraSettings } from './jira-task-system.js';
export { isRetryableTaskSystemError, ticketSourceFor } from './ticket-source.js';
import {
  GitHubIssuesTaskSystemAdapter,
  type GitHubIssueState,
} from './github-issues-task-system.js';

/** Thrown when a configured adapter kind is recognised but not yet built (a later slice). */
export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}

/** Selects + builds the TaskSystemAdapter for a given flow at call time. */
export interface TaskSystemProvider {
  resolve(ctx: TenantCtx, flow: Flow): Promise<TaskSystemAdapter>;
}

export interface ConfigBackedTaskSystemProviderDeps {
  configStore: IntegrationConfigStore;
  /** Shared fake used for the default `in-memory` kind (tests/dev). */
  inMemory: InMemoryTaskSystemAdapter;
  /** Logger estilo pino para los adapters que loguean (Jira). Sin él no escriben nada. */
  logger?: { info(obj: Record<string, unknown>, msg?: string): void };
}

export class ConfigBackedTaskSystemProvider implements TaskSystemProvider {
  constructor(private readonly deps: ConfigBackedTaskSystemProviderDeps) {}

  async resolve(ctx: TenantCtx, flow: Flow): Promise<TaskSystemAdapter> {
    // Segunda barrera: un flow archivado (de un workspace unido) no habla con el sistema de tareas.
    if (flow.merged_from) {
      throw new Error(
        `El flow "${flow.flow_id}" es historial de "${flow.merged_from}" y no opera sobre el sistema de tareas de "${flow.project}".`,
      );
    }
    const cfg = await this.deps.configStore.getTaskSystemConfig(ctx.tenantId, flow.project);
    switch (cfg.kind) {
      case 'in-memory':
        return this.deps.inMemory;
      case 'azure-devops': {
        if (!cfg.secret_ref) {
          throw new Error('azure-devops adapter: secret_ref is required in task_system config');
        }
        const pat = await ctx.resolveSecret(cfg.secret_ref);
        const s = cfg.settings as Record<string, unknown>;
        return new AzureDevOpsTaskSystemAdapter({
          org: s.org as string,
          project: s.project as string,
          pat,
          ...(s.epicType !== undefined ? { epicType: s.epicType as string } : {}),
          ...(s.storyType !== undefined ? { storyType: s.storyType as string } : {}),
          ...(s.subtaskType !== undefined ? { subtaskType: s.subtaskType as string } : {}),
          ...(s.stateMap !== undefined ? { stateMap: s.stateMap as Record<string, string> } : {}),
          ...(s.areaPath !== undefined ? { areaPath: s.areaPath as string } : {}),
          ...(s.iterationPath !== undefined ? { iterationPath: s.iterationPath as string } : {}),
        });
      }
      case 'linear': {
        if (!cfg.secret_ref) {
          throw new Error('linear adapter: secret_ref is required in task_system config');
        }
        const apiKey = await ctx.resolveSecret(cfg.secret_ref);
        const s = cfg.settings as Record<string, unknown>;
        return new LinearTaskSystemAdapter({
          apiKey,
          teamId: s.teamId as string,
          ...(s.projectId !== undefined ? { projectId: s.projectId as string } : {}),
          ...(s.apiUrl !== undefined ? { apiUrl: s.apiUrl as string } : {}),
          ...(s.stateMap !== undefined ? { stateMap: s.stateMap as Record<string, string> } : {}),
        });
      }
      case 'github': {
        if (!cfg.secret_ref) {
          throw new Error('github adapter: secret_ref is required in task_system config');
        }
        const token = await ctx.resolveSecret(cfg.secret_ref);
        const s = cfg.settings as Record<string, unknown>;
        return new GitHubIssuesTaskSystemAdapter({
          token,
          owner: s.owner as string,
          repo: s.repo as string,
          ...(s.apiBaseUrl !== undefined ? { apiBaseUrl: s.apiBaseUrl as string } : {}),
          ...(s.typeLabelPrefix !== undefined
            ? { typeLabelPrefix: s.typeLabelPrefix as string }
            : {}),
          ...(s.statusLabelPrefix !== undefined
            ? { statusLabelPrefix: s.statusLabelPrefix as string }
            : {}),
          ...(s.estimateLabelPrefix !== undefined
            ? { estimateLabelPrefix: s.estimateLabelPrefix as string }
            : {}),
          ...(s.stateMap !== undefined
            ? { stateMap: s.stateMap as Record<string, GitHubIssueState> }
            : {}),
        });
      }
      case 'jira': {
        if (!cfg.secret_ref) {
          throw new Error('jira adapter: secret_ref is required in task_system config');
        }
        const settings = JiraSettings.parse(cfg.settings);
        const credential = await ctx.resolveSecret(cfg.secret_ref);
        return new JiraTaskSystemAdapter({
          credential,
          settings,
          ...(this.deps.logger ? { logger: this.deps.logger } : {}),
          logContext: {
            tenant_id: ctx.tenantId,
            workspace_id: flow.project,
            flow_id: flow.flow_id,
          },
        });
      }
      case 'notion': {
        if (!cfg.secret_ref) {
          throw new Error('notion adapter: secret_ref is required in task_system config');
        }
        const settings = NotionSettings.parse(cfg.settings);
        const token = await ctx.resolveSecret(cfg.secret_ref);
        return new NotionTaskSystemAdapter({
          token,
          settings,
          ...(this.deps.logger ? { logger: this.deps.logger } : {}),
          logContext: {
            tenant_id: ctx.tenantId,
            workspace_id: flow.project,
            flow_id: flow.flow_id,
          },
        });
      }
      default:
        throw new Error(`unknown task_system kind: ${cfg.kind}`);
    }
  }
}
