// The one size limit of a dictation clip, shared by the Worker's dictate
// route (413 above it) and the shell (it stops recording on its own as the clip nears it). Import-free, so the shell can bundle it.
// 2 MB: what fits, measured, in DECISIONS C10.
export const MAX_DICTATION_BYTES = 2 * 1024 * 1024;
