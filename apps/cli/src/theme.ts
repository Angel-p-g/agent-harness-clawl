/** TUI color tokens and ANSI styling. @module */
import type { EditorTheme, MarkdownTheme, SelectListTheme } from '@earendil-works/pi-tui'

/** Terminal color capability. */
export type ColorLevel = 'none' | '16' | '256' | 'truecolor'

interface Color { readonly hex: string; readonly c256: number; readonly c16: number }

const TOKENS = {
  bg: { hex: '#000000', c256: 16, c16: 30 },
  surface: { hex: '#262626', c256: 235, c16: 40 },
  text: { hex: '#FAFAFA', c256: 231, c16: 97 },
  secondary: { hex: '#C7C7C7', c256: 251, c16: 37 },
  muted: { hex: '#8C8C8C', c256: 245, c16: 90 },
  faint: { hex: '#626262', c256: 241, c16: 90 },
  accent: { hex: '#22B6B6', c256: 37, c16: 96 },
  success: { hex: '#7FD8A6', c256: 115, c16: 92 },
  warning: { hex: '#E5C07B', c256: 180, c16: 93 },
  error: { hex: '#F07167', c256: 203, c16: 91 },
} satisfies Record<string, Color>

/** Resolve the color level from the environment and terminal. */
export function detectColorLevel(env: NodeJS.ProcessEnv = process.env, isTTY = process.stdout.isTTY === true): ColorLevel {
  if (env.NO_COLOR !== undefined || !isTTY) return 'none'
  if (env.COLORTERM !== undefined && /truecolor|24bit/i.test(env.COLORTERM)) return 'truecolor'
  if (env.TERM !== undefined && /256color/i.test(env.TERM)) return '256'
  return '16'
}

/** Style functions used by every renderer; no component writes raw color codes. */
export interface Palette {
  readonly level: ColorLevel
  readonly enabled: boolean
  text(value: string): string
  secondary(value: string): string
  muted(value: string): string
  faint(value: string): string
  accent(value: string): string
  success(value: string): string
  warning(value: string): string
  error(value: string): string
  /** User-message band: secondary text on the surface background. */
  band(value: string): string
  /** Band prompt glyph: muted text on the surface background. */
  bandMuted(value: string): string
  /** Inline code: text on the surface background. */
  code(value: string): string
  /** Code block body: secondary text on the surface background. */
  codeBlock(value: string): string
  /** Link text: accent plus underline. */
  link(value: string): string
}

/** Build the palette for one terminal. */
export function createPalette(level: ColorLevel = detectColorLevel()): Palette {
  const enabled = level !== 'none'
  const fg = (token: Color): string => {
    if (!enabled) return ''
    if (level === 'truecolor') {
      const [r, g, b] = hexToRgb(token.hex)
      return `\x1b[38;2;${r};${g};${b}m`
    }
    return level === '256' ? `\x1b[38;5;${token.c256}m` : `\x1b[${token.c16}m`
  }
  const bg = (token: Color): string => {
    if (!enabled) return ''
    if (level === 'truecolor') {
      const [r, g, b] = hexToRgb(token.hex)
      return `\x1b[48;2;${r};${g};${b}m`
    }
    return level === '256' ? `\x1b[48;5;${token.c256}m` : `\x1b[${token.c16 + 10}m`
  }
  const style = (token: Color) => enabled ? (value: string) => `${fg(token)}${value}\x1b[0m` : (value: string) => value
  const bandStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.secondary)}${value}\x1b[0m`
    : (value: string) => value
  const bandMutedStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.muted)}${value}\x1b[0m`
    : (value: string) => value
  const codeStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.text)}${value}\x1b[0m`
    : (value: string) => value
  const codeBlockStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.secondary)}${value}\x1b[0m`
    : (value: string) => value
  const linkStyle = enabled
    ? (value: string) => `${fg(TOKENS.accent)}\x1b[4m${value}\x1b[24m\x1b[0m`
    : (value: string) => value
  return {
    level,
    enabled,
    text: style(TOKENS.text),
    secondary: style(TOKENS.secondary),
    muted: style(TOKENS.muted),
    faint: style(TOKENS.faint),
    accent: style(TOKENS.accent),
    success: style(TOKENS.success),
    warning: style(TOKENS.warning),
    error: style(TOKENS.error),
    band: bandStyle,
    bandMuted: bandMutedStyle,
    code: codeStyle,
    codeBlock: codeBlockStyle,
    link: linkStyle,
  }
}

/** pi-tui editor colors; autocomplete is unused, but its theme is required. */
export function createEditorTheme(palette: Palette): EditorTheme {
  const selectList: SelectListTheme = {
    selectedPrefix: value => palette.accent(value),
    selectedText: value => palette.text(value),
    description: value => palette.muted(value),
    scrollInfo: value => palette.faint(value),
    noMatch: value => palette.faint(value),
  }
  return { borderColor: value => palette.faint(value), selectList }
}

/** Markdown element styles mapped onto the TUI palette. */
export function createMarkdownTheme(palette: Palette): MarkdownTheme {
  const bold = (value: string): string => `\x1b[1m${value}\x1b[22m`
  const italic = (value: string): string => `\x1b[3m${value}\x1b[23m`
  return {
    heading: value => palette.text(bold(value)),
    link: value => palette.link(value),
    linkUrl: value => palette.faint(value),
    code: value => palette.code(value),
    codeBlock: value => palette.codeBlock(value),
    codeBlockBorder: value => palette.faint(value),
    quote: value => palette.secondary(value),
    quoteBorder: value => palette.muted(value),
    hr: value => palette.faint(value),
    listBullet: value => palette.muted(value),
    bold,
    italic,
    strikethrough: value => `\x1b[9m${value}\x1b[29m`,
    underline: value => `\x1b[4m${value}\x1b[24m`,
    codeBlockIndent: '  ',
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}
