import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

/** Aviso corto de guardado. role="status": los lectores de pantalla lo anuncian sin mover el foco. */
export function Toast({ children, tone = 'ok' }: { children: ReactNode; tone?: 'ok' | 'bad' }) {
  return (
    <div className={tone === 'bad' ? 'toast toast--bad' : 'toast'} role="status">
      {children}
    </div>
  );
}

/**
 * Estado del toast. Uso: `const { toast, show } = useToast();`, renderizar `{toast}` en la pantalla
 * y llamar `show('Guardado')` (se oculta solo a los 4 s).
 */
export function useToast(ms = 4000): {
  toast: ReactNode;
  show: (message: string, tone?: 'ok' | 'bad') => void;
} {
  const [state, setState] = useState<{ message: string; tone: 'ok' | 'bad' } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback(
    (message: string, tone: 'ok' | 'bad' = 'ok') => {
      clearTimeout(timer.current);
      setState({ message, tone });
      timer.current = setTimeout(() => setState(null), ms);
    },
    [ms],
  );
  return { toast: state ? <Toast tone={state.tone}>{state.message}</Toast> : null, show };
}
