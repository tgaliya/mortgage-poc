# Security Quality Gate — mortgage-poc POC

Automated vulnerability and code-security gate for the `mortgage-poc` Angular 18 / TypeScript
application, built on **SonarQube Cloud** and **Trivy**, and
enforced through **GitHub Actions** plus a **branch ruleset** on `main`.

| | |
|---|---|
| Workflow | [`.github/workflows/security-gate.yml`](../../.github/workflows/security-gate.yml) |
| Required status check | `Security Gate` |
| Exceptions | [`.trivyignore`](../../.trivyignore) (code-owner approval required) |
| Code owner / security approver | `@kashyapprajapat` ([`CODEOWNERS`](../../.github/CODEOWNERS)) |
| Dependabot | Evaluated, **not adopted** (see section 6); removed on 2026-12-02 |

---

## 1. Architecture

```
Pull request → main
        │
        ├── Job: Dependency scan (Trivy)          Trivy v0.77.0, trivy-action v0.36.0
        │      • reads package-lock.json (direct + transitive, dev deps included)
        │      • full report: JSON + table + SARIF  → artifact "trivy-reports" (always)
        │      • SARIF → GitHub Security tab (Code scanning)
        │      • job summary table: severity / package / installed / fixed version
        │      • ENFORCE: exit 1 on HIGH or CRITICAL not covered by .trivyignore
        │
        ├── Job: Code scan (SonarQube)            SonarQube Cloud (sonarcloud.io), sonarqube-scan-action v8.5.1
        │      • CI-based analysis (Automatic Analysis disabled), token from SONAR_TOKEN secret
        │      • PR analysis + PR decoration via the SonarQube Cloud GitHub App
        │      • sonar.qualitygate.wait=true  → fails the job when the quality gate is ERROR
        │      • export: quality-gate / issues / hotspots / measures JSON → artifact "sonarqube-reports" (always)
        │
        └── Job: Security Gate  (if: always(), needs both)
               • passes only if BOTH scanner jobs succeeded
               • this is the single required check in the branch ruleset
```

Triggers: `pull_request` to `main`, `push` to `main`, nightly schedule (03:00 UTC, catches newly
published CVEs), and manual `workflow_dispatch`.

### Key design decisions

| Decision | Reason |
|---|---|
| **SonarQube Cloud** (CI-based analysis) | Free for public repositories. No infrastructure. Keeps history and triage, analyses PRs, and comments on them. |
| **Custom "Security Gate" quality gate** | PR analysis evaluates only *new-code* conditions, so the gate has security conditions on both new and overall code. It has no coverage condition, because the POC does not run unit tests in CI. |
| **Aggregate `Security Gate` job with `if: always()`** | If a required job is *skipped* because a dependency failed, GitHub treats it as passing. The aggregate job always runs and fails explicitly. |
| **Fail closed** | Any scanner error (DB download failure, SonarQube not starting, scanner crash) fails the job, and therefore the gate. |
| **Dev dependencies included** (`TRIVY_INCLUDE_DEV_DEPS`) | Build tooling runs in CI and on developer machines; it is part of the supply chain. |
| **All actions pinned to full commit SHAs** | Protects against tag hijacking of third-party actions. SHAs are updated manually during the quarterly tool review. |
| **Exceptions via `.trivyignore` with `exp:` dates** | Exceptions are versioned, reviewed via CODEOWNERS, and expire automatically. |

### SonarQube quality gate conditions

Configured in SonarQube Cloud → Organization → Quality Gates → **Security Gate**, and assigned to the project:

| Scope | Metric (MQR mode) | Fails when |
|---|---|---|
| New code (PRs and main) | Security issues | > 0 |
| New code | Security Rating | worse than A |
| New code | Security Review Rating | worse than A (less than 80 % of hotspots reviewed) |
| Overall code (long-lived branches, e.g. `main`) | Security issues | > 0 |
| Overall code | Security Rating | worse than A |

New code is defined as the PR diff for pull requests, and as **Previous version** for `main`.
PRs are evaluated on new-code conditions only. Overall-code conditions apply to `main` (push and nightly runs).
No coverage, duplication or reliability conditions, because the POC gates security only.

---

## 2. Configuration reference

| File | Purpose |
|---|---|
| `.github/workflows/security-gate.yml` | The workflow (3 jobs) |
| `.github/scripts/trivy-html-report.mjs` | Builds the HTML vulnerability report (by severity, with fix guidance) from the Trivy JSON |
| `.github/scripts/sonar-report.sh` | Exports SonarQube Cloud results for the PR or branch to JSON plus the job summary |
| `sonar-project.properties` | SonarQube Cloud organization, project key and analysis scope (`src/`, specs as tests) |
| `.trivyignore` | Approved, time-boxed vulnerability exceptions |
| `.github/CODEOWNERS` | `@kashyapprajapat` must approve exceptions, gate config and dependency changes |

### SonarQube Cloud settings (applied manually)

- Organization `tgaliya` imported from GitHub; project `tgaliya_mortgage-poc` (public, free plan).
  The SonarQube Cloud GitHub App is installed on the repository.
- Administration → Analysis Method: **Automatic Analysis OFF**. CI-based analysis via GitHub Actions.
- Administration → New Code: **Previous version**.
- Quality Gate: **Security Gate** (see above), assigned to the project.
- Token: a personal access token (My Account → Access tokens, 90-day expiry), stored as
  `SONAR_TOKEN` in **Actions secrets**. Renew it before it expires,
  or every run fails. For rollout, use a **Scoped Organization Token**, which is not tied to a person.

### GitHub repository settings (applied manually)

**Settings → Advanced Security**
- Dependency graph: On
- Dependabot alerts, security updates, grouped security updates, malware alerts: **Off**
  (Dependabot not adopted; Trivy and SonarQube Cloud are the only security checks)
- Secret Protection: On
- Push protection: On
- Code scanning check failure threshold: *High or higher*

**Settings → Actions → General**
- Allowed actions: tgaliya, plus selected actions:
  - Actions created by GitHub
  - `aquasecurity/trivy-action@*`
  - `aquasecurity/setup-trivy@*`
  - `SonarSource/sonarqube-scan-action@*`
- Workflow permissions: read-only by default
- "Allow GitHub Actions to create and approve pull requests": off

**Settings → Rules → Rulesets → `main-security-gate`** (created after the first workflow run)
- Enforcement: **Active**. Bypass list: **empty**. Target: default branch.
- Restrict deletions; block force pushes.
- Require a pull request:
  - 1 approval
  - Require review from Code Owners
  - Dismiss stale approvals
  - Require conversation resolution
- Require status checks: `Security Gate` (source: GitHub Actions); require branches to be up to date.
- *(optional)* Require code scanning results: Trivy, *High or higher*.

---

## 3. Reading the reports

Every workflow run, **including failed ones**, has:

1. **Job summary.** Open the run page and scroll down.
   - Trivy: severity counts, plus a table of blocking findings with *Severity, Package, Installed,
     Fixed in, Vulnerability ID (linked), Title*.
   - Trivy **accepted risk**: every finding suppressed by `.trivyignore`, with severity, package,
     fixed version, **exception ID and expiry date** (collapsible section). Approved exceptions stay
     visible in every run instead of disappearing from the reports.
   - SonarQube: gate status, each condition's actual value and threshold, plus security findings
     with file and line.
2. **HTML vulnerability report** (separate artifact, single `.html` file, kept for 30 days). This is the
   report for developers and QA. It is linked at the top of the Trivy job summary.
   - **Name:** `trivy-vulnerability-report_<repo>_<context>_<short-sha>_<yyyymmdd>-run<n>.html`, where
     the context is `pr-<number>`, `<branch>` (push), `nightly-<branch>` or `manual-<branch>`.
     Example: `trivy-vulnerability-report_mortgage-poc_pr-41_abcdef1_20261202-run57.html`.
   - **Contents:**
     - Gate verdict (passed or blocked).
     - Count cards for Critical, High, Medium, Low and accepted risk.
     - One section per severity.
     - Each finding shows the package, installed version, fixed version (the same-major fix is
       highlighted), direct or transitive, and status (blocks merge, not blocking, or accepted risk).
     - Expandable **How to fix** guidance per finding, the **dependency path** from
       `package-lock.json` (for example `@angular/cli › pacote › tar`), description, CWE and references.
     - Search box and severity filters. No external assets, so it works offline.
   - **Generator:** `.github/scripts/trivy-html-report.mjs` (Node.js, no dependencies), built from the
     Trivy JSON report. Accepted-risk findings come from `.trivyignore`.
3. **Other artifacts**, kept for 30 days:
   - `trivy-reports`: `trivy-report.json` (suppressed findings under `ExperimentalModifiedFindings`),
     `trivy-report.txt` (includes a "Suppressed Vulnerabilities" table), `trivy.sarif` (open findings only)
   - `sonarqube-reports`: `quality-gate.json`, `security-issues.json`, `all-issues.json`,
     `security-hotspots.json`, `measures.json`
4. **Security tab → Code scanning.** Trivy findings as alerts, filterable by severity and package.
5. **SonarQube Cloud.** The dashboard for the PR or branch (the link is in the job summary), plus
   the SonarQube Cloud comment on the PR. History and triage are kept there.

---

## 4. Security exception process

Use an exception only when a HIGH or CRITICAL finding cannot be fixed before merge: no fixed
version exists, the fix needs a planned major upgrade, or the vulnerable code path is not reachable.

1. Add the vulnerability ID to `.trivyignore` with an expiry date and a comment block:
   ```
   # EXC-00N | ticket: <JIRA-ID> | approved-by: @kashyapprajapat
   # reason: <why it is acceptable, compensating controls>
   # HIGH     <package>@<version>
   CVE-YYYY-NNNNN exp:YYYY-MM-DD
   ```
2. Open a PR. CODEOWNERS automatically requests review from `@kashyapprajapat`.
3. The PR can only merge after the code owner approves. The `Security Gate` check now passes for that ID.
4. When the expiry date passes, Trivy enforces the finding again. `main` turns red on the nightly
   run, and every new PR fails, until it is remediated or the exception is renewed with a new approval.

**Break-glass:** a repo admin can disable the ruleset in an emergency. This is recorded in the
repository's audit history and must be justified in the incident or ticket.

### Current baseline exception: EXC-001 (expires 2027-01-31)

When the gate was introduced (2026-12-02, Trivy 0.77.0), `main` already contained
**69 HIGH/CRITICAL findings (62 unique IDs; 6 CRITICAL)**:
- **16 in the Angular 18 runtime packages** (`@angular/common`, `compiler`, `core`, `router`).
  Fixes are only available in Angular 19.2.x / 20.3.x and later.
- **The rest are transitive dependencies of the Angular 18 build toolchain**: `tar`, `node-forge`,
  `websocket-driver`, `piscina`, `shell-quote`, `cross-spawn`, `proxy-addr`, `webpack-dev-middleware`, etc.

They are recorded as one time-boxed exception, so the gate blocks every *new* vulnerability immediately.
**Remediation before expiry:**
1. Run `npm audit fix` (non-breaking) for the transitive dependencies that have patch releases.
2. Plan an Angular upgrade to a supported major (`ng update`).
3. Re-scan and delete the remediated IDs from `.trivyignore`.

---

## 5. Validation (QA scenarios)

### Pre-merge local validation (2026-12-02)

| # | Scenario | Result |
|---|---|---|
| L1 | Trivy gate on `main` lockfile **without** exceptions | Exit 1: 69 HIGH/CRITICAL findings reported with package, installed and fixed version ✅ |
| L2 | Trivy gate **with** the baseline `.trivyignore` | Exit 0 ✅ |
| L3 | SonarQube analysis of current code (local SonarQube 26.11 server, same analyzer as SonarQube Cloud) | 116 files indexed, security gate **PASSED** (0 vulnerabilities, 0 hotspots, security rating A) ✅ |
| L4 | Insecure code (`eval(input)` in a new file) | Gate **FAILED**: 1 CRITICAL vulnerability, security rating E; scanner exit 3 ✅ |
| L5 | SonarQube report export | quality-gate, issues, hotspots and measures JSON plus summary table produced ✅ |

L3–L5 were run against a local SonarQube server before the POC moved to SonarQube Cloud.
Repeat scenarios 1 and 6 below on SonarQube Cloud.

### GitHub validation (run on PRs; record run links and screenshots)

| # | Scenario | Steps | Expected | Result / evidence |
|---|---|---|---|---|
| 1 | Baseline | PR adding the security gate | All 3 jobs green | |
| 2 | Direct vulnerable dependency | `npm i lodash@4.17.20 --save-exact` | Trivy fails (CVE-2021-23337 HIGH); merge blocked | |
| 3 | Transitive vulnerable dependency | `npm i express@4.17.1 --save-exact` | Trivy fails on transitive packages (body-parser, path-to-regexp, qs, …) | |
| 4 | Remediated dependency | Upgrade to `lodash@4.17.21`, or remove the package | Gate passes | |
| 5 | Transitive remediation | `"overrides"` in package.json for the transitive package | Gate passes | |
| 6 | Code vulnerability | Add `eval(userInput)` to a component | SonarQube gate fails; finding with file and line in summary and in the SonarQube Cloud PR comment | |
| 7 | Trivy scanner failure | Set `TRIVY_DB_REPOSITORY: invalid.example/none` | Trivy job errors → Security Gate fails (fail closed) | |
| 8 | SonarQube failure (missing or invalid token) | Temporarily rename the `SONAR_TOKEN` secret | SonarQube job errors → Security Gate fails | |
| 9 | Approved exception | Scenario 2 plus a `.trivyignore` entry | Requires `@kashyapprajapat` approval; then passes | |
| 10 | Expired exception | Exception with `exp:` in the past | Fails again | |
| 11 | Direct push to `main` | `git push origin main` | Rejected by ruleset | |
| 12 | Merge with failing check | PR from scenario 2 | Merge button disabled; no bypass option | |
| 13 | Dependency remediation | Fix a vulnerable package (`npm audit fix` without `--force`, as in PR #32) and remove its IDs from `.trivyignore` | Gate passes; exception list shrinks | ✅ PR #32: 20 IDs removed |
| 14 | Reports on failure | Any failing run above | Artifacts and job summary present | |
| 15 | Newly published CVE (real event) | No code change: the push run on `main` after merging PR #8 (2026-12-02) | Trivy failed on 8 HIGH `tar@6.2.1` CVEs published 2026-12-01, after the baseline was taken. Handled through exception EXC-002 (PR #16, approved by the code owner) | ✅ The gate caught new CVEs without any code change |

---

## 6. Dependabot evaluation (2026-12-02): not adopted

**Decision:** Dependabot was evaluated and **removed** from the POC. Trivy (dependencies) and
SonarQube Cloud (code) are the only security checks. Dependency fixes are applied deliberately in
normal PRs (for example `npm audit fix` without `--force`, as in PR #32), and every PR goes through
the Security Gate.

**Why:** on an application whose framework (Angular 18) is behind, most Dependabot PRs could not be
merged: they forced major upgrades that break the build, needed constant closing and ignoring, and
one PR per package does not scale with "require branches to be up to date". The useful patch fixes
were applied faster in one reviewed lockfile update.

During the evaluation, Dependabot alerts, security updates and version updates were enabled. Every
Dependabot PR ran the Security Gate and needed code-owner approval, like any other PR.

| Outcome | PRs | Notes |
|---|---|---|
| **Passed the gate; merged** | #9 karma-jasmine-html-reporter, #11 tslib, #14 @supabase/supabase-js | Patch and minor version updates, each approved by the code owner |
| **Security patch fixes for baseline CVEs** | #17–#21, #23–#28 (follow-redirects, node-forge, shell-quote, ip-address, cross-spawn, qs, source-map-js, launch-editor, proxy-addr, fast-uri, brace-expansion) | All passed the gate. They were closed to switch to grouped updates; Dependabot then treated those versions as skipped. The same fixes were applied in one remediation PR (see below) |
| **Blocked: grouped security PR forces tooling majors** | #33, #34 `security-fixes` group | Besides the patch fixes, forced majors of Angular 18 build tooling (`@babel/core` 8, `vite` 8, `webpack-dev-server` 6, `piscina` 5, …); the build fails. Exclude patterns do not prevent this for transitive packages |
| **Blocked: incompatible with Angular 18** | #10 zone.js 0.16, #12 typescript 7, #13 @types/jasmine 7, #15 jasmine-core 7 | `npm ci` fails on peer-dependency conflicts, so the SonarQube job fails and the gate blocks the PR. Closed with `@dependabot ignore this major/minor version` |
| **Blocked: Angular major upgrade** | #7 grouped security update (`@angular-devkit/build-angular` 18 → 22), #22 / #31 `@angular/router` 18 → 20 / 21, #35 `@angular/core` 18 → 20, #36 all `@angular/*` to a mix of 20.x and 22.x | Partial jumps of several Angular majors; the build fails. Belongs to the Angular upgrade story; the CVEs stay covered by EXC-001 until 2027-01-31 |

**Findings**
- **Dependabot reliably finds and proposes fixes** for vulnerable direct and transitive packages,
  including CVEs published after the gate was introduced.
- **It cannot perform framework major upgrades safely.** It proposed partial Angular major jumps
  that break the build. Both the Security Gate (via `npm ci`) and the Netlify deploy preview caught
  this before anything merged.
- **One PR per package doesn't scale with "require branches to be up to date".** 12 separate
  security PRs would each need an update, a gate run and an approval. The `security-fixes` group in
  `dependabot.yml` combines all non-Angular security fixes into one PR.
- **A PR created from repo settings can't be recreated after `dependabot.yml` is added** (#7).
  Close it and let Dependabot open a new one.
- **Labels in `dependabot.yml` must exist in the repo** (`security`, `ci-cd`); otherwise Dependabot
  comments a warning on every PR.
- **Closing a Dependabot PR makes Dependabot skip that version** ("OK, I won't notify you again
  about this release"). Closing the individual security PRs to switch to grouping meant the grouped
  PR was never created for those fixes. When introducing grouping, leave existing PRs open (or merge
  them) instead of closing them.

**Remediation applied (2026-12-02)**

The non-breaking fixes were applied in one PR with `npm audit fix --package-lock-only` (no
`--force`, no `package.json` changes, no Angular packages touched), and verified with `npm ci` and
`ng build`:

| Package | Before → after |
|---|---|
| shell-quote | 1.10.0 → 1.12.0 (CRITICAL fixed) |
| cross-spawn | 7.0.6 → 7.1.2 (CRITICAL fixed) |
| proxy-addr | 2.0.7 → 2.0.8 (CRITICAL fixed) |
| node-forge | 1.4.0 → 1.4.4 |
| follow-redirects | 1.16.0 → 1.16.3 |
| body-parser, brace-expansion, engine.io, fast-uri, http-proxy-middleware, ip-address, launch-editor, qs, socket.io-adapter, source-map-js, ws | patch updates |

Result: **20 vulnerability IDs (3 CRITICAL) were removed from `.trivyignore`**, so EXC-001 went from
62 to 42 IDs. The remaining IDs need the Angular major upgrade.

**Recommendations**
- Do not enable Dependabot on repositories whose framework is behind its supported major version:
  it produces mostly unmergeable PRs. Remediate with reviewed lockfile updates instead.
- Reconsider Dependabot (version updates for patch/minor, grouped) for repositories on a current
  framework version, after the gate is in place.
- Plan framework major upgrades (Angular) as separate work, tracked with time-boxed exceptions.

---

## 7. Findings and limitations

| # | Finding / limitation | Impact | Mitigation / recommendation |
|---|---|---|---|
| 1 | **Large pre-existing vulnerability baseline** (69 HIGH/CRITICAL, Angular 18 is out of support) | Gate could not be enforced on day one without exceptions | EXC-001, time-boxed; Angular upgrade story |
| 2 | **SonarQube Cloud needs the `SONAR_TOKEN` secret** | Fork PRs get no secrets, so their SonarQube job fails | Fork PRs: maintainers re-create the PR from a branch. For rollout of private repos: SonarQube Cloud paid plan, or self-hosted Developer Edition. |
| 3 | **Code leaves GitHub**: source is analysed on SonarSource's servers | Acceptable for this public repo; needs a data-handling review for private repos | Self-hosted SonarQube (Developer Edition or higher, for PR analysis) for private or regulated code |
| 4 | **Reliability is not gated** (142 bugs, 144 code smells reported) | Only security is enforced, per scope | Review and add reliability conditions later |
| 5 | **Trivy finds only known, published CVEs** in the lockfile | Zero-days and malicious packages are not covered | Nightly re-scan; consider a malware-aware package scanner for rollout |
| 6 | **Lockfile must be committed and in sync** | Scans reflect `package-lock.json`, not `node_modules` | Keep `npm ci` in CI (it fails on drift) |
| 7 | **No automatic dependency-update PRs** (Dependabot not adopted) | Fixes depend on someone acting on the nightly Trivy result | Nightly run fails `main` when new CVEs appear; the team remediates or adds a time-boxed exception |
| 8 | **SARIF upload skipped on fork PRs** (read-only token) | No Security-tab alerts for fork PRs | The gate itself still enforces |
| 9 | **Supabase anon key in `src/environments/*.ts`** | Not flagged by SonarQube or secret scanning (public by design) | Make sure Row Level Security is enabled on all tables |
| 10 | **Code owner approval needs a second person** | A solo maintainer cannot approve their own PR | `@kashyapprajapat` is the designated approver |

---

## 8. Rollout recommendations for other repositories

1. **Make the workflow reusable.** Move it to a central repository as a `workflow_call` reusable
   workflow, with inputs for the lockfile path, SonarQube project key and Node version.
2. **Enforce it centrally.** Use organization rulesets ("Require workflows to pass" and
   "Require status checks") instead of per-repo setup.
3. **Phase the enforcement in** for each repository:
   1. **Audit only:** set `exit-code: '0'` and collect the baseline.
   2. **Block CRITICAL:** time-boxed exceptions for the existing CRITICAL findings.
   3. **Block HIGH and CRITICAL:** the target state.
4. **SonarQube platform for private repos.** SonarQube Cloud Team plan, or a self-hosted
   Developer Edition (behind the VPN, reached through self-hosted runners). Share one organization-level
   "Security Gate" quality gate across all projects.
5. **Standardize exceptions.** Same `.trivyignore` format, a maximum expiry of 90 days, a security-team
   CODEOWNER, and a monthly report of active exceptions.
6. **Org-wide defaults.** Enable secret scanning and push protection by default (organization
   security configuration).
7. **Harden Actions.** Allow only listed actions; enable "Require actions to be pinned to a full-length
   commit SHA" once all workflows are pinned.
8. **Keep tools current.** Review the pinned action SHAs and the Trivy version quarterly (no Dependabot).
