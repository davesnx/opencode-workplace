# Workplace

Use `workplace_list` first. It returns the absolute Workplace root in the main
checkout, plans with linked tasks, project notes, and warnings. The configured
directory is `{{directory}}`. Use that same root from every Git worktree.
Stop on errors. Read `AGENTS.md` there if present. If local rules conflict
with the file layout or status source below, flag the conflict before writing.

Pass a returned project-relative `path` to `workplace_open` to read a document.
Run `workplace_check` to find unreadable files, broken task links and missing task statuses.
These tools are read-only. Use normal file tools for requested changes.
Read the original Markdown before editing. The viewer strips metadata.

When creating or changing a plan, task or project note, add `sessionId: <id>`
to that file's header in the same edit. Use the current `sessionId` returned
by `workplace_list`. Keep earlier IDs on separate lines. Skip the line if
this session is already recorded. Leave files you only read untouched.

## Plans and tasks

- Create a planning document only on request. Keep the same file as scope
  changes. Use `plans/<slug>.md` for new plans. Every `.md` or `.markdown`
  file directly in `plans/` appears in the plans list, including briefs and specs.
- Put `Status: Todo`, `Status: In Progress`, `Status: Blocked` or `Status: Done`
  below the title. Plans default to Todo when the status is missing or `Unset`.
  Always specify a task status. Update it when the state changes.
- When a pull request implements a plan, link it below the plan title using
  its title or a short description as the label:
  `PR: [Restore scroll position](https://github.com/owner/repo/pull/123)`. Use one line
  per PR. Keep existing links and skip duplicates. Omit the field until a
  PR exists.
- Give each local task one existing parent plan. Ask before creating a
  missing plan. Use `tasks/<NN>-<slug>.md` with the next available number
  after the highest existing task, including unlinked files.
- Start a task like this, replacing the example title and parent:

  ```md
  # Add keyboard navigation
  Plan: ../plans/navigation.md
  Status: Todo
  ```

- Include dependencies, acceptance criteria and how to verify the work.
  A task's status determines completion. Plan checkboxes track steps separately.
- Update every task link when renaming a plan. After edits, run
  `workplace_check` and reopen the affected plan to verify its tasks.

## Project notes

Keep shared notes directly in the Workplace root. Use `status.md` for a
project summary, `decisions.md` for decisions and reasons, and `glossary.md`
for domain terms. Preserve the project's existing formats.
