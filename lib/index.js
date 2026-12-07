// 鱼鱼市场 · 宿主半。只占一个 entry，不做业务：索引由宿主 plugin-market 提供，
// 页面在浏览器半（./client）。与 ds-bot 同形态（index.js = host 半，client.js = 浏览器半）。
export const name = 'yuyu-market-ui'

export function apply() {
  // 没有宿主侧动作：不轮询、不预取、不改别人的配置。
}
