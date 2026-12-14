import { createContext, useContext } from 'react';
import { DEFAULT_LABELS, type Labels } from '../api';

/** Los labels del server (workspace/flow/story) para componentes del shell que no los reciben por props. */
export const LabelsContext = createContext<Labels>(DEFAULT_LABELS);

export function useLabels(): Labels {
  return useContext(LabelsContext);
}
