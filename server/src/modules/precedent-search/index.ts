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
export {
  copyProjectPrecedent,
  PrecedentCopyError,
  type PrecedentCopyCharter,
  type PrecedentCopyErrorCode,
  type PrecedentCopyInput,
  type PrecedentCopyPlan,
  type PrecedentCopyPorts,
  type PrecedentCopyProject,
  type PrecedentCopyResult,
} from './application/copy-project-precedent'
