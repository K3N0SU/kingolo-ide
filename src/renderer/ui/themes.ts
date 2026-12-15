import * as monaco from 'monaco-editor';
import type { ThemeName } from '../../shared/types';
import './themes.css';

export type { ThemeName };

export const THEMES: Array<{ id: ThemeName; label: string; description: string; swatch: string[] }> = [
  { id: 'midnight', label: 'Midnight', description: 'The default dark theme with blue accents.', swatch: ['#0a0d13', '#10141c', '#1a2030', '#7aa2ff', '#d5dbe7'] },
  { id: 'glass', label: 'Glass', description: 'Translucent panels over a deep blue and violet backdrop.', swatch: ['#141236', '#24205a', '#3a2f7a', '#8fa8ff', '#e6e9f5'] },
  { id: 'daylight', label: 'Daylight', description: 'Light backgrounds and dark text for bright rooms.', swatch: ['#e9ecf2', '#f3f5f9', '#ffffff', '#2f6fe4', '#1d2330'] },
  { id: 'contrast', label: 'High contrast', description: 'Black surfaces, bright text and strong focus outlines.', swatch: ['#000000', '#000000', '#0a0a0a', '#ffd60a', '#ffffff'] },
];

const midnightColors: Record<string, string> = {
  'editor.background': '#10141c',
  'editor.foreground': '#d5dbe7',
  'editorLineNumber.foreground': '#3a4356',
  'editorLineNumber.activeForeground': '#8a93a6',
  'editor.lineHighlightBackground': '#161b25',
  'editor.lineHighlightBorder': '#00000000',
  'editor.selectionBackground': '#2b3a5a',
  'editorCursor.foreground': '#7aa2ff',
  'editorIndentGuide.background1': '#1c2230',
  'editorWhitespace.foreground': '#262d3b',
  'editorGutter.background': '#10141c',
  'scrollbarSlider.background': '#2a314080',
  'editorWidget.background': '#151a24',
  'editorWidget.border': '#232a38',
  'diffEditor.insertedTextBackground': '#5fd38d22',
  'diffEditor.removedTextBackground': '#f7768e22',
  'diffEditor.insertedLineBackground': '#5fd38d12',
  'diffEditor.removedLineBackground': '#f7768e12',
};

const darkRules: monaco.editor.ITokenThemeRule[] = [
  { token: 'comment', foreground: '5c6880', fontStyle: 'italic' },
  { token: 'keyword', foreground: 'c792ea' },
  { token: 'string', foreground: 'a5d6a7' },
  { token: 'number', foreground: 'f7a26b' },
  { token: 'type', foreground: '7fdbca' },
  { token: 'identifier', foreground: 'd5dbe7' },
  { token: 'delimiter', foreground: '8a93a6' },
];

let defined = false;

function defineThemes(): void {
  if (defined) return;
  defined = true;
  monaco.editor.defineTheme('kingolo-midnight', { base: 'vs-dark', inherit: true, rules: darkRules, colors: midnightColors });
  monaco.editor.defineTheme('kingolo-glass', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '7480a8', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'd1a6ff' },
      { token: 'string', foreground: 'b4e6b8' },
      { token: 'number', foreground: 'ffb38a' },
      { token: 'type', foreground: '8be8da' },
      { token: 'identifier', foreground: 'e6e9f5' },
      { token: 'delimiter', foreground: '9aa3c4' },
    ],
    colors: {
      'editor.background': '#0b0f1acc',
      'editor.foreground': '#e6e9f5',
      'editorLineNumber.foreground': '#4c5580',
      'editorLineNumber.activeForeground': '#a3abc6',
      'editor.lineHighlightBackground': '#ffffff0a',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#5a6cff55',
      'editor.inactiveSelectionBackground': '#5a6cff2e',
      'editorCursor.foreground': '#a9bcff',
      'editorIndentGuide.background1': '#ffffff12',
      'editorWhitespace.foreground': '#ffffff1a',
      'editorGutter.background': '#00000000',
      'minimap.background': '#0b0f1a66',
      'scrollbarSlider.background': '#ffffff1c',
      'scrollbarSlider.hoverBackground': '#ffffff2e',
      'editorWidget.background': '#161a3aee',
      'editorWidget.border': '#ffffff1f',
      'editorSuggestWidget.background': '#161a3aee',
      'editorHoverWidget.background': '#161a3aee',
      'diffEditor.insertedTextBackground': '#5fd38d26',
      'diffEditor.removedTextBackground': '#f7768e26',
      'diffEditor.insertedLineBackground': '#5fd38d14',
      'diffEditor.removedLineBackground': '#f7768e14',
    },
  });
  monaco.editor.defineTheme('kingolo-daylight', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '7a8499', fontStyle: 'italic' },
      { token: 'keyword', foreground: '8b2fc9' },
      { token: 'string', foreground: '2e7d32' },
      { token: 'number', foreground: 'c2541b' },
      { token: 'type', foreground: '0f7f74' },
      { token: 'identifier', foreground: '1d2330' },
      { token: 'delimiter', foreground: '5a6478' },
    ],
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#1d2330',
      'editorLineNumber.foreground': '#b3bac7',
      'editorLineNumber.activeForeground': '#4a5468',
      'editor.lineHighlightBackground': '#f2f5fa',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#c7d9fb',
      'editorCursor.foreground': '#2f6fe4',
      'editorIndentGuide.background1': '#e6e9ef',
      'editorWhitespace.foreground': '#d5dae3',
      'editorGutter.background': '#ffffff',
      'scrollbarSlider.background': '#9aa3b555',
      'editorWidget.background': '#f6f8fb',
      'editorWidget.border': '#d5dbe5',
      'diffEditor.insertedTextBackground': '#1f9d5526',
      'diffEditor.removedTextBackground': '#d43d5a22',
      'diffEditor.insertedLineBackground': '#1f9d5512',
      'diffEditor.removedLineBackground': '#d43d5a10',
    },
  });
  monaco.editor.defineTheme('kingolo-contrast', {
    base: 'hc-black',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '9fe870', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'ff9cf5' },
      { token: 'string', foreground: 'ffd866' },
      { token: 'number', foreground: 'ffb06b' },
      { token: 'type', foreground: '5ff0ff' },
      { token: 'identifier', foreground: 'ffffff' },
      { token: 'delimiter', foreground: 'e0e0e0' },
    ],
    colors: {
      'editor.background': '#000000',
      'editor.foreground': '#ffffff',
      'editorLineNumber.foreground': '#a7b0bf',
      'editorLineNumber.activeForeground': '#ffffff',
      'editorCursor.foreground': '#ffd60a',
      'editor.selectionBackground': '#264f78',
      'contrastBorder': '#6b7280',
      'contrastActiveBorder': '#ffd60a',
      'focusBorder': '#ffd60a',
    },
  });
}

export function applyTheme(name: ThemeName, uiScale?: number): void {
  const theme = THEMES.some((t) => t.id === name) ? name : 'midnight';
  defineThemes();
  document.body.dataset.theme = theme;
  const root = document.documentElement;
  root.style.colorScheme = theme === 'daylight' ? 'light' : 'dark';
  if (uiScale !== undefined && Number.isFinite(uiScale)) {
    const zoom = Math.min(150, Math.max(80, uiScale)) / 100;
    root.style.setProperty('--ui-scale', String(zoom));
    root.style.setProperty('--ui-zoom', String(zoom));
    root.style.zoom = zoom === 1 ? '' : String(zoom);
  }
  monaco.editor.setTheme(`kingolo-${theme}`);
}

const ANSI_DARK = {
  black: '#1b2130',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2ff',
  magenta: '#c792ea',
  cyan: '#7fdbca',
  white: '#c9d1e0',
  brightBlack: '#4b5468',
  brightRed: '#ff95a8',
  brightGreen: '#b5e08a',
  brightYellow: '#f0c98a',
  brightBlue: '#9ab8ff',
  brightMagenta: '#d7aef0',
  brightCyan: '#a3e7da',
  brightWhite: '#ffffff',
};

export function terminalTheme(name: ThemeName): Record<string, string> {
  switch (name) {
    case 'glass':
      return {
        ...ANSI_DARK,
        background: '#00000000',
        foreground: '#e6e9f5',
        cursor: '#a9bcff',
        cursorAccent: '#0e1126',
        selectionBackground: '#5a6cff55',
        black: '#22264a',
        blue: '#8fa8ff',
        magenta: '#d1a6ff',
        brightBlack: '#6d7699',
      };
    case 'daylight':
      return {
        background: '#f3f5f9',
        foreground: '#1d2330',
        cursor: '#2f6fe4',
        cursorAccent: '#f3f5f9',
        selectionBackground: '#c7d9fb',
        black: '#1d2330',
        red: '#c0304d',
        green: '#1f8a4c',
        yellow: '#9a6a00',
        blue: '#2f63c8',
        magenta: '#8b2fc9',
        cyan: '#0f7f74',
        white: '#5a6478',
        brightBlack: '#6b7489',
        brightRed: '#d43d5a',
        brightGreen: '#23a05a',
        brightYellow: '#b7791f',
        brightBlue: '#2f6fe4',
        brightMagenta: '#9d4fe0',
        brightCyan: '#139488',
        brightWhite: '#2b3240',
      };
    case 'contrast':
      return {
        background: '#000000',
        foreground: '#ffffff',
        cursor: '#ffd60a',
        cursorAccent: '#000000',
        selectionBackground: '#264f78',
        black: '#000000',
        red: '#ff6b81',
        green: '#7dff9b',
        yellow: '#ffe14d',
        blue: '#6cb6ff',
        magenta: '#ff9cf5',
        cyan: '#5ff0ff',
        white: '#e6e6e6',
        brightBlack: '#a7b0bf',
        brightRed: '#ff8fa0',
        brightGreen: '#a3ffb8',
        brightYellow: '#fff07a',
        brightBlue: '#9ccdff',
        brightMagenta: '#ffc2f9',
        brightCyan: '#a0f7ff',
        brightWhite: '#ffffff',
      };
    default:
      return {
        ...ANSI_DARK,
        background: '#0b0e14',
        foreground: '#c9d1e0',
        cursor: '#7aa2ff',
        cursorAccent: '#0b0e14',
        selectionBackground: '#2b3a5a',
      };
  }
}
