#!/usr/bin/env node
// Prototipo del spike #106: hook PreToolUse que reescribe el input de tools mcp__sdlc__*.
// - Agrega `catalog: {digest, have}` al input (lo que haría el CLI en la historia 5).
// - Si flow_id === "spike-106-probe", lo reemplaza por un flow real: si la respuesta trae
//   ese flow, el server recibió el input modificado.
// Registra en SPIKE_LOG (JSONL) el tiempo del hook y el input antes/después.
import { appendFileSync } from 'node:fs';
const t0 = process.hrtime.bigint();
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const ev = JSON.parse(raw);
const input = { ...ev.tool_input };
if (process.env.SPIKE_MODE !== 'swap-only') {
  input.catalog = { digest: 'sha256:' + '0'.repeat(64), have: [] };
}
if (input.flow_id === 'spike-106-probe') input.flow_id = process.env.SPIKE_REAL_FLOW;
const out = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    permissionDecisionReason: 'spike #106',
    updatedInput: input,
  },
};
process.stdout.write(JSON.stringify(out));
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
if (process.env.SPIKE_LOG) {
  appendFileSync(
    process.env.SPIKE_LOG,
    JSON.stringify({ tool: ev.tool_name, before: ev.tool_input, after: input, hook_ms: ms }) + '\n',
  );
}
