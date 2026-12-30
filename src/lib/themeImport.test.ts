import { describe, expect, it } from 'vitest';
import { importThemeFile } from './themeImport';

const file = (text: string) => ({ name: 'my-theme.json', size: text.length, text: async () => text }) as File;

describe('theme files as editors write them', () => {
  it('reads comments and trailing commas, and leaves both alone inside a string', async () => {
    const [theme] = await importThemeFile(file(`{
      // the name has a slash, a comma and a brace
      "name": "Night // day, }",
      /* colors
         of the editor */
      "colors": { "editor.background": "#101418", "editor.foreground": "#E0E4E8", "focusBorder": "#3366FF", },
    }`));
    expect(theme).toMatchObject({ label: 'Night // day, }', scheme: 'dark', foreground: '#E0E4E8', accent: '#3366FF' });
  });

  it('takes the button color when the focus border is transparent, then the text color', async () => {
    const colors = { 'editor.background': '#FFFFFF', 'editor.foreground': '#202428', focusBorder: '#00000000' };
    const [button] = await importThemeFile(file(JSON.stringify({ colors: { ...colors, 'button.background': '#0A7' } })));
    expect(button).toMatchObject({ label: 'my-theme', scheme: 'light', accent: '#00AA77' });
    const [plain] = await importThemeFile(file(JSON.stringify({ colors })));
    expect(plain.accent).toBe('#202428');
  });

  it('still refuses what is no theme', async () => {
    await expect(importThemeFile(file('{ "colors": '))).rejects.toThrow('not valid JSON');
    await expect(importThemeFile(file('{ "colors": { "editor.background": "red" } }'))).rejects.toThrow('opaque hex');
  });
});
