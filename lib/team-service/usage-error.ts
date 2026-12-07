/**
 * 团队用量服务的统一错误类型（`status` + `code` + `message`）。
 *
 * 单独成模块是为了打断 `usage.ts` ↔ `film-cost.ts` 的 ESM 循环依赖：
 * `usage.ts` 要 import `queryTeamFilmCost`，`film-cost.ts` 又要 throw 本错误。
 * 把错误类型下沉到这里后两边都只依赖本模块（叶子模块，不 import 任何内部模块）。
 *
 * `usage.ts` 仍然 re-export 本类型，既有 `import { TeamUsageError } from './usage.ts'`
 * 全部保持可用，且 `instanceof` 依旧成立（同一个类）。
 */
export class TeamUsageError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TeamUsageError';
    this.status = status;
    this.code = code;
  }
}
