/** Precedent search module public surface (ADR 0136). */
export { type PrecedentWorkItemSource } from './application/rank-precedents'
export { searchPrecedents } from './application/search-precedents'
export type { PrecedentSearchReader } from './application/ports/precedent-search-reader'
export { readProjectPrecedent } from './application/read-project-precedent'
export type {
  PartialRead,
  PrecedentProcedureWorkItem,
  ProjectPrecedentReader,
} from './application/ports/project-precedent-reader'
export type { ProcedureMemberSource, ProcedureUpdateSource } from './application/build-project-procedure'
