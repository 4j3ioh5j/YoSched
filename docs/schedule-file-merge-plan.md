# Two-way merge of the schedule with an Excel or CSV file (card #611)

## What the owner asked for

- Merge the YoSched schedule both ways with an outside Excel or CSV file.
- The file usually comes from our own Excel export (or the human scheduler's copy of it). It lives in SharePoint, people edit it there, and it is copied to a local file. The same file comes back again and again.
- Its columns may be in a slightly different order. Each month has exactly one row per date and one column per staff member, plus our special columns. Anything else is flagged.
- The user picks the date range. Defaults live in Settings. Nothing that should be a user setting is hard-coded.
- Every difference and conflict is shown, and the user approves the merge in either direction.
- Blank file cells are ignored on import. On export, they may be filled with YoSched's value.
- Special columns that accept input (the dedicated shift columns, such as CARD and ICU) can be merged, following how they work in the grid. Count and list columns are worked out from the schedule, so they are only compared, never imported.
- A hard-rule break is a warning, and the user may approve it anyway.
- The file side writes a new file and never overwrites the original. Whether that file uses YoSched's own export format or the original file's layout is a Setting. The default is YoSched's format (the owner, 11-30, changing an earlier answer).
- Staff who have no column of their own in the file: entries for them in a column that accepts input in YoSched (the dedicated shift columns, such as CARD and ICU) merge as usual. Differences shown only through a column that does not accept input (list and count columns) are flagged for now, never merged (the owner, 11-30).
- YoSched is the source of truth: the file written after a merge holds exactly what YoSched holds once the merge is applied (the owner, 11-30).
- The merge can be undone.

## How it works for the user

1. **Upload and range.** Open Schedule › Merge with a file. Choose an .xlsx or .csv file and a date range. The range starts at the Settings default, such as this month, next month or the next pay period.
2. **Read and match.** YoSched finds each month's sheet, header row and date column, and matches each header to a staff member, a dedicated shift column, a count column or a list column. A layout it has seen before is matched from the saved mapping. It flags:
   - headers it can't match, which you can assign or ignore;
   - staff with no column;
   - shift codes it doesn't know;
   - missing or extra date rows, and duplicate dates;
   - cells it can't read.
3. **Review.** One row per staff member per day where the two sides differ, with YoSched's value beside the file's value and a class:
   - changed only in YoSched;
   - changed only in the file;
   - changed on both sides (a conflict);
   - first sync (no record yet, so the direction is unknown).

   Each row's pick is YoSched, file or skip. The default pick for each class is a Setting. You can pick by staff member, by day or all at once. The warnings are the same ones a manual edit shows: locked cell, approved request, not eligible, hard rule broken, day cap. Each warning names the rule, and you can still approve.
4. **Apply.**
   - **Into YoSched:** one save for every cell picked from the file.
   - **Into the file:** a new file holding the resolved schedule for the range, read back from YoSched after the merge is applied, so the file always matches YoSched. The Setting picks its format:
     - **YoSched's format** (default): the same layout as the year export, from the same code (one sheet per month, title, header, one row per day, footer, pay-period strip), filled with the resolved values. A .csv input gives a .csv in YoSched's column order.
     - **Original format:** the uploaded workbook edited in place, so its column order, styles, widths, merged cells and extra sheets stay. Cells picked from YoSched are written in, and blank cells are filled from YoSched when the Setting says so. A .csv keeps its columns, order, delimiter, encoding and line endings.

   Both directions can run from the same review.
5. **History and Undo.** Each merge is listed with who ran it, when, the file name, the range and the counts. Undo puts back exactly the cells that merge changed in YoSched. A cell edited since then is not overwritten: it is listed, and you decide. The file side needs no undo, because the original file is never changed.

## Settings (new "File merge" section)

- **Default date range:** this month, next month, next pay period, or a custom number of days. Stored as a rule, not as dates.
- **Default pick for each class:** only YoSched, only the file, conflict, first sync. Each can be ask, YoSched or file.
- **Blank cells on export:** fill from YoSched, or leave blank.
- **Staff header match:** initials or name. Extra header aliases per staff member are kept with the staff member.
- **Date reading:** the accepted date formats, defaulting to the export's own date format Setting, and whether a separate day column is expected.
- **Sheet matching:** a pattern for month sheet names, defaulting to the export's own sheet names.
- **Saved layouts:** the column mapping per file layout, which can be edited and deleted.
- **Output format:** YoSched's format (default) or the original file's format.
- **New file name pattern:** for example "{original} merged {date}".
- **CSV reading per layout:** encoding and delimiter overrides (auto-detected by default).
- **Retention:** how long merge history and generated files are kept.
- **Warning strictness:** warn (the owner's choice), with the option to block hard-rule breaks.
- **Who may merge:** the permission it needs, by default the same as editing the schedule.

## Data (additive migrations only; rollback is code-only)

- `MergeLayout`: a saved column mapping (name, header signature, column → target).
- `MergeBaseline`: per file identity and per (staff, date), the last agreed value. A file identity is a name the user gives once, for example "MD schedule (SharePoint)". This is what lets YoSched tell a one-sided change from a conflict.
- `MergeRun`: who, when, file name, file hash, range, direction, counts, and an undone flag.
- `MergeRunCell`: per changed YoSched cell, before and after (shift, locked, source, notes, updatedAt), for Undo.
- Assignments written by a merge get `source = "imported"`, which is already a known value, so older code reads them correctly.

## Correctness rules (from past review lessons)

- **Fresh state:** the diff is computed on the server from the live grid. Apply sends the diff's per-cell `updatedAt` it was shown. Any cell that changed since is refused, and the review reloads. Nothing is ever silently overwritten.
- **Same path as every other writer:** a merge goes through the same guards and locks as every other assignment writer:
  - the per-date day-cap advisory locks, taken in date order;
  - the backup and restore request fence;
  - the same checks a manual edit runs, for warnings;
  - required followers, so a placed shift that needs a follower is shown with that follower or warned.

  Each assign site is checked against the lessons on policy at every placement path and hard rules at every assign site.
- **Dedicated columns:** a CARD or ICU cell lists initials. It is turned into "these staff work CARD that day", using the same resolver as typed entry. If the staff member's own column disagrees, it is flagged as a conflict inside the file. List columns and count columns are compared but never imported.
- **Version first:** before apply, a schedule version is saved for each affected month, the same as a restore does. Undo uses the run's before and after records and checks each cell, then verifies the result.
- **New dialog:** it joins the grid's key guards (modalOpen) so typing in it doesn't edit the grid.
- **Limits:** the file size, row count and sheet count are capped before parsing, and the caps are Settings. The parser runs on the server. The upload is checked for login and permission before the body is read.
- **File writing:** in YoSched's format, the file comes from the year export's own builder and writer, given the resolved values. In the original format, the uploaded .xlsx is edited in place with exceljs, and a .csv keeps its columns, order, delimiter, encoding and line endings. Count and list cells are literal numbers and text, so both formats work them out again from the resolved schedule, and each dedicated column agrees with the staff columns. A workbook feature the writer can't keep (formulas in schedule cells, protected sheets, macros) is refused with a message rather than quietly changed. The size and cell caps apply while decoding, to the unzipped size, not only to the upload's bytes.

## Rules added after the plan review (code-review, 11-30)

- **Baseline (the last agreed value).** Each cell is compared three ways: YoSched now, the file now, and the last agreed value.
  - Same on both sides → nothing to do.
  - Only YoSched moved from the agreed value → "changed only in YoSched".
  - Only the file moved → "changed only in the file".
  - Both moved to different values → conflict.
  - No agreed value yet → first sync.

  After a run, the agreed value moves forward for every cell that ends up the same on both sides, unchanged equal cells included. Skipped, missing, unreadable and out-of-range cells keep their old agreed value.

  A downloaded file doesn't prove SharePoint was updated. Cells that only the new file carries are kept as "sent, not confirmed" until that file (or a later copy of it) is uploaded again, or the user marks it as saved to SharePoint. Until then, the file side's agreed value stays where it was.
- **Write set.** Apply writes the whole resolved batch in one transaction. That includes follower cells a placed shift brings with it, even outside the chosen range. It locks every affected date in date order, checks each cell's CAS under those locks, and saves the month versions and the history in the same transaction.

  Apply and Undo both call the request-approval sync after commit. The request changes they return go through the visibility filter, as every other writer does.
- **Undo record.** Each cell's journal holds the full before and after, including:
  - "no row" when there was none;
  - shift, lock, source and notes;
  - `autoMonth` and `autoShiftTypeId`;
  - updatedBy and updatedAt.

  Follower cells the merge caused are journaled too. Undo checks each cell against the recorded after-state, writes fresh timestamps, and records the run as fully or partly undone, with the cells it left alone.
- **Guards.** Some things always block and can't be approved past:
  - locked cells, unless the user unlocks them first;
  - missing permission;
  - a stale CAS;
  - the backup fence.

  The owner's warn-and-approve choice covers the scheduling-rule warnings (hard rules, requests, eligibility, caps). The "who may merge" Setting can only narrow who may merge. It can never let someone who can edit Settings, but not the schedule, write the schedule.
- **Repeated dates across sheets.** A month sheet can carry the first day of the next month, the weekend's second day (card 462). If two copies of a date agree, they count once. If they differ, they're flagged as a conflict inside the file.
- **Ambiguous input.** A header that matches two staff, or a date the reader can't place for certain, is flagged and never guessed.
- **Staff with no column of their own** (a print rule hides them, or a list column holds their initials). Initials for them in a dedicated column (CARD, ICU) are explicit entries, because those columns accept input in YoSched, so they merge as for anyone else. Whatever the file says about them only through a column that does not accept input (a list column) is compared with YoSched, and any difference is flagged. It is shown on the review but is never merged (the owner, 11-30). The run also lists who had no column.

## Slices (each one tested first and reviewed separately)

1. A reader and matcher with no database: parse the file, match columns, list everything that's flagged.
2. A diff engine with no database: classes, blank-cell rule, dedicated-column expansion, the baseline.
3. Settings section, data tables and the saved layouts.
4. The review screen with warnings (read only, nothing written).
5. Apply into YoSched, plus history and Undo.
6. Writing the new file in either format, plus updating the baseline and the "sent, not confirmed" tracking.

## Settled points

- Merged cells reuse `source = "imported"` (the reviewer agreed).
- Staff with no column of their own: dedicated-column (CARD, ICU) entries merge; differences seen only through list columns are flagged, never merged (see above).
