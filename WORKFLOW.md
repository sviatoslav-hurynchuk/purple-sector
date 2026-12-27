# Development Workflow

How every change to this project is made, by a person or by an AI agent in any tool.
If a skill, plugin or tool default says otherwise, this file wins. The owner's direct request wins over both.

## 1. Pick the size

| Size | When | Before writing code |
|---|---|---|
| **S** | Copy, styles, configuration, a bug with a known cause | Say in one or two sentences what will change |
| **M** | A feature or fix within one area, a bug with an unknown cause | Short plan in the chat, approved by the owner |
| **L** | Several areas, a new page, architecture, data or cache changes, more than a day of work | Written spec and plan, both approved ([section 4](#4-large-tasks)) |

Between two sizes, take the larger one. If an S task turns out to be bigger, stop and say so.

A plan names the goal, the steps, the files, how each step will be checked, and what is left out.
Product questions go to the owner. Do not guess them and do not hide a guess in the code.

## 2. The steps

1. **Branch.** Update `main` and branch from it: `feat/…`, `fix/…`, `docs/…`, `ci/…`. One topic per branch.
2. **Plan** according to the size.
3. **Test first** ([section 3](#3-test-driven-development)).
4. **Run all checks** ([section 5](#5-checks)). Look at interface changes in a browser at 1440, 768 and 375 px, with a clean console.
5. **Show design work** to the owner before committing it. Follow the [design system](.agents/rules/ui-ux-design-system.md).
6. **Review the diff** before every commit.
   - Claude Code: `/code-review medium`. Use `high` for security, money, caching or data changes.
   - Other tools: a new session that did not write the code reviews `git diff`.
   - Check each finding against the code. Fix the real ones test-first, and say why the others were rejected.
   - If the fixes were large, review again.
7. **Commit** in [Conventional Commits](https://www.conventionalcommits.org) format, in English. A few meaningful commits, not one per step. No AI attribution lines (`Co-Authored-By`, "Generated with").
8. **Push** only after the owner agrees. Fixes for an open pull request go to the same branch.
9. **Pull request.** The owner opens and merges it. CI must be green. AI review comments are hints: verify them like any other finding.
10. **After the deploy** check the changed pages on the live site.

## 3. Test-driven development

Applies to all behaviour: logic, API routes, caching, data mapping, hooks.

1. **Red.** Write a test for the behaviour and see it fail for the expected reason. A test that passes at once proves nothing yet.
2. **Green.** Write the smallest code that passes.
3. **Refactor** while the tests stay green.

Rules:
- A bug fix starts with a test that reproduces the bug.
- Expected values come from an independent source: the requirement, official results, API documentation. Never copy them from the code's own output.
- Never weaken or delete an assertion to make a test pass. If the requirement changed, say so in the commit.
- Tests never call real external APIs. Use `packages/backend/test/helpers.ts` or stub `fetch`.
- Dates depend on a fixed clock, never on today.

Not needed for copy, styles and markup without logic. Those are checked in the browser. Move logic out of components into `lib/` so that it can be tested.

## 4. Large tasks

Use **one** of the two toolsets per task, never both. Superpowers is the default in Claude Code. Spec Kit fits when the work moves between different AI tools, because all its state is in files.

Start a large task in a new session, and give it the spec and plan files instead of retelling them.

### Option A: Superpowers

| Step | Skill | Result | Owner approves |
|---|---|---|---|
| 1. Agree on what to build | `superpowers:brainstorming` | `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` | **Spec** |
| 2. Split into tasks | `superpowers:writing-plans` | `docs/superpowers/plans/YYYY-MM-DD-<topic>.md` | **Plan** |
| 3. Build | `superpowers:subagent-driven-development` for independent tasks, otherwise `superpowers:executing-plans` | Code and tests | |
| 4. Finish | `superpowers:verification-before-completion`, then steps 4 to 10 of section 2 | Pull request | **Push** |

Inside step 3, `superpowers:test-driven-development` applies to every task and `superpowers:systematic-debugging` to every unexpected failure.
These skills commit after each task. Combine such commits into a few meaningful ones before the first push.

### Option B: Spec Kit

Set it up once with `specify init --here`, on its own branch. Review what it adds, and point its constitution to this file instead of copying the rules.

| Step | Command | Owner approves |
|---|---|---|
| 1. What and why | `/speckit.specify`, then `/speckit.clarify` | **Spec** |
| 2. How | `/speckit.plan` | **Plan** |
| 3. Tasks | `/speckit.tasks`, then `/speckit.analyze` to find contradictions | |
| 4. Build | `/speckit.implement`, test-first | |
| 5. Finish | Steps 4 to 10 of section 2 | **Push** |

Command names differ slightly between tools and versions.

### Many agents at once

Only when the owner asks for it, and only with an approved plan. Two agents never edit the same file. Shared test helpers and types are finished first, by one agent. The result goes through the same checks and review.

## 5. Checks

The same checks as in [CI](.github/workflows/ci.yml):

```bash
pnpm test                                  # backend, frontend and repository scripts
pnpm --filter backend exec tsc --noEmit    # backend types
pnpm --filter frontend lint
pnpm --filter frontend build               # includes frontend types
```

Do not run the local backend against the production Redis for tests: leave the `UPSTASH_*` variables empty. External APIs have tight limits (Jolpica: 4 requests per second, 500 per hour).

## 6. Done means

- [ ] New behaviour has tests that were seen failing first
- [ ] All checks pass, and the interface was looked at in a browser
- [ ] The diff was reviewed and every finding was answered
- [ ] README is updated if behaviour, setup or the API changed
- [ ] The report says what was verified, how, and what was **not** verified

Never write "works" or "fixed" without having run the check.
