/**
 * The clock the dashboard reads a snapshot at. The web demo is one fixed fictional snapshot, so it is read at the
 * moment it was made (its generatedAt): every visitor sees the same coherent state, and the stored forecast's words
 * ("may run out Fri 2 PM") stay ahead of its "now". Real data has no demo marker and reads at the real clock.
 * @param {{demo?: boolean, generatedAt?: string} | null | undefined} data
 * @param {number} real the real clock
 * @returns {number}
 */
export function snapshotNow(data, real = Date.now()) {
  if (data?.demo !== true) return real;
  const made = Date.parse(data.generatedAt ?? '');
  return Number.isFinite(made) ? made : real;
}
