/** The Appearance toggle that shows host CPU, memory and disk in the status bar. Off unless stored as `true`. */
export const SYSTEM_RESOURCES_STORAGE_KEY = 'nerve:showSystemResources';

export function isSystemResourcesPreferenceEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SYSTEM_RESOURCES_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}
