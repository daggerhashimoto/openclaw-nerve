/*
 * Nerve theme boot. Runs in <head> before the stylesheet paints, so a reload or the
 * login page never flashes another theme's ground first. It only marks the root;
 * the app (src/lib/themes.ts) applies the full theme and owns storage writes.
 * Keep the names, schemes, worlds and grounds in step with themes.ts
 * (src/lib/themeBoot.test.ts checks them).
 */
(function () {
  var themes = {
    'nerve-dark': ['dark', 'night-light', '#0B0E14'],
    'nerve-light': ['light', 'night-light', '#F2F4F8'],
    'workbench-night': ['dark', 'workbench', '#111318'],
    'workbench-paper': ['light', 'workbench', '#F4F4F3'],
    'palette-nord': ['dark', 'nord', '#1B202B'],
    'palette-dracula': ['dark', 'dracula', '#191923'],
    'palette-catppuccin-mocha': ['dark', 'catppuccin-mocha', '#1E1E2E'],
    'palette-tokyo-night': ['dark', 'tokyo-night', '#1A1B26'],
    'palette-github-light': ['light', 'github-light', '#F6F8FA'],
    'palette-solarized-light': ['light', 'solarized-light', '#FDF6E3'],
    'palette-ayu-dark': ['dark', 'ayu-dark', '#0B0E14'],
    'palette-ayu-mirage': ['dark', 'ayu-mirage', '#191E2B'],
    'palette-ayu-light': ['light', 'ayu-light', '#FAFAFA'],
    'palette-aura': ['dark', 'aura', '#15141B'],
    'palette-gruvbox-dark': ['dark', 'gruvbox-dark', '#1D2021'],
    'palette-gruvbox-light': ['light', 'gruvbox-light', '#FBF1C7'],
    'palette-rose-pine': ['dark', 'rose-pine', '#191724'],
    'palette-one-dark': ['dark', 'one-dark', '#191D24'],
  };
  var fallback = 'workbench-night';
  var name = null;
  var moved = false;
  var local = null;
  try {
    name = localStorage.getItem('oc-theme');
    moved = localStorage.getItem('oc-theme-default') === 'workbench-night-2026-11';
    if (name && /^custom-[a-z0-9-]{1,80}$/.test(name)) {
      var raw = localStorage.getItem('nerve:themes');
      var entries = raw && raw.length <= 65536 && JSON.parse(raw);
      if (Array.isArray(entries)) {
        var hex = /^#[0-9a-f]{6}$/i;
        for (var i = 0; i < Math.min(entries.length, 48); i++) {
          var item = entries[i];
          if (item && item.name === name && (item.scheme === 'dark' || item.scheme === 'light')
            && typeof item.label === 'string' && item.label.trim() && item.label.length <= 64
            && typeof item.background === 'string' && hex.test(item.background)
            && typeof item.foreground === 'string' && hex.test(item.foreground)
            && typeof item.accent === 'string' && hex.test(item.accent)) {
            local = [item.scheme, 'custom', item.background];
            break;
          }
        }
      }
    }
  } catch (e) {
    name = null;
  }
  if (name === 'light' || name === 'classic-light') name = 'nerve-light';
  // A stored Night moves to Workbench Night once, when it became the default
  if (name === 'nerve-dark' && !moved) name = fallback;
  var theme = local || (Object.prototype.hasOwnProperty.call(themes, name) ? themes[name] : themes[fallback]);
  var root = document.documentElement;
  root.setAttribute('data-theme', theme[0]);
  root.setAttribute('data-world', theme[1]);
  root.style.colorScheme = theme[0];
  root.style.setProperty('--color-background', theme[2]);
  root.style.setProperty('--background', theme[2]);
  // The browser and installed-app bar takes the same ground as the top bar
  var bar = document.querySelector('meta[name="theme-color"]');
  if (bar) bar.setAttribute('content', theme[2]);
})();
