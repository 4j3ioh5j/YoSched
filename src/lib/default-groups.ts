import { PERMISSION_KEYS } from "./permission-catalog";

// The four built-in groups every schedule starts with: the seed gives them to the first schedule and
// card #612 S3b gives them to each new one, from this one list. Admin and Super User take the whole
// permission catalog (so they never drift from the API validator or the editor UI, see CR #578).
export type DefaultGroup = { name: string; permissions: string[]; level: number; isSystem: boolean; permissionsLocked: boolean };

export function defaultGroups(): DefaultGroup[] {
  return [
    { name: "Admin", permissions: [...PERMISSION_KEYS], level: 3, isSystem: true, permissionsLocked: true },
    { name: "Super User", permissions: [...PERMISSION_KEYS], level: 2, isSystem: true, permissionsLocked: true },
    { name: "Scheduler", permissions: ["schedule:view", "schedule:edit", "schedule:auto", "requests:view", "staff:view", "staff:edit", "statistics:view", "statistics:manage", "settings:view", "settings:edit", "manual:view"], level: 1, isSystem: true, permissionsLocked: false },
    { name: "Staff", permissions: ["schedule:view", "requests:self", "statistics:view", "settings:view"], level: 0, isSystem: true, permissionsLocked: false },
  ];
}
