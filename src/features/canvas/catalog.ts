export const demoTiming = {
  path: '/workspace/projects/nerve-artifacts/demo-timing.html',
  title: 'Demo timing',
  digest: '6a207bc9d0efdff806ec8ddee4880fa593c4d5f4a2f126c0c59012e627d6ba0f',
} as const;

// Accept workspace links, never URLs, absolute system paths or traversal.
export function htmlPath(href: string) {
  let path: string;
  try {
    path = decodeURIComponent(href).replace(/^\/workspace\//, '').replace(/^\.\//, '');
  } catch { return; }
  if (!/\.html?$/i.test(path) || /[\\?#:%]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) return;
  return path;
}
