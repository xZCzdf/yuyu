// YUYU Bot (鱼鱼 Bot) · https://fan-geo.com · Reserved materials All Rights Reserved · See WARNING-AI.md & LICENSE
// The host entry's name and required services, kept apart from the host's modules so
// the entry DSH loads (plugin.js) can declare them without importing any of them.
export const name = 'yuyu-bot'
export const inject = ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection']
