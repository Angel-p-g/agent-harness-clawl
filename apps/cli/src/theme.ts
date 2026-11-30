/** TUI color tokens and ANSI styling. @module */
import type { EditorTheme, MarkdownTheme, SelectListTheme } from '@earendil-works/pi-tui'
import { highlight, supportsLanguage, type HighlightOptions, type Theme as HighlightTheme } from 'cli-highlight'

/** Terminal color capability. */
export type ColorLevel = 'none' | '16' | '256' | 'truecolor'

interface Color { readonly hex: string; readonly c256: number; readonly c16: number }

const TOKENS = {
  surface: { hex: '#262626', c256: 235, c16: 40 },
  text: { hex: '#FAFAFA', c256: 231, c16: 97 },
  secondary: { hex: '#C7C7C7', c256: 251, c16: 37 },
  muted: { hex: '#8C8C8C', c256: 245, c16: 90 },
  faint: { hex: '#626262', c256: 241, c16: 90 },
  accent: { hex: '#22B6B6', c256: 37, c16: 96 },
  user: { hex: '#5AD1E0', c256: 45, c16: 96 },
  answer: { hex: '#8FE3A2', c256: 114, c16: 92 },
  success: { hex: '#7FD8A6', c256: 115, c16: 92 },
  warning: { hex: '#E5C07B', c256: 180, c16: 93 },
  error: { hex: '#F07167', c256: 203, c16: 91 },
} satisfies Record<string, Color>

/** Vivid violet-to-orchid stops for the DSH wordmark. */
const LOGO_GRADIENT = [
  { hex: '#6D28D9', c256: 92, c16: 35 },
  { hex: '#8B5CF6', c256: 99, c16: 35 },
  { hex: '#C084FC', c256: 141, c16: 35 },
  { hex: '#E879F9', c256: 213, c16: 95 },
  { hex: '#F0ABFC', c256: 219, c16: 95 },
] satisfies readonly Color[]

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
  /** User input and messages: cyan. */
  user(value: string): string
  /** Assistant answer: green. */
  answer(value: string): string
  success(value: string): string
  warning(value: string): string
  error(value: string): string
  /** Inline code: text on the surface background. */
  code(value: string): string
  /** Code block body: secondary text on the surface background. */
  codeBlock(value: string): string
  /** Highlighted code line: keeps the surface background across nested resets. */
  codeLine(value: string): string
  /** Link text: accent plus underline. */
  link(value: string): string
  /** DSH wordmark: violet-to-orchid gradient across columns and rows. */
  logo(value: string, row: number, rows: number): string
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
  const codeStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.text)}${value}\x1b[0m`
    : (value: string) => value
  const codeBlockStyle = enabled
    ? (value: string) => `${bg(TOKENS.surface)}${fg(TOKENS.secondary)}${value}\x1b[0m`
    : (value: string) => value
  const codeLineStyle = enabled
    ? (value: string) => {
        const prefix = `${bg(TOKENS.surface)}${fg(TOKENS.secondary)}`
        return `${prefix}${value.split('\x1b[0m').join(`\x1b[0m${prefix}`)}\x1b[0m`
      }
    : (value: string) => value
  const linkStyle = enabled
    ? (value: string) => `${fg(TOKENS.accent)}\x1b[4m${value}\x1b[24m\x1b[0m`
    : (value: string) => value
  const logoStyle = (value: string, row: number, rows: number): string => {
    if (!enabled) return value
    const chars = Array.from(value)
    const rowPosition = rows <= 1 ? 0 : Math.min(1, row / (rows - 1))
    const painted = chars.map((char, index) => {
      const columnPosition = chars.length <= 1 ? 0 : index / (chars.length - 1)
      const position = Math.min(1, rowPosition * 0.65 + columnPosition * 0.35)
      return `${fg(gradientColor(LOGO_GRADIENT, position))}${char}`
    }).join('')
    return `${painted}\x1b[0m`
  }
  return {
    level,
    enabled,
    text: style(TOKENS.text),
    secondary: style(TOKENS.secondary),
    muted: style(TOKENS.muted),
    faint: style(TOKENS.faint),
    accent: style(TOKENS.accent),
    user: style(TOKENS.user),
    answer: style(TOKENS.answer),
    success: style(TOKENS.success),
    warning: style(TOKENS.warning),
    error: style(TOKENS.error),
    code: codeStyle,
    codeBlock: codeBlockStyle,
    codeLine: codeLineStyle,
    link: linkStyle,
    logo: logoStyle,
  }
}

/** Interpolate a palette color between adjacent gradient stops. */
function gradientColor(stops: readonly Color[], position: number): Color {
  const scaled = Math.max(0, Math.min(1, position)) * (stops.length - 1)
  const index = Math.min(stops.length - 2, Math.floor(scaled))
  const start = stops[index]!
  const end = stops[index + 1]!
  const mix = scaled - index
  const [r1, g1, b1] = hexToRgb(start.hex)
  const [r2, g2, b2] = hexToRgb(end.hex)
  const channel = (from: number, to: number): string => Math.round(from + (to - from) * mix).toString(16).padStart(2, '0')
  return {
    hex: `#${channel(r1, r2)}${channel(g1, g2)}${channel(b1, b2)}`,
    c256: mix < 0.5 ? start.c256 : end.c256,
    c16: mix < 0.5 ? start.c16 : end.c16,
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
    heading: value => palette.answer(bold(value)),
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
    highlightCode: (code, lang) => highlightCode(code, lang, palette),
  }
}

/** Syntax-highlighted code lines; falls back to plain lines when color is off. */
function highlightCode(code: string, lang: string | undefined, palette: Palette): string[] {
  const source = code.replace(/\n$/u, '')
  if (!palette.enabled) return source.split('\n')
  const options: HighlightOptions = {
    ignoreIllegals: true,
    theme: highlightTheme(palette),
    ...lang !== undefined && supportsLanguage(lang) ? { language: lang } : {},
  }
  try {
    return highlight(source, options).split('\n').map(line => palette.codeLine(line))
  } catch {
    return source.split('\n').map(line => palette.codeLine(line))
  }
}

function highlightTheme(palette: Palette): HighlightTheme {
  return {
    keyword: palette.accent,
    built_in: palette.user,
    type: palette.user,
    literal: palette.warning,
    number: palette.warning,
    regexp: palette.error,
    string: palette.success,
    subst: palette.answer,
    symbol: palette.answer,
    class: palette.text,
    function: palette.text,
    title: palette.text,
    params: palette.secondary,
    comment: palette.faint,
    doctag: palette.muted,
    meta: palette.muted,
    'meta-keyword': palette.accent,
    'meta-string': palette.success,
    section: palette.text,
    tag: palette.accent,
    name: palette.accent,
    'builtin-name': palette.user,
    attr: palette.user,
    attribute: palette.user,
    variable: palette.secondary,
    bullet: palette.muted,
    code: palette.codeBlock,
    emphasis: palette.secondary,
    strong: palette.text,
    formula: palette.accent,
    link: palette.link,
    quote: palette.secondary,
    'selector-tag': palette.accent,
    'selector-id': palette.accent,
    'selector-class': palette.accent,
    'selector-attr': palette.user,
    'selector-pseudo': palette.user,
    'template-tag': palette.accent,
    'template-variable': palette.user,
    addition: palette.success,
    deletion: palette.error,
    default: palette.text,
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}
