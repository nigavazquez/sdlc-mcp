import type { ButtonHTMLAttributes } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'danger';

/** Clases de un botón. Sirve también para <a> y <Link> con aspecto de botón. */
export function buttonClass(variant: ButtonVariant = 'secondary', extra?: string): string {
  const v = variant === 'primary' ? ' btn--primary' : variant === 'danger' ? ' btn--danger' : '';
  return `btn${v}${extra ? ` ${extra}` : ''}`;
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** Con variant="danger", rellena el botón de rojo (acción destructiva ya confirmada). */
  solid?: boolean;
}

export function Button({
  variant = 'secondary',
  solid,
  className,
  type = 'button',
  ...rest
}: ButtonProps) {
  const cls =
    variant === 'danger' && solid
      ? `${buttonClass('danger', className)} btn--primary`
      : buttonClass(variant, className);
  return <button type={type} className={cls} {...rest} />;
}
