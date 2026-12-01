import { useState, useEffect, type ReactNode } from 'react';
import { createBackNavigator } from './backNavigation';
import { BackNavigationContext } from './backNavigationContext';

/**
 * Owns the back navigator for the page. Mount it once, above the app (main.tsx);
 * every `useBackHandler` below it then takes part in Android hardware back.
 */
export function BackNavigationProvider({ children }: { children: ReactNode }) {
  const [navigator] = useState(() => createBackNavigator(window));

  useEffect(() => {
    navigator.attach();
    return () => navigator.detach();
  }, [navigator]);

  return (
    <BackNavigationContext.Provider value={navigator}>
      {children}
    </BackNavigationContext.Provider>
  );
}
