# Workplace

Use `workplace_list` first. It returns the absolute Workplace root in the main
checkout, plans with linked tasks, project notes, and warnings. The configured
directory is `{{directory}}`. Use that same root from every Git worktree.
Stop on errors. Read `AGENTS.md` there if present. If local rules conflict
with the file layout or status source below, flag the conflict before writing.

Pass a returned project-relative `path` to `workplace_open` to read a document.
Run `workplace_check` to find unreadable plans, tasks, notes and broken task links.
These tools are read-only. Use normal file tools for requested changes.
Read the original Markdown before editing. The viewer strips metadata.

## Plans and tasks

- Create a planning document only on request. Keep the same file as scope
  changes. Use `plans/<slug>_PLAN.md`, `plans/<slug>_BRIEF.md` or
  `plans/<slug>_SPEC.md`. Only `*_PLAN.md` appears in the plans list.
- When a pull request implements a plan, add its full GitHub URL below the
  plan title as `PR: https://github.com/owner/repo/pull/123`. Use one line
  per PR. Keep existing links and skip duplicates. Omit the field until a
  PR exists.
- Give each local task one existing parent plan. Ask before creating a
  missing plan. Use `tasks/<NN>-<slug>.md` with the next available number
  after the highest existing task, including unlinked files.
- Start a task like this, replacing the example title and parent:

  ```md
  # Add keyboard navigation
  Plan: ../plans/navigation_PLAN.md
  Status: Todo
  ```

- Include dependencies, acceptance criteria and how to verify the work.
  Use `Todo`, `In Progress`, `Blocked` or `Done` in `Status:`. A task's
  status determines completion. Plan checkboxes track steps separately.
- Update every task link when renaming a plan. After edits, run
  `workplace_check` and reopen the affected plan to verify its tasks.

## Project notes

Keep shared notes directly in the Workplace root. Use `status.md` for a
project summary, `decisions.md` for decisions and reasons, and `glossary.md`
for domain terms. Preserve the project's existing formats.
