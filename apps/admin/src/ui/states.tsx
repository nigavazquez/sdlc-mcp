import type { ReactNode } from 'react';
import { Button } from './Button';

export function EmptyState({
  title,
  children,
  action,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="state">
      <strong>{title}</strong>
      {children}
      {action && <div style={{ marginTop: 12 }}>{action}</div>}
    </div>
  );
}

export function Loading({ children = 'Cargando…' }: { children?: ReactNode }) {
  return (
    <p className="state" role="status">
      {children}
    </p>
  );
}

/** Qué pasó y cuál es el próximo paso. `onRetry` agrega el botón "Reintentar". */
export function ErrorState({
  title = 'No se pudo cargar',
  children,
  onRetry,
}: {
  title?: ReactNode;
  children?: ReactNode;
  onRetry?: () => void;
}) {
  return (
    <div className="state state--error" role="alert">
      <strong>{title}</strong>
      {children}
      {onRetry && (
        <div style={{ marginTop: 12 }}>
          <Button onClick={onRetry}>Reintentar</Button>
        </div>
      )}
    </div>
  );
}
