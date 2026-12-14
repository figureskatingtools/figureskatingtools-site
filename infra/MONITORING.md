# Monitoring and alerts

Everything that can e-mail the operator is in `infra/modules/monitoring.bicep`, deployed with
the site into `rg-fs-site-<env>`. One action group, `ag-fs-<env>`, receives every alert.
The tool repos and the publishing layer (`azure-publishing`) carry no alert rules of their
own: their resource names are deterministic, so this module points at them.

- **prod** e-mails the address in the GitHub environment variable `ALERT_EMAIL`.
- **test** has the same rules and no receiver: alerts show under **Monitor → Alerts** in the
  portal and nobody is mailed.

Every rule is named `FST <env> - <what>`, which is the e-mail subject. E-mails carry the rule
name, an app or target name and a count. They never carry log text, so no IP address, e-mail
address or file name leaves Azure this way.

## What you can receive

| E-mail subject (`FST prod - …`) | It means | Look at first |
| --- | --- | --- |
| `Site unreachable` | `https://figureskatingtools.com/health` failed from both test locations, or the site's certificate is invalid or has under 14 days left. | The Web App `app-fs-site-*` (running? restarts?), the apex A record, the managed certificate `cert-figureskatingtools.com`. |
| `Sign-in unreachable` | `/signin?return=/` no longer ends on the External ID sign-in page. | Open it in a private window and see where the chain stops: router → Easy Auth → `login.figureskatingtools.com` (Front Door) → Entra External ID. |
| `Platform API unreachable` | The platform Function App does not answer `/api/health`. Every tool depends on it. | `/admin/diagnostics`, then `func-fs-platform-*` in the portal. A failed deploy is the usual cause. |
| `Judge Paper Creator unreachable`, `Protocol Generator unreachable` | That tool's Function App does not answer `/api/health`. | `/admin/diagnostics`, then the tool's Function App and its last deploy run. |
| `Daily check failed` (names the target) | `scoremodifier`, `gdpr-tool` or `fsm-endpoint` did not answer the 04:30 UTC check in three attempts. | `/admin/diagnostics`. For `fsm-endpoint` also Front Door and API Management in `rg-pub-shared-swc`. The alert closes when a later daily check passes. |
| `Errors in <app>` | Requests answered 5xx, failed invocations or error-level log lines from the app's own code. | The app's workspace: `AppRequests \| where toint(ResultCode) >= 500 or Success == false` and `AppTraces \| where SeverityLevel >= 3`. |
| `Daily job silent - <job>` | The job's daily log line has been missing for two days: its timer did not run. | Is the Function App running, and does its Functions list show the timer? Redeploy the app if the triggers are gone. |
| `Site returning 5xx` | The router answered 5xx at least 3 times in 15 minutes. | `/admin/diagnostics` (a backend that is down gives 502) and the Web App log stream. |
| `Site plan CPU high`, `Site plan memory high` | `asp-fs-site-web` averaged over 85 % CPU or 90 % memory for 30 minutes. | Web App metrics for a traffic spike. A restart frees memory; a repeat means a leak or too small a plan. |
| `Azure resource unhealthy` | Azure Resource Health reports a resource as unavailable or degraded, and Azure caused it. | The named resource's **Resource health** page: cause and expected recovery. |
| `Azure service incident` | Azure Service Health reports an incident or security advisory for Sweden Central or a global service. | **Service Health** in the portal. |

Rules other than the last two send one e-mail when they fire and one when they resolve.
`Azure resource unhealthy` and `Azure service incident` send one e-mail per event.

## How each check works

### Outside checks, every 15 minutes

Application Insights standard tests in `ai-fs-platform`, run by Microsoft from West Europe
and North Europe. An alert needs **both** locations to fail, so one flaky test location
cannot raise it. Each test retries before it counts as failed, and waits up to 30 s (a cold
Flex Consumption app needs 3–7 s).

They bill per run: EUR 0.0006, so about EUR 3.50 a month per test at this pace. Fifteen
minutes is the slowest pace the test type offers, and it cannot follow a timetable. That is
why only what matters is tested this way (site, sign-in, platform API, Judge Paper Creator,
Protocol Generator) and the rest once a day.

### The daily check

The platform Function App's `daily_check` timer (04:30 UTC, after the nightly sweeps) GETs
each URL in its `DAILY_CHECK_TARGETS` app setting and logs one line per target:

```
Daily check: {"attempts":1,"ms":142,"ok":true,"reason":null,"status":200,"target":"gdpr-tool"}
```

A log alert keeps each target's latest result and fires while it is `ok: false`. Targets:
Score Modifier, the GDPR tool, and the FS Manager endpoint as FS Manager reaches it
(`https://api.figureskatingtools.com/api/health`: Front Door + WAF → API Management → the
listener). The banner generator has no backend of its own: it is static files on the router
plus the platform settings API, so the site and platform tests cover it.

The check runs inside the platform app, so it stops if that app does. Two things cover
that: the platform API's own 15-minute outside test, and the `Daily job silent - Platform
daily check` alert.

### Errors in an app

One log alert per Function App (platform, HOVTP listener, Judge Paper Creator, Score
Modifier, Protocol Generator), every 15 minutes over the last 30. It counts failed
operations: a request answered 5xx, a failed invocation, or an error-level line logged by
the app's own code. Three things are left out on purpose, because they are normal:

- The Functions host's own error lines, such as `Exception encountered while listening to
  EventStream`. Every app logs these on scale-in, on 6–15 days a month. Only lines whose
  category ends in `.User` (the app's own logging) count.
- `499`: the client hung up.
- `503` from the HOVTP listener: its kill switch (`HOVTP_ENABLED=false`) answering.

Thresholds: 1 for every app except the HOVTP listener at 5. In the 30 days before this was
set up, the other four apps had no failed operation at all. The listener answered `500`
forty times on five days, each time with `Unhandled HOVTP error: The server is busy`
(storage throttling under load).

The GDPR tool has no Application Insights on purpose, so it has no error rule: only the
daily check and Resource Health watch it.

### Daily jobs

Each job leaves one line a day; an alert fires when a job has left none for two days.

| Job | App | Line starts with |
| --- | --- | --- |
| Retention sweep, 03:00 UTC | platform | `Retention sweep (` |
| Daily check, 04:30 UTC | platform | `Daily check: ` |
| Auto-deletion, 04:00 UTC | Judge Paper Creator, Score Modifier, Protocol Generator | `Auto-deletion sweep complete` |

These strings are a contract with the alert rules: renaming a log line in a tool repo
needs the matching change in `infra/main.bicep`.

The window is two days rather than one so that an evaluation landing between a job running
and its line being ingested does not see an empty day. A newly deployed rule for a job that
has not run yet fires once and resolves after the job's first run.

### Azure's own view

- **Resource Health** for every resource in the site group, the four tool groups and, in
  prod, `rg-pub-shared-swc` (Front Door, API Management) and `rg-fs-dns`. Only events Azure
  initiated: a deploy restarting an app or someone stopping one is not reported.
- **Service Health**, prod only (the rule is subscription-wide): incidents and security
  advisories for Sweden Central and global services. Maintenance and retirement notices are
  not mailed.

## Changing things

| To | Change |
| --- | --- |
| Change who is mailed | GitHub environment variable `ALERT_EMAIL` on `prod`, then redeploy. |
| Pause the outside checks | `AVAILABILITY_TESTS_ENABLED=false` on the environment, then redeploy. The rules stay. |
| Move a daily target to a 15-minute test | In `infra/main.bicep`, move it from `dailyCheckTargets` to the `availabilityTests` list of the `monitoring` module. |
| Change an error threshold | `errorThreshold` of that app in `logTargets` (`infra/main.bicep`). |
| Change a pace, window or CPU/memory limit | The rule in `infra/modules/monitoring.bicep`. |
| Add a tool | One entry each in `availabilityTests` or `dailyCheckTargets`, `logTargets`, `heartbeats` and `resourceHealthGroupNames` (`infra/main.bicep`). |

A tool whose `FUNCTION_APP_URL_*` variable is not set in an environment is left out of every
check, so a missing tool does not fail the deploy. A tool whose URL is set must have its
resource group and workspace (`rg-fs-<tool>-<env>` / `log-fs-<tool>-<env>`), or the deploy
fails on the log rule.

## Verifying in test

Test deploys the availability tests switched off, because they bill per run. To see them
work: set `AVAILABILITY_TESTS_ENABLED=true` on the GitHub `test` environment, dispatch
`deploy-site.yml` with `environment=test`, look at **Availability** on `ai-fs-platform` in
`rg-fs-site-test`, then remove the variable and deploy again.

To see an alert fire, stop a test Function App for twenty minutes and watch
**Monitor → Alerts**; it resolves after the restart.

## Not covered

- Security monitoring: refused sign-ins, WAF blocks and admin actions raise no alert.
- Cost: there is no budget alert on the subscription.
- The eight "Failure Anomalies" smart-detector rules Azure created next to each Application
  Insights component point at an action group that no longer exists. They notify nobody and
  are left that way: the `Errors in <app>` rules replace them.
- The Performance Analyzer, until it has a prod environment.
