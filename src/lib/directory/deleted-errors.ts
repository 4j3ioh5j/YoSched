// Card #719 slice 2a: a deleted schedule or company (hidden, kept whole until a server administrator
// restores it). Every API answers 410 with the sentence; a page shows the deleted notice. Kept apart from
// the modules that use them, so every route can map them without importing the work itself.

export const SCHEDULE_DELETED = "This schedule was deleted.";
export const COMPANY_DELETED = "This company was deleted.";

export class ScheduleDeletedError extends Error {
  readonly status = 410;
  constructor(message = SCHEDULE_DELETED) { super(message); this.name = "ScheduleDeletedError"; }
}

export class CompanyDeletedError extends Error {
  readonly status = 410;
  constructor(message = COMPANY_DELETED) { super(message); this.name = "CompanyDeletedError"; }
}

// Card #719 slice 2b: a schedule or company erased for good (its data dropped; its row stays as a tombstone
// that keeps its addresses reserved). A subclass of the deleted errors, so every `instanceof
// ScheduleDeletedError` (CompanyDeletedError) that answers 410 keeps doing so; a page tells the two apart.

export const SCHEDULE_ERASED = "This schedule was erased for good. It can't be restored.";
export const COMPANY_ERASED = "This company was erased for good. It can't be restored.";
export const SCHEDULE_ALREADY_ERASED = "This schedule was already erased.";
export const COMPANY_ALREADY_ERASED = "This company was already erased.";

export class ScheduleErasedError extends ScheduleDeletedError {
  constructor(message = SCHEDULE_ERASED) { super(message); this.name = "ScheduleErasedError"; }
}

export class CompanyErasedError extends CompanyDeletedError {
  constructor(message = COMPANY_ERASED) { super(message); this.name = "CompanyErasedError"; }
}
