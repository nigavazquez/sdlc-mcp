import type { ReactNode } from 'react';

export type NoticeTone = 'warn' | 'info' | 'bad' | 'ok';

/** Aviso en la página: `title` en negrita y el resto como texto. Los de error usan role="alert". */
export function Notice({
  tone = 'warn',
  title,
  children,
}: {
  tone?: NoticeTone;
  title?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      className={tone === 'warn' ? 'notice' : `notice notice--${tone}`}
      role={tone === 'bad' ? 'alert' : undefined}
    >
      <div>
        {title && <strong>{title}</strong>} {children}
      </div>
    </div>
  );
}
