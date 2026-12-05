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
