// Card #613 slice 3a: a company frozen for its move to another server. Every write to its schedules' data and to
// its directory rows is refused with 423 and this sentence, until a server administrator unfreezes it (or, slice
// 3c, switches it). Kept apart from the modules that use it, so every route can map it without importing the
// work itself.

export type MoveTarget = { toName: string; toAddress: string };

export function movingSentence(m: MoveTarget): string {
  return `This company is moving to ${m.toName}. Changes are paused until the move is finished.`;
}

export class CompanyMovingError extends Error {
  readonly status = 423;
  constructor(readonly move: MoveTarget) { super(movingSentence(move)); this.name = "CompanyMovingError"; }
}

// Card #613 slice 3c: a switched company (its pages forward to the new server; API calls answer 410).
export { CompanyMovedError, movedSentence, type MovedTarget } from "../schedule-context";
