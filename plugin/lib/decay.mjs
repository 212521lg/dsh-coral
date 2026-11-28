// 时间衰减：幂律 + 下限。检索（retrieve.mjs）和压缩（compact.mjs）共用这一份。
//
// 目标：保留「30 天后权重减半」的直觉，但把长尾从指数改成幂律。
//
//   decay(age) = (1 + age / SCALE) ^ (-ALPHA)
//
// 取 SCALE = 30（天），则 age = 30 时底数为 2：
//
//   2 ^ (-ALPHA) = 0.5
//   => ALPHA = 1
//
// 所以：
//
//   decay(age) = (1 + age / 30) ^ -1 = 30 / (30 + age)
//
// SCALE 和 ALPHA 都是整数，没有浮点魔法数。
//
// 下限 0.2：时间衰减不该单独把老记忆压到接近 0。老段和新段争位置时，
// 老段仍保留一个最低可及性；0.2 足够低，强线索的新段仍然优先，
// 不是让老段反过来霸位。幂律本身的长尾也比指数厚：一年前的段还有
// 约 0.076 的相对权重（指数版只剩约 0.0002），再被下限托到 0.2。
export const SCALE_DAYS = 30
export const ALPHA = 1
export const DECAY_FLOOR = 0.2

/**
 * 年龄（天）→ 时间衰减系数，0.2..1。
 * @param {number} ageDays 已经按 Math.max(0, ...) 算过的天数；负数也兜一下。
 */
export function decayOf(ageDays) {
  // 这台机器的跨量级比较不可靠：一律用差值判断，不写 ageDays < 0。
  const age = (ageDays - 0) < 0 ? 0 : ageDays
  const raw = Math.pow(1 + age / SCALE_DAYS, -ALPHA)
  return (raw - DECAY_FLOOR) < 0 ? DECAY_FLOOR : raw
}
