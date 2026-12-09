/** Precedent search module public surface (ADR 0136). */
export { type PrecedentWorkItemSource } from './application/rank-precedents'
export { searchPrecedents } from './application/search-precedents'
export type { PrecedentSearchReader } from './application/ports/precedent-search-reader'
export {
  buildProjectProcedure,
  type ProcedureDecisionSource,
  type ProcedureLinkSource,
  type ProcedureMemberSource,
  type ProcedureStumbleSource,
  type ProcedureUpdateSource,
  type ProcedureWorkItemSource,
} from './application/build-project-procedure'
