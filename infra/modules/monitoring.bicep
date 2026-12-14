// Monitoring for figureskatingtools.com: one action group and every alert rule
// that can e-mail the operator. Runbook: infra/MONITORING.md.
//
// Deployed into the site resource group. The log rules of the tool Function
// Apps are scoped to workspaces in the tools' own resource groups (their names
// are deterministic), so the tool repos carry no monitoring of their own.
//
// Thresholds were set against 30 days of prod data (2026-12); the reasoning for
// each filter is in the runbook. E-mails carry the rule name, an app or target
// name and a count: never log text, so no IP, e-mail or file name leaves Azure.

@description('Region of the web tests and log rules; must be the region of ai-fs-platform and the workspaces.')
param location string

@description('test | prod. Part of every resource name and e-mail subject.')
param environmentName string

@description('Where alerts are e-mailed. Empty = the action group has no receiver: rules still fire and show under Monitor > Alerts, nobody is mailed (the test environment).')
param alertEmail string = ''

@description('false = the availability tests are deployed but do not run. They bill per run, so test keeps them off outside a verification.')
param availabilityTestsEnabled bool = true

@description('Application Insights component (ai-fs-platform) that hosts the availability tests.')
param appInsightsId string

@description('Router Web App (Http5xx alert).')
param webAppId string

@description('Router App Service plan (CPU and memory alerts).')
param appServicePlanId string

@description('Log Analytics workspace behind ai-fs-platform; holds the daily check lines.')
param platformWorkspaceId string

type availabilityTestType = {
  @description('Short slug, part of the resource name.')
  key: string
  @description('Human name, part of the e-mail subject.')
  title: string
  url: string
  @description('Follow redirects to the final page (the sign-in chain).')
  followRedirects: bool?
  @description('Text the response must contain (case-sensitive).')
  contentMatch: string?
  @description('Also fail when the certificate is invalid or has under 14 days left. For our own host names.')
  certificateCheck: bool?
  @description('First thing to look at; printed in the alert e-mail.')
  hint: string
}

type logTargetType = {
  key: string
  title: string
  @description('Log Analytics workspace of the app.')
  workspaceId: string
  @description('Start of the Function App name (AppRoleName), e.g. func-fs-hovtp.')
  rolePrefix: string
  @description('Failed operations in 30 minutes that raise the alert.')
  errorThreshold: int
}

type heartbeatType = {
  key: string
  title: string
  workspaceId: string
  rolePrefix: string
  @description('Start of the log line the job writes once a day.')
  messagePrefix: string
}

@description('Microsoft-run outside checks, every 15 minutes from two European locations.')
param availabilityTests availabilityTestType[]

@description('Function Apps whose failed requests and error logs raise an alert.')
param logTargets logTargetType[]

@description('Daily jobs that must leave a log line.')
param heartbeats heartbeatType[]

@description('Resource group ids whose resources are watched through Azure Resource Health.')
param resourceHealthScopes string[]

@description('true = also alert on Azure Service Health incidents. Subscription-wide, so only one environment (prod) sets it.')
param serviceHealthAlertEnabled bool = false

var prefix = 'FST ${environmentName}'

// West Europe + North Europe. Two locations, alert when both fail: one flaky
// test location cannot raise an alert on its own.
var testLocations = [
  { Id: 'emea-nl-ams-azr' }
  { Id: 'emea-gb-db3-azr' }
]

// --- Action group ----------------------------------------------------------------

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-fs-${environmentName}'
  location: 'global'
  properties: {
    groupShortName: 'fs-${environmentName}'
    enabled: true
    emailReceivers: empty(alertEmail)
      ? []
      : [
          {
            name: 'operator'
            emailAddress: alertEmail
            useCommonAlertSchema: true
          }
        ]
  }
}

// --- Reachability: availability tests --------------------------------------------

resource webTests 'Microsoft.Insights/webtests@2022-06-15' = [
  for test in availabilityTests: {
    name: 'avail-fs-${environmentName}-${test.key}'
    location: location
    kind: 'standard'
    tags: {
      'hidden-link:${appInsightsId}': 'Resource'
    }
    properties: {
      SyntheticMonitorId: 'avail-fs-${environmentName}-${test.key}'
      Name: '${prefix} - ${test.title}'
      Description: test.hint
      Enabled: availabilityTestsEnabled
      Kind: 'standard'
      // 15 minutes is the slowest pace a standard test offers.
      Frequency: 900
      // Flex Consumption cold starts took 3-7 s when measured.
      Timeout: 30
      RetryEnabled: true
      Locations: testLocations
      Request: {
        RequestUrl: test.url
        HttpVerb: 'GET'
        ParseDependentRequests: false
        FollowRedirects: test.?followRedirects ?? false
      }
      ValidationRules: {
        ExpectedHttpStatusCode: 200
        SSLCheck: test.?certificateCheck ?? false
        SSLCertRemainingLifetimeCheck: (test.?certificateCheck ?? false) ? 14 : null
        ContentValidation: empty(test.?contentMatch)
          ? null
          : {
              ContentMatch: test.?contentMatch
              IgnoreCase: false
              PassIfTextFound: true
            }
      }
    }
  }
]

resource availabilityAlerts 'Microsoft.Insights/metricAlerts@2018-03-01' = [
  for (test, i) in availabilityTests: {
    name: '${prefix} - ${test.title} unreachable'
    location: 'global'
    properties: {
      description: test.hint
      severity: 1
      enabled: true
      scopes: [
        webTests[i].id
        appInsightsId
      ]
      evaluationFrequency: 'PT5M'
      // One test interval, as Azure's own availability alerts do.
      windowSize: 'PT15M'
      criteria: {
        'odata.type': 'Microsoft.Azure.Monitor.WebtestLocationAvailabilityCriteria'
        webTestId: webTests[i].id
        componentId: appInsightsId
        failedLocationCount: 2
      }
      autoMitigate: true
      actions: [
        {
          actionGroupId: actionGroup.id
        }
      ]
    }
  }
]

// --- Errors in the Function Apps -------------------------------------------------

// A failed operation is a request answered 5xx, a failed invocation, or an
// error the app's own code logged. Left out on purpose:
//   * the Functions host's own error lines (category not ending ".User"), e.g.
//     "Exception encountered while listening to EventStream" on every scale-in;
//   * 499, the client hanging up;
//   * 503 from the HOVTP listener, which is its kill switch answering.
// dcount(OperationId) counts a failed request and its error line once, and
// summarize without "by" always returns a row, so the alert resolves on 0.
var errorQuery = '''
union isfuzzy=true
  (AppRequests
    | where toint(ResultCode) >= 500 or (Success == false and ResultCode != "499")),
  (AppTraces
    | where SeverityLevel >= 3 and tostring(Properties.Category) endswith ".User")
| where AppRoleName startswith "__ROLE__"
| where not(AppRoleName startswith "func-fs-hovtp" and ResultCode == "503")
| summarize n = dcount(OperationId)
'''

resource errorAlerts 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [
  for target in logTargets: {
    name: '${prefix} - Errors in ${target.title}'
    location: location
    kind: 'LogAlert'
    properties: {
      displayName: '${prefix} - Errors in ${target.title}'
      description: 'Requests answered 5xx, failed invocations or error logs in ${target.rolePrefix}*. Look at AppRequests and AppTraces (SeverityLevel >= 3) in the app\'s Log Analytics workspace; runbook: infra/MONITORING.md.'
      severity: 2
      enabled: true
      scopes: [
        target.workspaceId
      ]
      evaluationFrequency: 'PT15M'
      // Twice the frequency, so a line that is ingested late is still seen.
      windowSize: 'PT30M'
      criteria: {
        allOf: [
          {
            query: replace(errorQuery, '__ROLE__', target.rolePrefix)
            timeAggregation: 'Total'
            metricMeasureColumn: 'n'
            operator: 'GreaterThanOrEqual'
            threshold: target.errorThreshold
            failingPeriods: {
              numberOfEvaluationPeriods: 1
              minFailingPeriodsToAlert: 1
            }
          }
        ]
      }
      autoMitigate: true
      actions: {
        actionGroups: [
          actionGroup.id
        ]
      }
    }
  }
]

// --- Daily jobs that went silent -------------------------------------------------

// Each job writes its line once a day. The window is two days, not one: an
// evaluation that lands between a job running and its line being ingested must
// not see an empty day.
var heartbeatQuery = '''
AppTraces
| where AppRoleName startswith "__ROLE__" and Message startswith "__PREFIX__"
| summarize n = count()
'''

resource heartbeatAlerts 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [
  for beat in heartbeats: {
    name: '${prefix} - Daily job silent - ${beat.title}'
    location: location
    kind: 'LogAlert'
    properties: {
      displayName: '${prefix} - Daily job silent - ${beat.title}'
      description: 'No "${beat.messagePrefix}" line from ${beat.rolePrefix}* for two days: the timer did not run. Check that the Function App is running and its timer triggers are listed; runbook: infra/MONITORING.md.'
      severity: 2
      enabled: true
      scopes: [
        beat.workspaceId
      ]
      evaluationFrequency: 'PT6H'
      windowSize: 'P2D'
      criteria: {
        allOf: [
          {
            query: replace(replace(heartbeatQuery, '__ROLE__', beat.rolePrefix), '__PREFIX__', beat.messagePrefix)
            timeAggregation: 'Total'
            metricMeasureColumn: 'n'
            operator: 'LessThan'
            threshold: 1
            failingPeriods: {
              numberOfEvaluationPeriods: 1
              minFailingPeriodsToAlert: 1
            }
          }
        ]
      }
      autoMitigate: true
      actions: {
        actionGroups: [
          actionGroup.id
        ]
      }
    }
  }
]

// --- Daily check (the platform app's daily_check timer) --------------------------

// One series per target holding its latest result, so the alert stays open
// until a later check passes instead of resolving when the line ages out.
var dailyCheckQuery = '''
AppTraces
| where AppRoleName startswith "func-fs-platform" and Message startswith "Daily check: {"
| extend d = parse_json(substring(Message, 13))
| summarize arg_max(TimeGenerated, d) by target = tostring(d.target)
| extend failing = iff(tobool(d.ok), 0, 1)
| project target, failing
'''

resource dailyCheckAlert 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = {
  name: '${prefix} - Daily check failed'
  location: location
  kind: 'LogAlert'
  properties: {
    displayName: '${prefix} - Daily check failed'
    description: 'The target named in this alert did not answer the platform app\'s morning check (3 attempts). Open /admin/diagnostics for its current state; runbook: infra/MONITORING.md.'
    severity: 1
    enabled: true
    scopes: [
      platformWorkspaceId
    ]
    evaluationFrequency: 'PT1H'
    windowSize: 'P2D'
    criteria: {
      allOf: [
        {
          query: dailyCheckQuery
          timeAggregation: 'Maximum'
          metricMeasureColumn: 'failing'
          dimensions: [
            {
              name: 'target'
              operator: 'Include'
              values: [
                '*'
              ]
            }
          ]
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    autoMitigate: true
    actions: {
      actionGroups: [
        actionGroup.id
      ]
    }
  }
}

// --- Router Web App resources ----------------------------------------------------

// Baseline: no 5xx at all in 30 days.
resource http5xxAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${prefix} - Site returning 5xx'
  location: 'global'
  properties: {
    description: 'The router Web App answered 5xx at least 3 times in 15 minutes: the router is failing or a backend it proxies to is down (502). Open /admin/diagnostics and the Web App log stream.'
    severity: 2
    enabled: true
    scopes: [
      webAppId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'http5xx'
          criterionType: 'StaticThresholdCriterion'
          metricNamespace: 'Microsoft.Web/sites'
          metricName: 'Http5xx'
          timeAggregation: 'Total'
          operator: 'GreaterThanOrEqual'
          threshold: 3
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

// Baseline: hourly average peaks at 27 %.
resource cpuAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${prefix} - Site plan CPU high'
  location: 'global'
  properties: {
    description: 'The router App Service plan averaged over 85 % CPU for 30 minutes (normal: under 30 %). Look for a traffic spike or a looping request in the Web App metrics.'
    severity: 3
    enabled: true
    scopes: [
      appServicePlanId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT30M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'cpu'
          criterionType: 'StaticThresholdCriterion'
          metricNamespace: 'Microsoft.Web/serverfarms'
          metricName: 'CpuPercentage'
          timeAggregation: 'Average'
          operator: 'GreaterThan'
          threshold: 85
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

// Baseline: averages 72 %, hourly average peaks at 77 %.
resource memoryAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${prefix} - Site plan memory high'
  location: 'global'
  properties: {
    description: 'The router App Service plan averaged over 90 % memory for 30 minutes (normal: about 72 %). A restart of the Web App frees it; a repeat means a leak or a plan that is too small.'
    severity: 3
    enabled: true
    scopes: [
      appServicePlanId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT30M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'memory'
          criterionType: 'StaticThresholdCriterion'
          metricNamespace: 'Microsoft.Web/serverfarms'
          metricName: 'MemoryPercentage'
          timeAggregation: 'Average'
          operator: 'GreaterThan'
          threshold: 90
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

// --- Azure's own view: Resource Health and Service Health ------------------------

// Platform-initiated only: a deploy restarting an app or someone stopping one
// on purpose is not an incident.
resource resourceHealthAlert 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: '${prefix} - Azure resource unhealthy'
  location: 'global'
  properties: {
    description: 'Azure Resource Health reports the resource named in this alert as unavailable or degraded. Open its Resource health page for the cause and expected recovery.'
    enabled: true
    scopes: resourceHealthScopes
    condition: {
      allOf: [
        {
          field: 'category'
          equals: 'ResourceHealth'
        }
        {
          anyOf: [
            {
              field: 'properties.currentHealthStatus'
              equals: 'Unavailable'
            }
            {
              field: 'properties.currentHealthStatus'
              equals: 'Degraded'
            }
          ]
        }
        {
          anyOf: [
            {
              field: 'properties.cause'
              equals: 'PlatformInitiated'
            }
          ]
        }
        {
          anyOf: [
            {
              field: 'status'
              equals: 'Active'
            }
          ]
        }
      ]
    }
    actions: {
      actionGroups: [
        {
          actionGroupId: actionGroup.id
        }
      ]
    }
  }
}

// Outages and security advisories only (no maintenance or retirement notices),
// for the region everything runs in plus Azure's global services (Front Door,
// DNS, Entra). No service filter: a misspelt service name would silence it.
resource serviceHealthAlert 'Microsoft.Insights/activityLogAlerts@2020-10-01' = if (serviceHealthAlertEnabled) {
  name: '${prefix} - Azure service incident'
  location: 'global'
  properties: {
    description: 'Azure Service Health reports an incident or security advisory for Sweden Central or a global service. Open Service Health in the portal for the affected services.'
    enabled: true
    scopes: [
      subscription().id
    ]
    condition: {
      allOf: [
        {
          field: 'category'
          equals: 'ServiceHealth'
        }
        {
          anyOf: [
            {
              field: 'properties.incidentType'
              equals: 'Incident'
            }
            {
              field: 'properties.incidentType'
              equals: 'Security'
            }
          ]
        }
        {
          field: 'properties.impactedServices[*].ImpactedRegions[*].RegionName'
          containsAny: [
            'Sweden Central'
            'Global'
          ]
        }
      ]
    }
    actions: {
      actionGroups: [
        {
          actionGroupId: actionGroup.id
        }
      ]
    }
  }
}

output actionGroupName string = actionGroup.name
output availabilityTestCount int = length(availabilityTests)
output alertEmailConfigured bool = !empty(alertEmail)
