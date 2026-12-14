/** Minimal typings for the DOM implementation bundled with turndown. */
declare module '@mixmark-io/domino' {
  export function createDocument(html?: string, force?: boolean): Document
}
