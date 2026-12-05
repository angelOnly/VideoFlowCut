const repositoryOnlySkills = new Set(["dev-mode", "verify-videoflowcut"]);

/** Codex 在仓库发现开发 Skill，VideoFlowCut 插件只发行制作 Skill。 */
export function isPublishedSkillEntry(name) {
  return !repositoryOnlySkills.has(name);
}
