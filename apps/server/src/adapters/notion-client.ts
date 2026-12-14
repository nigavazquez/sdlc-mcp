import { otelNotionMetrics, type NotionMetrics } from './notion-metrics.js';

// ---------------------------------------------------------------------------
// Cliente HTTP de Notion (RFC task-system-clickup-notion)
//
// fetch directo, sin SDK. Cada request: timeout de 4 s, un reintento por 429/529 si Retry-After
// <= 2 s, un registro `notion.request` y las métricas. El token viaja sólo en el header
// Authorization: no se loguea ni entra en ningún error. Los errores llevan status y operación,
// nunca el cuerpo de la respuesta (puede traer texto de la página); del cuerpo sólo se toma el
// `code` de Notion, validado, para los 4xx.
// ---------------------------------------------------------------------------

export const NOTION_VERSION = '2026-12-01';
export const NOTION_API_BASE = 'https://api.notion.com';
export const NOTION_TIMEOUT_MS = 4000;
export const NOTION_MAX_RETRY_AFTER_S = 2;

/** Notion no respondió bien: timeout, red, o cualquier status que no sea 2xx (salvo el reintento). */
export class NotionUnavailableError extends Error {
  /** ¿Tiene sentido reintentar más tarde? (timeout, red, 429/529, 5xx). */
  readonly retryable: boolean;
  constructor(
    public readonly status: number | 'timeout' | 'network_error',
    public readonly op: string,
    public readonly detail?: { code?: string | undefined; retryAfterS?: number | undefined },
  ) {
    const retryable =
      typeof status !== 'number' || status === 429 || status === 529 || status >= 500;
    const code = detail?.code ? ` (${detail.code})` : '';
    const wait =
      detail?.retryAfterS !== undefined ? ` Notion pide esperar ${detail.retryAfterS} s.` : '';
    super(
      `Notion no disponible (status ${status}${code}) en ${op}.${wait} ` +
        (retryable
          ? 'Es transitorio: reintentá en unos minutos.'
          : 'Revisá el token, que la base esté compartida con la integración y data_source_id.'),
    );
    this.name = 'NotionUnavailableError';
    this.retryable = retryable;
  }
}

/** Notion devolvió algo que el adapter no entiende (por ejemplo un id de página que no es un id). */
export class NotionResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotionResponseError';
  }
}

/** Un id que no pasa la validación: se rechaza antes de hacer el request. */
export class NotionInvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotionInvalidInputError';
  }
}

export interface NotionLogRecord {
  evt: 'notion.request';
  tenant_id?: string;
  workspace_id?: string;
  flow_id?: string;
  external_id: string;
  op: string;
  status: string;
  ms: number;
}

export interface NotionClientOptions {
  token: string;
  metrics?: NotionMetrics;
  /** Un registro por request: operación, status y latencia. Nunca el token ni descripciones. */
  log?: (record: NotionLogRecord) => void;
  /** Logger estilo pino. Sin `log` ni `logger` no se escribe nada (stdout es el canal MCP). */
  logger?: { info(obj: Record<string, unknown>, msg?: string): void };
  /** Identifica el flow en cada registro. */
  logContext?: { tenant_id: string; workspace_id: string; flow_id: string };
  /** Para los tests: espera del reintento. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  baseUrl?: string;
}

export class NotionClient {
  private readonly token: string;
  private readonly metrics: NotionMetrics;
  private readonly log: (record: NotionLogRecord) => void;
  private readonly logContext: Partial<NonNullable<NotionClientOptions['logContext']>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly base: string;

  constructor(opts: NotionClientOptions) {
    if (!opts.token) throw new Error('notion adapter: missing token (secret_ref)');
    this.token = opts.token;
    this.metrics = opts.metrics ?? otelNotionMetrics;
    const logger = opts.logger;
    this.log = opts.log ?? (logger ? (r) => logger.info({ ...r }, 'notion.request') : () => {});
    this.logContext = opts.logContext ?? {};
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? NOTION_TIMEOUT_MS;
    this.base = opts.baseUrl ?? NOTION_API_BASE;
  }

  /** Hace el request y devuelve el JSON. `key` identifica el ítem en el log (no va a la URL). */
  async json<T>(op: string, key: string, path: string, method = 'GET', body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(`${this.base}${path}`, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Notion-Version': NOTION_VERSION,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        const status = isTimeout(err) ? 'timeout' : 'network_error';
        this.record(op, status, started, key);
        throw new NotionUnavailableError(status, op);
      }
      // El log se escribe después de leer el body: si el timeout vence a mitad de la lectura, el
      // registro dice `timeout` y no el status de los headers.
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        const status = isTimeout(err) ? 'timeout' : 'network_error';
        this.record(op, status, started, key);
        throw new NotionUnavailableError(status, op);
      }
      this.record(op, String(res.status), started, key);
      if (res.ok) {
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new NotionUnavailableError('network_error', op);
        }
      }
      if (res.status === 429 || res.status === 529) {
        const raw = res.headers.get('Retry-After');
        const wait = raw === null || raw.trim() === '' ? NaN : Number(raw);
        if (
          attempt === 0 &&
          Number.isFinite(wait) &&
          wait >= 0 &&
          wait <= NOTION_MAX_RETRY_AFTER_S
        ) {
          await this.sleep(wait * 1000);
          continue;
        }
        throw new NotionUnavailableError(res.status, op, {
          retryAfterS: Number.isFinite(wait) ? wait : undefined,
        });
      }
      throw new NotionUnavailableError(res.status, op, { code: errorCode(text) });
    }
  }

  private record(op: string, status: string, started: number, key: string): void {
    const ms = Date.now() - started;
    this.metrics.request({ op, status }, ms);
    this.log({ evt: 'notion.request', ...this.logContext, external_id: key, op, status, ms });
  }
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/** El `code` de un error de Notion (`validation_error`...), sólo si tiene la forma esperada. */
function errorCode(text: string): string | undefined {
  try {
    const code = (JSON.parse(text) as { code?: unknown }).code;
    return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}
