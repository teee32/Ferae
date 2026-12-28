import type { CatalogItem, Installation, PluginChoice } from './types.js';

export function toolsForTask(plugin: Installation): CatalogItem[] {
  const grants = plugin.permissions?.servers;
  return plugin.tools.filter(tool =>
    (!plugin.permissions || (grants && Object.hasOwn(grants, tool.server) && grants[tool.server]?.tools.includes(tool.name)))
    && (!plugin.server_status?.[tool.server] || plugin.server_status[tool.server] === 'ok'));
}

export function validSelection(choices: PluginChoice[], egress: number | string): boolean {
  return choices.every(item => item.skills.every(skill =>
    skill.arguments.length <= 16 && skill.arguments.every(arg => arg.length <= 500))
    && (!item.tools.length || (Number.isInteger(egress) && Number(egress) > 0 && Number(egress) <= 16777216
      && item.tools.every(tool => item.confirmed_origins.includes(tool.origin)))));
}

export function taskPlugins(choices: PluginChoice[]) {
  return choices.map(({ installation_id, skills, tools, confirmed_origins }) => ({
    installation_id, skills, ...(tools.length ? {
      tools: tools.map(({ server, name }) => ({ server, name })), confirmed_origins,
    } : {}),
  }));
}
