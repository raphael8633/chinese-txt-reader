/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Reading-list page linked at the bottom of the library; unset hides the link. */
  readonly VITE_READING_LIST_URL?: string
}
