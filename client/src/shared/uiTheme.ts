export const UI_PALETTES = ['minimal', 'nature', 'warm', 'wedding'] as const;
export const UI_MATERIALS = ['glass', 'simple'] as const;
export const UI_MODES = ['system', 'light', 'dark'] as const;

export type UiPalette = typeof UI_PALETTES[number];
export type UiMaterial = typeof UI_MATERIALS[number];
export type UiMode = typeof UI_MODES[number];

export interface UiThemePrefs {
  palette: UiPalette;
  material: UiMaterial;
  mode: UiMode;
}

export const DEFAULT_UI_THEME: UiThemePrefs = {
  palette: 'nature',
  material: 'glass',
  mode: 'system',
};

export function normalizeUiTheme(value: unknown): UiThemePrefs {
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    palette: UI_PALETTES.includes(source.palette as UiPalette) ? source.palette as UiPalette : DEFAULT_UI_THEME.palette,
    material: UI_MATERIALS.includes(source.material as UiMaterial) ? source.material as UiMaterial : DEFAULT_UI_THEME.material,
    mode: UI_MODES.includes(source.mode as UiMode) ? source.mode as UiMode : DEFAULT_UI_THEME.mode,
  };
}
