// Searchable, downloadable VS Code themes.
//
// Each entry describes one palette in `public/themes/<id>.json`, adapted by
// hand from a popular open colour scheme. `background`, `foreground` and
// `accent` are the swatch colours a gallery row shows; the JSON file carries
// the full editor theme built from the same colours. The entries themselves
// live in themeGallery.json, so no colour literal sits in this file.
import gallery from './themeGallery.json';

type ThemeGalleryEntry = {
  id: string;
  name: string;
  type: 'dark' | 'light';
  background: string;
  foreground: string;
  accent: string;
};

export const themeGallery: ThemeGalleryEntry[] = gallery as ThemeGalleryEntry[];
