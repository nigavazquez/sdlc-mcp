/**
 * Descriptores por herramienta de la pantalla Configuración (RFC admin-ux-redesign).
 *
 * Los campos salen del `settings` que lee hoy cada adapter del server
 * (apps/server/src/adapters/*-provider.ts, jira-task-system.ts). No se inventa ninguno. Lo que
 * el formulario no maneja (por ejemplo `children` o `spec` de Jira) se conserva tal cual al
 * guardar. Un `kind` sin descriptor cae en el editor JSON de esa sola herramienta.
 *
 * El valor de un secreto nunca pasa por acá: sólo la referencia (`aws-sm://nombre`, `env://VAR`).
 */

export type SettingsSection = 'task_system' | 'doc_store' | 'pr_provider';

export type FieldType = 'text' | 'bool' | 'multi' | 'json';

export interface FieldDescriptor {
  /** Clave dentro de `settings`. */
  key: string;
  label: string;
  help: string;
  type: FieldType;
  required?: boolean;
  placeholder?: string;
  /** Sólo `multi`: valores posibles. */
  options?: readonly string[];
}

export interface ProviderDescriptor {
  kind: string;
  label: string;
  hint: string;
  /** La herramienta pide referencia a secreto (todas menos `repo`). */
  secret: boolean;
  secretLabel: string;
  secretHelp: string;
  secretExample: string;
  fields: readonly FieldDescriptor[];
  /** Regla que une varios campos (p. ej. Drive: exactamente uno de dos). */
  check?: (values: FormValues) => Record<string, string>;
}

export type FormValue = string | boolean | string[];
export type FormValues = Record<string, FormValue>;

const STATE_MAP: FieldDescriptor = {
  key: 'stateMap',
  label: 'Equivalencia de estados',
  help: 'Opcional. Objeto JSON que dice a qué estado de la herramienta corresponde cada estado de la historia.',
  type: 'json',
  placeholder: '{"in_progress": "Doing"}',
};

const API_BASE: FieldDescriptor = {
  key: 'apiBaseUrl',
  label: 'URL de la API',
  help: 'Opcional. Sólo si usás GitHub Enterprise: la dirección de su API.',
  type: 'text',
  placeholder: 'https://github.mi-empresa.com/api/v3',
};

export const TASK_PROVIDERS: readonly ProviderDescriptor[] = [
  {
    kind: 'jira',
    label: 'Jira',
    hint: 'Las tareas viven en Jira. Con Jira, "Quién crea las tareas" (en Proceso) tiene que ser "Las crea tu equipo".',
    secret: true,
    secretLabel: 'Referencia del token',
    secretHelp: 'Dónde está guardado el token de Jira, nunca el token.',
    secretExample: 'aws-sm://jira-empresa',
    fields: [
      { key: 'site', label: 'Sitio de Jira', help: 'El host con el que entrás a Jira, sin https:// ni ruta.', type: 'text', required: true, placeholder: 'empresa.atlassian.net' },
      { key: 'project_key', label: 'Clave del proyecto', help: 'Las letras antes del número de cada ticket (KAN-12: KAN), en mayúsculas.', type: 'text', required: true, placeholder: 'KAN' },
      { key: 'component_field', label: 'Campo del componente', help: 'Opcional. "components" o un campo propio como customfield_10334.', type: 'text', placeholder: 'components' },
      { key: 'capabilities', label: 'Permisos sobre Jira', help: 'Qué puede hacer sdlc-mcp: leer siempre, y comentar si lo marcás.', type: 'multi', options: ['read', 'comment'] },
      { key: 'qa_comment', label: 'Comentar el resultado de QA en el ticket', help: 'Necesita el permiso "comment".', type: 'bool' },
      { key: 'component_map', label: 'Repo de cada componente', help: 'Objeto JSON: componente a repo y rama base.', type: 'json', placeholder: '{"web": {"repo": "org/web", "base_branch": "main"}}' },
    ],
  },
  {
    kind: 'azure-devops',
    label: 'Azure DevOps',
    hint: 'Las tareas viven en Azure DevOps Boards.',
    secret: true,
    secretLabel: 'Referencia del PAT',
    secretHelp: 'Dónde está guardado el token personal (PAT), nunca el token.',
    secretExample: 'aws-sm://ado-pat#pat',
    fields: [
      { key: 'org', label: 'Organización', help: 'El nombre en dev.azure.com/<organización>.', type: 'text', required: true, placeholder: 'acme' },
      { key: 'project', label: 'Proyecto', help: 'El proyecto de Azure DevOps donde se crean las tareas.', type: 'text', required: true, placeholder: 'Demo' },
      { key: 'epicType', label: 'Tipo de épica', help: 'Opcional. Tipo de work item para las épicas.', type: 'text', placeholder: 'Epic' },
      { key: 'storyType', label: 'Tipo de historia', help: 'Opcional. Tipo de work item para las historias.', type: 'text', placeholder: 'User Story' },
      { key: 'subtaskType', label: 'Tipo de subtarea', help: 'Opcional. Tipo de work item para las subtareas.', type: 'text', placeholder: 'Task' },
      { key: 'areaPath', label: 'Area path', help: 'Opcional. El área donde se crean las tareas.', type: 'text', placeholder: 'Demo\\Equipo' },
      { key: 'iterationPath', label: 'Iteration path', help: 'Opcional. La iteración donde se crean las tareas.', type: 'text', placeholder: 'Demo\\Sprint 1' },
      STATE_MAP,
    ],
  },
  {
    kind: 'github',
    label: 'GitHub Issues',
    hint: 'Las tareas son issues de un repo de GitHub.',
    secret: true,
    secretLabel: 'Referencia del token',
    secretHelp: 'Dónde está guardado el token de GitHub, nunca el token.',
    secretExample: 'aws-sm://gh-token',
    fields: [
      { key: 'owner', label: 'Dueño del repo', help: 'La organización o usuario dueño del repo.', type: 'text', required: true, placeholder: 'acme' },
      { key: 'repo', label: 'Repo', help: 'El repo donde viven los issues.', type: 'text', required: true, placeholder: 'app' },
      API_BASE,
      { key: 'typeLabelPrefix', label: 'Prefijo de labels de tipo', help: 'Opcional. Prefijo de los labels que marcan el tipo de issue.', type: 'text', placeholder: 'type:' },
      { key: 'statusLabelPrefix', label: 'Prefijo de labels de estado', help: 'Opcional. Prefijo de los labels que marcan el estado.', type: 'text', placeholder: 'status:' },
      { key: 'estimateLabelPrefix', label: 'Prefijo de labels de estimación', help: 'Opcional. Prefijo de los labels que marcan los puntos.', type: 'text', placeholder: 'estimate:' },
      STATE_MAP,
    ],
  },
  {
    kind: 'linear',
    label: 'Linear',
    hint: 'Las tareas viven en un equipo de Linear.',
    secret: true,
    secretLabel: 'Referencia de la API key',
    secretHelp: 'Dónde está guardada la API key de Linear, nunca la key.',
    secretExample: 'env://LINEAR_API_KEY',
    fields: [
      { key: 'teamId', label: 'ID del equipo', help: 'El identificador del equipo de Linear.', type: 'text', required: true },
      { key: 'projectId', label: 'ID del proyecto', help: 'Opcional. Limita las tareas a un proyecto del equipo.', type: 'text' },
      { key: 'apiUrl', label: 'URL de la API', help: 'Opcional. Sólo si Linear está detrás de otra dirección.', type: 'text', placeholder: 'https://api.linear.app/graphql' },
      STATE_MAP,
    ],
  },
];

function driveCheck(v: FormValues): Record<string, string> {
  const shared = typeof v.sharedDriveId === 'string' && v.sharedDriveId.trim() !== '';
  const folder = typeof v.rootFolderId === 'string' && v.rootFolderId.trim() !== '';
  if (shared === folder) {
    const m = 'Completá uno solo: la unidad compartida o la carpeta de Mi unidad.';
    return { sharedDriveId: m, rootFolderId: m };
  }
  return {};
}

export const DOC_PROVIDERS: readonly ProviderDescriptor[] = [
  {
    kind: 'google-drive',
    label: 'Google Drive',
    hint: 'Los documentos se publican como Google Docs.',
    secret: true,
    secretLabel: 'Referencia de las credenciales',
    secretHelp: 'Dónde está guardado el JSON de credenciales (cuenta de servicio o usuario), nunca el JSON.',
    secretExample: 'aws-sm://gdrive-user',
    fields: [
      { key: 'sharedDriveId', label: 'Unidad compartida', help: 'ID de la unidad compartida. Completá esta o la carpeta, no las dos.', type: 'text' },
      { key: 'rootFolderId', label: 'Carpeta de Mi unidad', help: 'ID de la carpeta de Mi unidad; "root" es la raíz. Completá esta o la unidad compartida.', type: 'text', placeholder: 'root' },
    ],
    check: driveCheck,
  },
  {
    kind: 'github-repo',
    label: 'Repo de GitHub',
    hint: 'Los documentos quedan como archivos en un repo de GitHub.',
    secret: true,
    secretLabel: 'Referencia del token',
    secretHelp: 'Dónde está guardado el token de GitHub, nunca el token.',
    secretExample: 'aws-sm://github-token',
    fields: [
      { key: 'owner', label: 'Dueño del repo', help: 'La organización o usuario dueño del repo.', type: 'text', required: true, placeholder: 'acme' },
      { key: 'repo', label: 'Repo', help: 'El repo donde se guardan los documentos.', type: 'text', required: true, placeholder: 'docs' },
      { key: 'branch', label: 'Rama', help: 'Opcional. Si la dejás vacía se usa la rama por defecto.', type: 'text', placeholder: 'main' },
      { key: 'basePath', label: 'Carpeta', help: 'Opcional. Carpeta dentro del repo.', type: 'text', placeholder: 'docs/sdlc' },
      API_BASE,
    ],
  },
  {
    kind: 'repo',
    label: 'Repositorio',
    hint: 'Documentos como archivos del repo local. No necesita datos.',
    secret: false,
    secretLabel: '',
    secretHelp: '',
    secretExample: '',
    fields: [],
  },
];

export const PR_PROVIDERS: readonly ProviderDescriptor[] = [
  {
    kind: 'github',
    label: 'GitHub',
    hint: 'Los pull requests están en GitHub. Sólo necesita el token.',
    secret: true,
    secretLabel: 'Referencia del token',
    secretHelp: 'Dónde está guardado el token de GitHub, nunca el token.',
    secretExample: 'aws-sm://gh-token',
    fields: [],
  },
  {
    kind: 'azure-devops-repos',
    label: 'Azure DevOps Repos',
    hint: 'Los pull requests están en Azure DevOps Repos. Sólo necesita el PAT.',
    secret: true,
    secretLabel: 'Referencia del PAT',
    secretHelp: 'Dónde está guardado el token personal (PAT), nunca el token.',
    secretExample: 'aws-sm://ado-pat',
    fields: [],
  },
];

export const PROVIDERS_BY_SECTION: Record<SettingsSection, readonly ProviderDescriptor[]> = {
  task_system: TASK_PROVIDERS,
  doc_store: DOC_PROVIDERS,
  pr_provider: PR_PROVIDERS,
};

export function descriptorFor(section: SettingsSection, kind: string): ProviderDescriptor | undefined {
  return PROVIDERS_BY_SECTION[section].find((d) => d.kind === kind);
}

// --- estado del formulario de una herramienta ---

export interface ToolRef {
  kind: string;
  secret_ref?: string;
  settings?: Record<string, unknown>;
}

export interface ToolForm {
  kind: string;
  secret_ref: string;
  values: FormValues;
  /** Sólo para un kind sin descriptor: el `settings` completo como JSON. */
  json: string;
  /** Herramienta sin descriptor (o "Otra herramienta" elegida): se escribe el kind y sus settings en JSON. */
  other: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Lo guardado (o nada) al estado del formulario. */
export function toolFormFrom(section: SettingsSection, saved: ToolRef | undefined | null): ToolForm {
  const kind = saved?.kind ?? '';
  const d = descriptorFor(section, kind);
  const settings = saved?.settings ?? {};
  const values: FormValues = {};
  for (const f of d?.fields ?? []) {
    const v = settings[f.key];
    if (f.type === 'bool') values[f.key] = v === true;
    else if (f.type === 'multi') values[f.key] = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    else if (f.type === 'json') values[f.key] = v === undefined ? '' : JSON.stringify(v, null, 2);
    else values[f.key] = typeof v === 'string' ? v : v === undefined ? '' : String(v);
  }
  return {
    kind,
    secret_ref: saved?.secret_ref ?? '',
    values,
    json: kind && !d ? JSON.stringify(settings, null, 2) : '',
    other: kind !== '' && !d,
  };
}

/** Elegir otra herramienta arranca de cero (menos si vuelve a la guardada). */
export function switchTool(section: SettingsSection, saved: ToolRef | undefined | null, kind: string): ToolForm {
  if (saved && saved.kind === kind) return toolFormFrom(section, saved);
  return toolFormFrom(section, { kind, settings: {} });
}

/** Una referencia a secreto tiene forma `esquema://algo`; un valor pegado a mano no la tiene. */
export const SECRET_REF_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;

export type ToolBuild = { ok: true; value: ToolRef } | { ok: false; errors: Record<string, string> };

/**
 * Arma el `{kind, secret_ref, settings}` a guardar. `saved` aporta las claves de `settings` que
 * el formulario no maneja (sólo si la herramienta es la misma). Errores por clave de campo
 * (`secret_ref`, `kind`, o la clave de settings); el resto lo valida el server.
 */
export function buildTool(section: SettingsSection, form: ToolForm, saved: ToolRef | undefined | null): ToolBuild {
  const errors: Record<string, string> = {};
  const kind = form.kind.trim();
  if (!kind) errors.kind = 'Elegí una herramienta';
  const d = descriptorFor(section, kind);
  const secret = form.secret_ref.trim();
  if (d?.secret && !secret) errors.secret_ref = 'Falta la referencia al secreto';
  if (secret && !SECRET_REF_RE.test(secret)) {
    errors.secret_ref = 'Tiene que ser una referencia como aws-sm://nombre o env://VAR, no el valor del secreto';
  }

  let settings: Record<string, unknown> = {};
  if (d) {
    settings = saved && saved.kind === kind && isObj(saved.settings) ? { ...saved.settings } : {};
    for (const f of d.fields) {
      const raw = form.values[f.key];
      if (f.type === 'text') {
        const t = typeof raw === 'string' ? raw.trim() : '';
        if (t) settings[f.key] = t;
        else {
          delete settings[f.key];
          if (f.required) errors[f.key] = `Falta completar: ${f.label.toLowerCase()}`;
        }
      } else if (f.type === 'bool') {
        if (raw === true) settings[f.key] = true;
        else if (f.key in settings) settings[f.key] = false;
      } else if (f.type === 'multi') {
        const list = Array.isArray(raw) ? raw : [];
        if (list.length) settings[f.key] = list;
        else delete settings[f.key];
      } else {
        const t = typeof raw === 'string' ? raw.trim() : '';
        if (!t) delete settings[f.key];
        else {
          try {
            const p: unknown = JSON.parse(t);
            if (!isObj(p)) throw new Error('no es un objeto');
            settings[f.key] = p;
          } catch {
            errors[f.key] = 'Tiene que ser un objeto JSON válido';
          }
        }
      }
    }
    if (d.check) Object.assign(errors, d.check(form.values));
  } else if (kind) {
    try {
      const p: unknown = form.json.trim() ? JSON.parse(form.json) : {};
      if (!isObj(p)) throw new Error('no es un objeto');
      settings = p;
    } catch {
      errors.settings = 'Los settings tienen que ser un objeto JSON válido';
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { kind, ...(secret ? { secret_ref: secret } : {}), settings } };
}
