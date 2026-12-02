import type { BacklogDocRef, BacklogDraft, EpicInput, Flow, StoryInput } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../state/index.js';
import { isNoOpDocStoreAdapter, PrimaryDocStoreUnavailableError, type DocStoreProvider } from '../adapters/doc-store-provider.js';
import { publishToSecondaries, recordPrimaryPublish, type MirrorRun } from '../docs/mirrors.js';
import type { AdminStore } from '../admin/store.js';
import { resolveDocFolderPath } from '../docs/folder-path.js';
import type { Labels } from '../config/labels.js';
import { backlogSha256, renderBacklogMarkdown } from './backlog-draft.js';
import { invalidateApprovalsWithEvents, type ApprovalPolicy } from '../approvals/policy.js';
import { issueApprovalLink, type ApprovalLink } from '../approvals/links.js';

export interface StoreDraftDeps {
  store: FlowStore;
  docStoreProvider: DocStoreProvider;
  adminStore?: AdminStore | undefined;
  approvals: ApprovalPolicy;
  labels?: Labels | undefined;
}

export type StoreDraftResult =
  | { ok: false; error: string }
  | {
      ok: true;
      sha256: string;
      doc_ref: BacklogDocRef | undefined;
      publish_error: string | undefined;
      criteria_count: number;
      approval: ApprovalLink;
    };

/**
 * Guarda el borrador de backlog con su sha256 canónico, lo publica como documento "Backlog"
 * en los destinos del flow, invalida la aprobación anterior si cambió el contenido y emite el
 * link de aprobación. Lo comparten `submit_backlog_draft` y `start_flow` con `external_ref`.
 *
 * `strictPrimary`: con destinos secundarios, si el principal falla no se guarda nada
 * (`submit_backlog_draft`). Sin él, el borrador se guarda igual con `publish_error` (el flow
 * ya existe y el documento se republica reenviando el borrador).
 */
export async function storeBacklogDraft(
  deps: StoreDraftDeps,
  args: {
    flow: Flow;
    ctx: TenantCtx;
    epic: EpicInput;
    stories: StoryInput[];
    strictPrimary: boolean;
  },
): Promise<StoreDraftResult> {
  const { store, docStoreProvider, adminStore, approvals, labels } = deps;
  const { flow, ctx, epic, stories } = args;

  const sha256 = backlogSha256(epic, stories);
  const previous = flow.backlog_draft;
  const changed = previous !== undefined && previous.sha256 !== sha256;

  // Documento "Backlog" en la carpeta del flow, como el PRD y el RFC. No es fatal:
  // el borrador vale por su sha256, el documento es para que el PM lo lea.
  const folderPath =
    flow.doc_folder_path ??
    (adminStore ? await resolveDocFolderPath({ adminStore, workspaceId: flow.project }) : [flow.project]);
  let doc_ref: BacklogDocRef | undefined = previous?.doc_ref;
  let publish_error: string | undefined;
  let mirrorRun: MirrorRun | undefined;
  try {
    const { primary: ds, secondaries } = await docStoreProvider.resolve(ctx, flow);
    const publishInput = {
      title: `Backlog: ${flow.title}`,
      markdown: renderBacklogMarkdown(flow, epic, stories, sha256, labels),
      doc_kind: 'backlog' as const,
      flow_folder: flow.slug,
      folder_path: folderPath,
    };
    let ref;
    try {
      ref = await ds.publish(publishInput, ctx);
    } catch (err) {
      if (!isNoOpDocStoreAdapter(ds)) recordPrimaryPublish(ds.kind, false);
      // Con destinos secundarios el principal es obligatorio: sin él, no se guarda nada.
      if (secondaries.length > 0 && args.strictPrimary) {
        return {
          ok: false,
          error: `El destino principal (${ds.kind}) falló: ${(err as Error).message}. No se guardó el borrador; reintentá submit_backlog_draft.`,
        };
      }
      throw err;
    }
    if (!isNoOpDocStoreAdapter(ds)) recordPrimaryPublish(ds.kind, true);
    if (ref.id && ref.id !== 'noop') {
      doc_ref = {
        ...(ref.url ? { url: ref.url } : {}),
        external_id: ref.id,
        ...(ref.gdoc_id ? { gdoc_id: ref.gdoc_id } : {}),
      };
      if (secondaries.length > 0) {
        mirrorRun = await publishToSecondaries({ store, flow, ctx, secondaries, publishInput, target: { kind: 'backlog' }, sha256 });
        doc_ref.mirrors = mirrorRun.mirrors;
      }
    }
  } catch (err) {
    if (err instanceof PrimaryDocStoreUnavailableError) {
      recordPrimaryPublish(err.kind, false);
      console.warn('[storeBacklogDraft] primary doc store unavailable:', err.message);
      return { ok: false, error: `${err.message} No se guardó el borrador.${args.strictPrimary ? ' Reintentá submit_backlog_draft.' : ''}` };
    }
    publish_error = (err as Error).message;
  }

  const draft: BacklogDraft = {
    epic,
    stories,
    sha256,
    submitted_by: ctx.userId,
    submitted_at: new Date().toISOString(),
    ...(doc_ref ? { doc_ref } : {}),
  };
  const updated = await store.updateFlow(flow.flow_id, {
    backlog_draft: draft,
    ...(flow.doc_folder_path === undefined && doc_ref ? { doc_folder_path: folderPath } : {}),
  });

  mirrorRun?.startRetries();

  if (changed) {
    await invalidateApprovalsWithEvents(store, flow.flow_id, ctx.userId, [
      { artifacts: ['acceptance_criteria'], reason: 'content_changed' },
    ]);
  }
  const criteria_count = stories.reduce((n, s) => n + s.acceptance_criteria.length, 0);
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'backlog.draft.submitted',
    actor: ctx.userId,
    payload: { sha256, story_count: stories.length, criteria_count, replaced: previous !== undefined, changed },
  });

  const approval = await issueApprovalLink({
    store,
    flow: updated,
    artifact: 'acceptance_criteria',
    requestedBy: ctx.userId,
    publicUrl: approvals.publicUrl,
  });
  return { ok: true, sha256, doc_ref, publish_error, criteria_count, approval };
}
