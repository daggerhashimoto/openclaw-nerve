import { createContext } from 'react';
import type { BackNavigator } from './backNavigation';

/** Set once by {@link BackNavigationProvider}; null outside it (and in unit tests). */
export const BackNavigationContext = createContext<BackNavigator | null>(null);
