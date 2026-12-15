// Dictation clip limit shared by the Worker (413 above it) and the shell (auto-stop near the cap).
// Kept import-free so the shell bundle can import it. See docs/DECISIONS.md C10.
export const MAX_DICTATION_BYTES = 2 * 1024 * 1024;
