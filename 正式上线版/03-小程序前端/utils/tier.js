/**
 * 见证档位展示名（与后端 rules.TIER_NAMES 对齐）
 * 主路径只给人话，不裸露 T0–T3。
 */
const TIER_NAMES = {
  T0: '独自打卡',
  T1: '轻见证',
  T2: '标准见证',
  T3: '强见证',
};

function tierNameOf(tier) {
  if (!tier) return TIER_NAMES.T0;
  if (TIER_NAMES[tier]) return TIER_NAMES[tier];
  /* 已是中文名则原样返回 */
  return String(tier);
}

module.exports = {
  TIER_NAMES: TIER_NAMES,
  tierNameOf: tierNameOf,
};
