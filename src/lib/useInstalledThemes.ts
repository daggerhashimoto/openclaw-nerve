import { useEffect, useState } from 'react';
import { loadPalettes, watchPalettes } from './themeLibrary';

/** Settings and the command palette both reflect changes, including in another tab. */
export function useInstalledThemes() {
  const [installed, setInstalled] = useState(loadPalettes);
  useEffect(() => watchPalettes(() => setInstalled(loadPalettes())), []);
  return installed;
}
