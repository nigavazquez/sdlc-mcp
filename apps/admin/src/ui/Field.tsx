import { useId, type ReactNode } from 'react';

export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

/**
 * Campo con label, ayuda y error. `children` puede ser el control (con el mismo `id` que le pasás a Field)
 * o una función que recibe los props a esparcir: `<Field label="Email">{(p) => <input {...p} />}</Field>`.
 */
export function Field({
  label,
  help,
  error,
  id,
  children,
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: ReactNode;
  id?: string;
  children: ReactNode | ((props: FieldControlProps) => ReactNode);
}) {
  const auto = useId();
  const fid = id ?? auto;
  const describedBy = [help ? `${fid}-help` : '', error ? `${fid}-error` : '']
    .filter(Boolean)
    .join(' ');
  const props: FieldControlProps = { id: fid };
  if (describedBy) props['aria-describedby'] = describedBy;
  if (error) props['aria-invalid'] = true;
  return (
    <div className="field">
      <label htmlFor={fid}>{label}</label>
      {typeof children === 'function' ? children(props) : children}
      {help && <small id={`${fid}-help`}>{help}</small>}
      {error && (
        <small id={`${fid}-error`} className="field-error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
