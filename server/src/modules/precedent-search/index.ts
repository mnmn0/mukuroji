/** Precedent search module public surface (ADR 0136). */
export {
  rankPrecedents,
  type PrecedentCandidate,
  type PrecedentWorkItemSource,
} from './application/rank-precedents'
export {
  buildProjectProcedure,
  type ProcedureDecisionSource,
  type ProcedureLinkSource,
  type ProcedureMemberSource,
  type ProcedureStumbleSource,
  type ProcedureUpdateSource,
  type ProcedureWorkItemSource,
} from './application/build-project-procedure'
