# `anton init` and `anton doctor`: design

Status: first version built on branch `feat/init-doctor`, with these differences from the design below (open decisions are in section 8):

- **Images are built locally**, not pulled. Publishing images and an npm package is not done (decisions 1 to 3 below are still open).
- **The test project is a free image check** (`docker run <image> node --version`), not the bench project. The bench's `cli-wordcount` is budgeted at up to $3, so it is not a free or cheap default. The paid end-to-end check stays `anton bench --only cli-wordcount`.
- **Model presets use the names already in the code:** `economy`, `balanced`, `best`.
- **Not built yet in `doctor`:** the "Slack channel is archived" check (it needs a Slack token and API call). The other ten checks exist.
- **The API-credit test is a direct one-token request,** not routed through the spend log, so `doctor` still works when the monthly cap is reached.
- `init` and `doctor` have no `--fix` mode.

## 1. Where this came from

A brainstorm on "make anton easier to use, cheaper, and more flexible to configure" ended with one conclusion: **setup is the biggest problem.** The owner wants other Mac developers to use anton, and today a stranger has to:

1. Clone the repo and run `npm install`, `npm run build` and `npm run build:image` (two Docker images, several minutes).
2. Put an Anthropic API key in the environment or the macOS Keychain.
3. For Slack, create a configuration token and run `anton slack setup`, which creates nine apps. Each one is installed and given an app-level token by hand (about 18 manual steps).
4. Install the LaunchAgent so the service starts at login.

Real runs on 2026-12-06 also showed that failures are silent or hard to read:

| What happened | What the user saw |
|---|---|
| The monthly cap counted a job's $10 hold as spend | "$3.00 of $3.00 used" while real spend was far lower; the PM refused to start |
| The project's Slack channel was archived, then reused | The PM's questions went nowhere; no message said why |
| The API credit ran out | A paused job with "error", the real reason only in a log line |
| The Verify agent went quiet for 10 minutes | A log of tool names only; no way to tell stuck from slow |
| A config change (cap, models) | Edit `config.yaml`, then restart the LaunchAgent by hand |

**Decision from the brainstorm:** do `init`, `doctor` and pre-built images first. They help every new user and need no Slack changes. Later specs: one Slack app with role personas instead of nine apps; cost presets and estimates on the Confirm card; changing config from Slack.

## 2. Intent

A new user on a Mac goes from nothing to a working, verified first project in a few minutes, using one command. When anything is wrong later, one command says what is wrong and exactly what to do about it, in plain English.

## 3. Goals, non-goals, anti-goals

**Goals**
- `anton init` takes a clean Mac to a passing test project. Slack is optional and asked once.
- `anton init` can be re-run safely. It skips what is already done and repairs what is not.
- `anton doctor` is read-only and answers "is anton healthy?" with a pass, warning or failure per check and a fix for every warning or failure.
- Every failure message says what is wrong, why it matters, and the command or action that fixes it.
- Both commands work without Slack.

**Non-goals (this spec)**
- Windows and Linux. The scope is Mac developers (Keychain, LaunchAgent, Homebrew are all fair to use).
- One Slack app instead of nine, changing config from Slack, cost presets and cost estimates. Separate specs.
- A web dashboard.
- `doctor --fix` that changes things on its own. Version 1 reports and prints the fix command.

**Anti-goals**
- No settings screen before setup works. A configurable tool nobody manages to install helps no one.
- Never print or log the API key or any token.
- `doctor` never changes anything. Its one one-token API test costs a fraction of a cent.

## 4. Constraints

- Follow the repo rules: every external effect (docker, Keychain, network, filesystem, spawn) is injectable through `deps`; unit tests never touch real Docker, the Keychain or the API. Writes go through `writeFileAtomic`. Secret values go through `redact()`.
- The API key lives in the macOS Keychain item `anthropic-api-key` as today (`src/core/api-key.ts`) and nowhere else on disk.
- Node 22 or newer (`engines` in `package.json`).
- The existing preflight (`src/docker/container.ts`) keeps working; `doctor` reuses its checks rather than copying them.

## 5. Approaches considered

**A. Wizard plus health check (chosen).** Two commands: `init` fixes the machine and proves it works; `doctor` inspects it any time. Smallest change that removes the install pain, and the health check pays off every day, not once.

**B. A longer README.** Cheapest, but it is the thing that failed: people stop at step 3.

**C. A local web dashboard for setup and status.** Friendlier to look at, but a much bigger build and nobody has asked for it. Parked.

**D. Fold setup into Slack.** Rejected for now: Slack is the hardest step, so it cannot be the front door.

## 6. Design

### 6.1 `anton init`

Runs the steps below in order. Each step prints one line: a check mark, a warning sign or a cross, then a short message. A failed step stops the run with the fix. A step that is already done prints "already done" and is skipped.

```
anton init [--yes] [--skip-smoke] [--no-slack]
```

| Step | What it does | If it fails |
|---|---|---|
| 1. Machine | macOS only. Node 22 or newer. At least 10 GB free disk. | "Anton supports macOS only for now." / "Node 22 or newer is needed. You have <v>. Install it with `brew install node`." / "Only <n> GB free. Anton needs about 10 GB for its Docker images." |
| 2. Docker | `docker info` succeeds. | "Docker isn't running. Start Docker Desktop, wait for the whale icon to stop moving, then run `anton init` again." If `docker` is not installed: "Docker Desktop is not installed. Get it from docker.com/products/docker-desktop." |
| 3. API key | Use `ANTHROPIC_API_KEY` or the Keychain item. If neither, ask at a hidden prompt. Test it with a one-token call to the cheapest model. Save to the Keychain only after the test passes. | See the key test table in 6.3. |
| 4. Images | Pull the two kit images (`fallback`, `web`). In a source checkout, build them with `npm run build:image` as today. | "Could not download the Anton images. Check your internet connection and try again." / "Docker ran out of disk space. Free some space (Docker Desktop, Settings, Resources) and try again." |
| 5. Settings | Ask for a monthly spend cap (default $10) and a model preset (cheap, balanced, best; default balanced). Write `~/anton/config.yaml` if it has no value for these yet. Never overwrite a value the user already set. | "Could not write ~/anton/config.yaml: <reason>." |
| 6. Test project | Optional; asked with the cost shown ("A short test run costs about $X, within your $Y cap. Run it? [Y/n]"). Runs the cheapest real end-to-end project (the bench's `cli-wordcount`). | "The test project failed at <stage>. Run `anton doctor` for details." |
| 7. Slack | Ask once: "Set up the Slack team now? You can do it later with `anton slack setup`." Yes starts the existing `anton slack setup`. | Unchanged from today. |
| 8. Finish | Print the next command: `anton new "a button that counts clicks, in the browser"`. | n/a |

`--yes` accepts every default and never prompts. It requires `ANTHROPIC_API_KEY` in the environment (a key cannot be entered without a prompt) and skips Slack. `--skip-smoke` and `--no-slack` skip those steps.

The first step to ever run on a Mac needs no prior config: `init` creates `~/anton` as needed (mode 0700).

### 6.2 `anton doctor`

Read-only. Prints each check as pass, warning or failure with a fix on every warning or failure, then a one-line summary. Exit code 0 if there are no failures, 1 otherwise (warnings do not fail). `--json` prints the same results for scripts.

```
anton doctor [--json]
```

| Check | Pass when | Failure or warning message (the fix is on the next line) |
|---|---|---|
| Machine | macOS, Node 22 or newer, disk free over 5 GB | "Only <n> GB free." |
| Docker | `docker info` works | "Docker isn't running. Start Docker Desktop." |
| API key | A key is present (environment or Keychain) | "No API key found. Run `anton init`." |
| API credit | A one-token test call succeeds | "The Anthropic API says your credit balance is too low. Add credit at console.anthropic.com/settings/billing, then run `anton resume <project>`." Also reports invalid key, rate limit, and no network (see 6.3). The call costs a fraction of a cent and is made once per `doctor` run. |
| Images | The `fallback` and `web` images for this version exist locally | "The <kit> image is missing or out of date. Run `anton init` to download it." |
| Config | `~/anton/config.yaml` parses; every model has a known price | "config.yaml line <n>: <reason>. Your old settings are still used until you fix it." |
| Spend and cap | This month's real spend is below the monthly cap, and spend plus the holds for running jobs is too | If holds push it over: "Running jobs hold $<h> of your $<cap> monthly cap, so new jobs are blocked even though you have spent only $<s>. Raise `budget.monthlyUsd` or stop a job." |
| Slack service | LaunchAgent loaded and running; `docker` and the API key reachable from the service | "The Slack service is not running. Start it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.son-of-anton.slack.plist`." |
| Slack bots | All nine bots reported connected in the last service log | "<role> is offline. Restart the service." |
| Slack channels | Every channel of a running or paused project is open (not archived) | "The Slack channel #<name> is archived, so Anton cannot post there. Unarchive it in Slack, or abandon the project and start it again under a new name." |
| Projects | No running job has been silent for more than 10 minutes; paused jobs show their reason | "<project> has been in <stage> for <n> minutes with no log activity. It may be stuck. If it stays quiet, `anton stop <project>` then `anton resume <project>`." And for a paused job: "<project> is paused: <reason>. <fix>." |

Skipped checks (no Slack set up; no projects) print "skipped" rather than failing.

### 6.3 API key test

A single `messages` call with `max_tokens: 1` to the cheapest model, made by the `ClaudeClient` already used for the router (injectable). Result mapping:

| Result | Meaning | Message |
|---|---|---|
| Success | Key and credit are fine | "API key works." |
| 401 | Key is wrong or revoked | "That API key was rejected. Check that you copied the whole key from console.anthropic.com/settings/keys." |
| 400 with "credit balance is too low" | Key is valid, no money | "The key is valid but your credit balance is too low. Add credit at console.anthropic.com/settings/billing. The key is saved, and `anton doctor` will tell you when it works." |
| 429 | Rate limited | "Anthropic is rate limiting this key. Wait a minute and try again." |
| Network error | No connection | "Could not reach api.anthropic.com. Check your internet connection." |

`init` saves the key to the Keychain on success and on "credit too low" (the key is valid). It never prints the key, and error text is passed through `redact()`.

### 6.4 Images and distribution

Today images are built on the user's machine from `src/kits/*/Dockerfile` and tagged `anton/kit-<name>:<version>-<hash>`. For `init` to be fast, the same images are published to a public registry (GitHub Container Registry) when a version is released, and `init` pulls them and re-tags them to the local name Anton expects. The content hash must be reproducible from the published package, or `ensureImage` will build locally anyway; this is the main thing to confirm first (section 8).

Installing anton itself is out of scope for this spec beyond one decision: publish to npm (`npm i -g son-of-anton`, which needs `"private": true` removed from `package.json`) or ship a Homebrew tap. See section 8.

### 6.5 Code layout

- `src/cli/commands/init.ts`, `src/cli/commands/doctor.ts`: thin commands, registered in `src/cli/index.ts`.
- `src/health/checks.ts`: one pure function per check, returning `{ id, status, message, fix? }`. `doctor` runs them all; `init` runs the relevant ones as its steps. This keeps one definition of "healthy".
- `src/health/deps.ts`: the injectable effects (exec, fetch, Keychain, filesystem, clock).
- Reuse `src/core/api-key.ts`, `src/docker/container.ts` (`preflight`, `ensureImage`), `src/slack/service.ts` (service status) and `~/anton/slack/service-health.json`.

## 7. Testing

- Unit tests per check with fakes: each pass path and each failure message above, including the five real incidents in section 1 (cap blocked by holds, archived channel, credit too low, stale kit image, job silent for 10 minutes).
- `init` with fakes: a clean machine, a machine where only Docker is stopped, a key that fails each way in 6.3, an interrupted run that is re-run, and `--yes` without an API key.
- `doctor --json` output shape is stable and tested.
- The test project in `init` step 6 is run once by hand before release; it is not part of the unit tests (it spends money and needs Docker).
- No test touches real Docker, the Keychain or the network.

## 8. Open decisions

1. **How people install anton:** npm (`npm i -g son-of-anton`) or a Homebrew tap. Recommendation: npm first, since it only needs `private: true` removed and a published release, and a tap can follow.
2. **Registry for the images:** GitHub Container Registry (free for public images) versus Docker Hub. Recommendation: GHCR. It needs a release workflow that builds and pushes both images.
3. **Reproducible image hash:** confirm that the content hash in `ensureImage` comes out the same on the published image and on a user's machine. If not, tag published images by version only and let `ensureImage` accept them.
4. **Test project cost:** measure what `bench --only cli-wordcount` costs, and print that number in the prompt. Not measured yet.
5. **Does `init` write the model preset?** It is one more question in the wizard. The alternative is to leave it to the cost spec.

## 9. Risks

- **Publishing images is new work.** There is no release process today, and a broken image for a new user is worse than a slow build. Mitigation: `init` falls back to a local build when the pull fails.
- **The API test call costs money,** though a fraction of a cent. `doctor` makes at most one call per run and says so.
- **Keychain prompts.** macOS may ask the user to allow access when `init` writes the key. The message should warn them first.
- **`doctor` false alarms.** "Silent for 10 minutes" would have flagged a slow Verify that was working. Mitigation: it only warns and names the fix; it never stops anything.
- **Slack checks depend on log format.** Reading "bots connected" from the service log is fragile; prefer `service-health.json` and extend it if needed.

## 10. What's left to the builder

Exact wording of every message (this spec gives the key ones), the output layout and colors, the `--json` schema, how disk space is measured, the 10-minute silence threshold, and whether the release workflow lives in this repo.
