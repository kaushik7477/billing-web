/**
 * Nearest-rupee round-off utility (standard half-up rounding).
 * Fractional paise .00 to .49 -> round down (round_off <= 0)
 * Fractional paise .50 to .99 -> round up (round_off > 0)
 */
function calculateRoundOff(netTotal, options = {}) {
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

module.exports = { calculateRoundOff };
