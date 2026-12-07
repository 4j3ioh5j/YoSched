/** The first schedule's fixed id (the directory migration's seed row). Card #753 slice C: its tables move
 *  from schema public to s_<id>, so every special case is keyed on the storage (schemaName = 'public'), never
 *  on this id. Kept apart from server code so a client page can read it. */
export const FIRST_SCHEDULE_ID = "smain0000000000000000000";
