/**
 * Minimal config-schema projection surface (stub port).
 * @module @dsh-mini/settings
 */

/** Schema-derived plugin configuration forms. */
export interface SettingsForms {
  /** Configure the settings service for a fiber; returns a disposer that removes the presentation. */
  configure(options: { auto?: boolean }, fiber?: unknown): () => void
}

declare module '@dsh-mini/cordis' {
  interface Context {
    /** Schema-derived plugin configuration forms. */
    settings: SettingsForms
  }

  interface Events {
    'settings/document-updated'(ns: string, revision: number): void
  }
}
