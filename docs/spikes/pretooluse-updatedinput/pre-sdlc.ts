// Prototipo realista del modo pre-sdlc (historia #110): declara el catálogo local verificado
// con localCatalogClaim (historia #109) y lo inyecta por updatedInput. Falla abierto.
import { localCatalogClaim } from '../../../packages/cli/src/catalog/store.ts';
let raw = '';
for await (const c of process.stdin) raw += c;
try {
  const ev = JSON.parse(raw);
  const claim = localCatalogClaim(process.env.HOME);
  if (claim) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { ...ev.tool_input, catalog: { digest: claim.digest, have: claim.have } },
        },
      }),
    );
  }
} catch {
  /* fail-open: sin salida, la tool corre con su input original */
}
