// Contrato de agentes para `sdlc eval` (ADR 0001): los checks se evalúan sobre `AgentEvent[]`,
// nunca sobre el formato propio de un agente. Cada adaptador trae su parser aislado.

export type AgentEvent =
  | { kind: 'tool_use'; tool: string; input: unknown }
  | { kind: 'tool_result'; tool: string; is_error: boolean; text: string }
  | { kind: 'usage'; input_tokens: number; output_tokens: number; cost_usd?: number }
  | { kind: 'end'; reason: 'done' | 'limit' | 'error'; detail?: string };

export interface RunLimits {
  timeout_s: number;
  max_tokens: number;
  max_budget_usd?: number;
}

export interface AgentAdapter {
  id: 'claude-code' | 'opencode' | (string & {});
  // Escribe la config MCP del agente apuntando al server en memoria, en el directorio del caso.
  prepare(caseDir: string, mcp: { url: string; token: string }): Promise<void>;
  // Corre el caso sin interacción y devuelve eventos normalizados.
  run(input: {
    caseDir: string;
    prompt: string;
    model: string;
    limits: RunLimits;
    // El runner aborta al pasarse del tope o del tiempo; el adaptador mata su proceso.
    signal?: AbortSignal;
  }): AsyncIterable<AgentEvent>;
}

// Stream truncado o con un formato que el parser no reconoce: el caso no se pudo evaluar.
// Es distinto de un caso fallido (el runner sale con exit 2, no con 1).
export class InfraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InfraError';
  }
}

export interface ParseOptions {
  // Si se informa, se saca el prefijo con que el agente expone las tools MCP de ese server.
  mcpServer?: string;
}
