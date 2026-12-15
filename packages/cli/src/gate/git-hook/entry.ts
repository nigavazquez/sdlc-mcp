import { runRefCheckCommand } from './main.js';

/**
 * Bundle chico `gate-hook.mjs`: lo mismo que `sdlc gate ref-check`, sin cargar el resto del CLI.
 * Sale con `process.exit` apenas se vacía stderr: una conexión keep-alive abierta no demora a git.
 */
const code = await runRefCheckCommand(process.argv.slice(2));
process.stderr.write('', () => process.exit(code));
