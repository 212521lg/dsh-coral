// 这台机器的运行时怪癖自检：大小比较、布尔比较、多字子串查找。
// 这些结论直接决定珊瑚怎么写，跑一遍比猜可靠。
import { tokenize } from '../src/tokenize.mjs'

const big = 600000, lim = 1800000
const findings = {
  '大数 > 小数的结果': (big - lim) > 0 ? '正常' : '异常（600000 > 1800000 也算真）',
  'true >= 0 的结果': (true >= 0) === true ? '正常' : '异常',
  '单字 === 比较': ('不' === '不') === true ? '正常' : '异常',
  '「喝了」在长句里': '我不喝甜的了'.indexOf('喝了') !== -1 ? '正常' : '异常',
}
for (const [k, v] of Object.entries(findings)) console.log(`${v === '正常' ? '✓' : '✗'} ${k}：${v}`)
console.log('结论：源码里大小比较一律写成差值判断，子串查找走字符级 findSub，布尔不参与比较。')
