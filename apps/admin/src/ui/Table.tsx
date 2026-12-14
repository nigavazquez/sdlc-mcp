import type { ReactNode, TdHTMLAttributes } from 'react';

/**
 * Tabla con encabezado. En <= 600 px cada fila se apila y cada celda muestra su
 * etiqueta: pasale `label` a cada `Td` (el texto de su columna).
 */
export function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="table-wrap">
      <table className="table--stack">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Td({
  label,
  ...rest
}: TdHTMLAttributes<HTMLTableCellElement> & { label?: string }) {
  return <td data-label={label} {...rest} />;
}
