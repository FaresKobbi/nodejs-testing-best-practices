# CI optimization report — GitHub Actions

Green IT course lab on the `nodejs-testing-best-practices` project: optimizing the GitHub Actions pipeline and measuring each change on real CI runs.

_Last updated: 2026-12-01_

## Summary

| Step | Technique | Main result |
| --- | --- | --- |
| 0 | Baseline (single job) | 86 s per run |
| 1 | Parallel test jobs | 79 s (−7 s) |
| 2 | Conditional jobs (path filters) | Runs only the jobs whose folders changed |
| 3 | Progressive / fail-fast chain | Early failure reported in 68 s, but 158 s when everything passes |
| 4 | Quick pipeline (lint + fast tests) | First result in 40 s, vs 156 s for the full pipeline |
| 5 | Branch filters | Feature branches run only the 33–44 s quick pipeline; the 149 s full pipeline runs only for `master` |

**Key lesson:** on this project every GitHub Actions job costs about **25 s of fixed setup** (runner start, checkout, Node setup, cache restore). That is often more than the tests the job runs, so every split into more jobs has to pay for itself.

Timings are wall-clock times read from the GitHub Actions API (`gh run view <id> --json jobs`).

## Step 0 — Starting point

A single `build` job: checkout, Node setup (version from `.nvmrc`), `node_modules` cache, `npm i`, `npm test`, `npm run test:nestjs`.

Run 46622061237 — **86 s** total (job 83 s):

| Step | Duration |
| --- | --- |
| Setup, checkout, Node, cache | 13 s |
| `npm i` (cache hit) | 11 s |
| `npm test` | 52 s |
| `npm run test:nestjs` | 3 s |

- `npm test` dominates: its Jest global setup (`example-application/test/setup/global-setup.js`) starts Postgres in Docker, then runs migrations and seeds.
- `npm test` matches every `*test.{ts,js}` file, so it already ran the NestJS test; `test:nestjs` ran it a second time.

## Step 1 — Parallel execution

**Change:** a `build` job (install + save cache) and two test jobs, `test` and `test-nestjs`, both with `needs: build`, running at the same time. Each job runs on a fresh runner, so each one repeats checkout, Node setup and restores `node_modules` from the cache (`actions/cache/restore`), with `npm i` as a fallback on a cache miss.

**Result** (run 46623546222): **79 s** instead of 86 s.

| Job | Duration |
| --- | --- |
| build | 25 s |
| test | 48 s |
| test-nestjs (in parallel) | 28 s |

**Analysis:**
- The gain is small because the work is unbalanced: `npm test` is ~95 % of the test time. Running it beside a 3 s job can save at most those 3 s, and the extra jobs add their own setup.
- Total runner time goes up: ~101 s of jobs vs 83 s before. Parallelism trades resources for speed.
- To really gain, split the big job itself, e.g. Jest sharding over a matrix: `npx jest --shard=${{ matrix.shard }}/3`.

## Step 2 — Conditional tests

**Change:** a first `changes` job uses [`dorny/paths-filter`](https://github.com/dorny/paths-filter) to detect which folders changed, and each job gets an `if:` on its filter. GitHub's built-in `on.push.paths` was not used because it can only enable or disable the whole workflow, not single jobs.

| Filter | Paths |
| --- | --- |
| shared (triggers everything) | `package.json`, `package-lock.json`, `.nvmrc`, `.github/workflows/**` |
| nestjs | `recipes/nestjs/**` |
| recipes | `recipes/friendly-structure-for-reporting/**`, `recipes/doc-driven-contract-test/**`, `jest.config.js` |
| app | `example-application/**`, `jest.config.js` |

`build` runs only if at least one test job will run.

**Expected result** (estimated from job durations, not measured on a dedicated run):
- Commit touching no watched folder (e.g. only `README.md`): only `changes` runs, **~10 s** instead of ~100 s.
- Commit touching one folder: only that folder's job (plus `changes` and `build`) runs.
- The `changes` job adds ~5–7 s to every run.

**Gotchas:**
- A negated pattern like `!recipes/nestjs/**` does not work as expected with paths-filter's default quantifier (`some`): it matches any file outside that folder. List the folders explicitly instead.
- With chained jobs (step 3), a skipped job makes its dependents skip too. Use `if: ${{ !failure() && !cancelled() && <condition> }}` so a job still runs after a skipped one, but not after a failed one.

## Step 3 — Progressive tests (fail-fast)

**Change:** `npm test` was split into separate jobs, and the jobs were chained instead of running in parallel, fastest first:

```
changes → build → test-nestjs → test-recipes → test-app
```

New npm scripts in `package.json`:
- `test:recipes`: `jest recipes --testPathIgnorePatterns=/node_modules/ recipes/nestjs`
- `test:app`: `jest example-application`

Only `test-nestjs` depends on `build`; each later job depends on the previous one. Side effect: the NestJS test no longer runs twice.

**Experiment:** one run with all tests passing, then one run per broken test, then restore. Each experiment commit also changed a comment in the workflow so that every job was eligible to run; this isolates the fail-fast effect from the path filters.

| Run | Time to result | Jobs run | Total job time |
| --- | --- | --- | --- |
| All tests pass | **158 s** | changes 7 s, build 24 s, nestjs 28 s, recipes 36 s, app 49 s | ~144 s |
| `test-nestjs` fails | **68 s** | changes, build, nestjs (26 s); recipes and app skipped | ~59 s |
| `test-recipes` fails | **109 s** | up to recipes (32 s); app skipped | ~97 s |
| `test-app` fails | **162 s** | everything (failure in the last job) | ~157 s |
| Parallel (step 1), passing | 79 s | build, test, test-nestjs | ~101 s |

Tests broken for the experiment:
- `recipes/nestjs/test/basic-nest-tests.test.ts`: expected greeting changed.
- `recipes/friendly-structure-for-reporting/hierarchy-report.orders-api.test.js`: `expect(200).toBe(500)`.
- `example-application/test/createOrder.responseCheck.test.ts:71`: `toBe(400)` → `toBe(200)`.

**Analysis:**
- **Early failure: clear win.** 68 s instead of running everything, and ~60 s of runner time instead of ~145 s.
- **Late failure or all green: clear loss.** ~160 s, twice the parallel version, because jobs run one after another.
- A job running a 3 s test still takes 26–41 s. The chain pays the setup cost at every step, so it works best with few, well-filled jobs, ordered from fastest / most likely to fail to slowest.
- Use fail-fast when early tests fail often and runner minutes matter; use parallel when a fast green result matters most.

## Step 4 — Reducing useless runs: quick pipeline

**Change:** the workflow was duplicated:
- `.github/workflows/nodejs.yml` stays the **full pipeline** (all test suites).
- `.github/workflows/quick.yml` is the **quick pipeline**: one job with checkout, Node, cache, `npm run lint`, then `npm run test:nestjs` (no database). The `recipes` and `example-application` suites are left out because they start Postgres in Docker.

Everything is in a single job on purpose: with ~25 s of setup per job, splitting such short checks would cost more than it saves.

**Lint setup:** `npm run lint` did not work (ESLint 9 installed, no config). Added `eslint.config.js`:
- `@eslint/js` recommended rules on `.js` files, with Node, Jest and Mocha globals.
- Ignores `**/*.ts` (no TypeScript parser installed) and `anti-patterns/` (intentionally broken examples).
- `no-unused-vars`, `no-useless-escape` and `no-dupe-keys` lowered to warnings for existing issues: 0 errors, 13 warnings.
- Prettier (`prettier --check`: 21 files) and `tsc --noEmit` (type errors in `recipes/mocha`) would fail today, so they were not added.

**Result** (same commit, both workflows):

| Workflow | Total time | Detail |
| --- | --- | --- |
| Quick (`quick.yml`) | **40 s** | setup + cache ~10 s, lint < 1 s, NestJS test 17 s |
| Full (`nodejs.yml`) | **156 s** | changes 7 s, build 27 s, nestjs 26 s, recipes 35 s, app 47 s |

The quick pipeline gives a first signal about 4× sooner. At this step both workflows still had the same triggers, so both ran on every push (fixed in step 5).

## Step 5 — Branch filters

**Change:** each pipeline gets its own branches (`master` is this repo's main branch):

```yaml
# nodejs.yml — full pipeline
on:
  push:
    branches: [master]
  pull_request:
    branches: [master]

# quick.yml — quick pipeline
on:
  push:
    branches-ignore: [master]
```

- `branches` and `branches-ignore` cannot be combined for the same event; use one or the other.
- `branches-ignore` also matches names containing `/`, unlike the old `branches: ['*']` filter.
- The quick pipeline has no `pull_request` trigger, so opening a PR does not run it twice.

**Verification** (real runs):

| Event | Expected | Workflows that ran | Time |
| --- | --- | --- | --- |
| Push to `fail-fast` | quick only | Node.js quick CI (run 46630028021) | 33 s |
| Push to `test/branch-filter` (name with `/`) | quick only | Node.js quick CI (run 46630033806) | 44 s |
| PR #1 `fail-fast` → `master` | full only | Node.js CI (run 46630192034) | 149 s |
| Push to `master` | full only | not tested (direct pushes to `master` blocked in this session) | — |

**Analysis:**
- Before this step, every push ran both pipelines: ~40 s + ~156 s ≈ 196 s of runner time. Now a push to a feature branch costs ~35–45 s, about **5× less**.
- Team estimate: 10 developers × 5 pushes a day × ~150 s saved ≈ **2 h of runner time saved per day**, plus faster feedback for every developer.
- Trade-off: the slow suites (Postgres-backed `recipes` and `example-application` tests) are only checked when a PR is opened or updated. A bug in them is found later than before, but before merge.
- Once a PR is open, each push to its branch runs both the quick pipeline (`push`) and the full one (`pull_request` synchronize).

## Comparison

| Strategy | Best case | Worst case | Good for |
| --- | --- | --- | --- |
| Single job | 86 s | 86 s | Simplicity |
| Parallel jobs | 79 s | 79 s | Fast green result; costs more runner time |
| Conditional jobs | ~10 s (nothing relevant changed) | same as without | Skipping work that can't be affected |
| Fail-fast chain | 68 s (first job fails) | 162 s | Saving runner minutes when early tests fail often |
| Quick pipeline | 40 s | 40 s | Quick feedback on every push; full pipeline kept for merges |
| Branch filters | 33–44 s (feature branch) | 149 s (PR / `master`) | Running the expensive pipeline only where it matters |

None of these is always the right choice: other constraints (cost, runner limits, test dependencies) can rule some out. The point is to know what each one gains and costs.

## Issues found along the way

- **Branch filter:** `branches: ['*']` does not match branch names containing `/` (a push to `ci/fail-fast` started no run). Use `'**'` to match them. Replaced by `branches-ignore: [master]` in step 5.
- **Duplicate test run:** `npm test` already included the NestJS test (fixed by the step 3 split).
- **Seeder bug:** `example-application/data-access/seeders/20191229151823-countries.js` repeats the key `name` in one object, so only "India" is inserted instead of three countries. Not fixed (it could change test data).
- **Formatting and types:** Prettier and `tsc` report existing issues; they need fixing before they can be added to the quick pipeline.

## Next steps

- Verify the full pipeline on an actual push to `master` (after merging PR #1).
- Try Jest sharding to make parallel jobs actually balanced.
- Measure the conditional-job scenarios on dedicated runs.

## Files

| File | Role |
| --- | --- |
| `.github/workflows/nodejs.yml` | Full pipeline: path filters + fail-fast chain; push/PR to `master` only |
| `.github/workflows/quick.yml` | Quick pipeline: lint + fast tests; pushes to every other branch |
| `eslint.config.js` | ESLint 9 flat config |
| `package.json` | New scripts `test:recipes`, `test:app` |

All work is on the `fail-fast` branch, open as [PR #1](https://github.com/FaresKobbi/nodejs-testing-best-practices/pull/1).
