import type { ServerPrompter } from './types.js';

/** Prompter que no pregunta nada: lo que falta tiene que venir por flag. */
export const flagsOnlyPrompter: ServerPrompter = {
  ask: async (q) => {
    throw new Error(`falta un flag para: ${q}`);
  },
  secret: async (q) => {
    throw new Error(`falta un flag para: ${q}`);
  },
  confirm: async () => true,
};

/**
 * El prompter de `sdlc server credentials jira|notion`. Sin preguntas si está todo por flag
 * (`unattended`), o si el token vino por stdin o no hay TTY: en esos casos stdin no se puede leer
 * para preguntar y es mejor fallar con "falta un flag" que colgarse. Con TTY, el de la terminal.
 */
export function pickCredentialsPrompter(opts: {
  unattended: boolean;
  tokenStdin: boolean;
  isTTY: boolean;
  terminal: () => ServerPrompter;
}): ServerPrompter {
  if (opts.unattended || opts.tokenStdin || !opts.isTTY) return flagsOnlyPrompter;
  return opts.terminal();
}
