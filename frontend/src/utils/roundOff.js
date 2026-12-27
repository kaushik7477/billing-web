/**
 * Nearest-rupee round-off utility (standard half-up rounding).
 * Fractional paise .00 to .49 -> round down (round_off <= 0)
 * Fractional paise .50 to .99 -> round up (round_off > 0)
 */
export function calculateRoundOff(netTotal, options = {}) {
  const { enabled = true, mode = 'NEAREST_RUPEE' } = options;
  const cleanNet = Math.round((parseFloat(netTotal) || 0) * 100) / 100;

  if (!enabled || mode === 'NONE') {
    return {
      net_total: cleanNet,
      round_off: 0,
      payable_total: cleanNet
    };
  }

  const payable_total = Math.floor(Number((cleanNet + 0.5).toFixed(6)));
  const round_off = Number((payable_total - cleanNet).toFixed(2));

  return {
    net_total: cleanNet,
    round_off,
    payable_total
  };
}

export function formatSignedRoundOff(val) {
  const num = Number((parseFloat(val) || 0).toFixed(2));
  if (num > 0) return `+${num.toFixed(2)}`;
  if (num < 0) return `-${Math.abs(num).toFixed(2)}`;
  return '0.00';
}
