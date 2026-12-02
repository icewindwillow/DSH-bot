/**
 * 工作区名字的对外说法。
 *
 * access.mjs 里主人自己的那个工作区就叫 'owner'（成员不许叫这个名），
 * 它只是内部别名。回话、气泡、任务卡片上要换成一句人话，
 * 别让「工作区：owner」这种字样直接甩到脸上。
 */
const ALIASES = { owner: '主人默认工作区' };

export function workspaceDisplayName(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return '';
  return ALIASES[raw] ?? raw;
}
