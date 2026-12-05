/**
 * `skills` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call, regionArg } from "./core";
import type { Region, SkillCopyReport, SkillImportResult, SkillListResponse, SkillToggleResult } from "../types";

// ---------------------------------------------------------------------------
// Skill 管理（cc-switch 式）：清单 + 启停 + 跨区搬迁 + 本地导入
// ---------------------------------------------------------------------------

/**
 * 列出该 region 用户级 skills 目录下的 skill 清单（**只读**）。
 *
 * ⚠️ 读的是**运行本应用那台机器**上的 `{data_dir}/skills`。webui 直连远程服务端时，
 * 那是**服务端**的目录（界面据此给出「机器来源」提示）。
 */
export function listSkills(region?: Region): Promise<SkillListResponse> {
  return call("list_skills", region ? { region } : undefined);
}

/**
 * 启停一个 skill —— 行级改写 `SKILL.md` frontmatter 的两个官方原生字段。
 *
 * 幂等：已是目标状态时后端直接返回 `changed: false`（不写盘、不备份）。
 */
export function setSkillEnabled(
  region: Region | undefined,
  dirName: string,
  enabled: boolean,
): Promise<SkillToggleResult> {
  return call("set_skill_enabled", { ...regionArg(region), dirName, enabled });
}

/**
 * 跨 region「合并补齐」搬迁：目标侧缺的补，同名冲突**保留目标侧**（绝不静默覆盖）。
 *
 * 天然幂等：重复执行不产生新内容。两个 region 都必须显式给出。
 */
export function copySkillsCross(
  sourceRegion: Region,
  targetRegion: Region,
): Promise<SkillCopyReport> {
  return call("copy_skills_cross", { sourceRegion, targetRegion });
}

/** 从**本地目录或 zip** 导入一个 skill（同名冲突保留目标侧）。 */
export function importSkill(
  region: Region | undefined,
  sourcePath: string,
): Promise<SkillImportResult> {
  return call("import_skill", { ...regionArg(region), sourcePath });
}

/** 在系统文件管理器中打开该 region 的 skills 目录（不存在时先创建）。 */
export function openSkillsDir(region?: Region): Promise<{ ok: boolean; region: string; dir: string }> {
  return call("open_skills_dir", region ? { region } : undefined);
}
