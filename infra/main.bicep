targetScope = 'subscription'

// figureskatingtools.com — one domain, one Web App.
//
// The site resource group holds:
//   * the router Web App (asp-fs-site-web B1 Linux + app-fs-site-*) behind
//     Easy Auth signing in through Entra External ID, credential-free
//   * the platform Function App (competitions registry) + its storage
// The shared DNS zone lives in its own persistent resource group and is
// create-or-update idempotent across environments.

param location string = 'swedencentral'
param resourceGroupName string = ''

@description('Custom domain for this environment. Empty = deploy on the default *.azurewebsites.net hostname only (used during migration, before the DNS cutover).')
param customDomain string = ''

@description('Resource group that holds the single shared DNS zone. Persistent + shared by every environment; not torn down with a test env.')
param dnsResourceGroupName string = 'rg-fs-dns'

@description('The DNS zone / apex domain name.')
param dnsZoneName string = 'figureskatingtools.com'

@description('Shared secret the router sends to the platform Function App as X-Proxy-Secret. Also written to the Web App so the router and the backend agree.')
@secure()
param proxySharedSecretPlatform string = ''

// Router proxy targets. The tool Function Apps live in their own repos, so their
// URLs come in as GitHub environment vars; the platform Function App's URL is
// taken from its module output below (same deployment). Carried in the template
// so the Web App is never deployed without them — see modules/webapp.bicep.

@description('Base URL of the judgepapers Function App (fs-judgepapers repo). Empty = that tool\'s API proxies 502 until it is set.')
param functionAppUrlJudgepapers string = ''

@description('Base URL of the scoremodifier Function App (fs-scoremodifier repo).')
param functionAppUrlScoremodifier string = ''

@description('Base URL of the protocolgenerator Function App (fs-protocolgenerator repo).')
param functionAppUrlProtocolgenerator string = ''

@description('Easy Auth provider for the router\'s /signin redirect (AUTH_LOGIN_PROVIDER app setting). Default aad.')
param authLoginProvider string = 'aad'

@description('Base URL of the GDPR removal tool Function App (fs-gdpr-tool repo) — the /tools/gdpr/api/* proxy target.')
param functionAppUrlGdprtool string = ''

@description('Shared secret the router sends to the judgepapers Function App.')
@secure()
param proxySharedSecretJudgepapers string = ''

@description('Shared secret the router sends to the scoremodifier Function App.')
@secure()
param proxySharedSecretScoremodifier string = ''

@description('Shared secret the router sends to the protocolgenerator Function App.')
@secure()
param proxySharedSecretProtocolgenerator string = ''

@description('Shared secret the router sends to the GDPR removal tool Function App.')
@secure()
param proxySharedSecretGdprtool string = ''

@description('System-assigned principal ids of the tool Function Apps that need read access to competition-data. May be empty on a first deploy.')
param toolFunctionPrincipalIds array = []

@description('true = the platform retention_sweep purges competitions past their deletion date; false = dry-run (logs only) — the kill switch. See modules/platform-function.bicep.')
param retentionPurgeEnabled bool = true

@description('App role that makes a user an admin (GitHub variable ADMIN_ROLE; empty = Site.Admin). The router serves /admin/ and gates /api/manage/* on it and tells the platform via X-Forwarded-User-Admin; there is no e-mail list.')
param adminRole string = ''

@description('Comma-separated extra Entra tenant ids whose users may use the site (GitHub variable ALLOWED_TENANT_IDS), next to the External ID tenant, which is always allowed. Empty = that tenant only. Written to both the router (403 tenant_not_allowed for anyone else) and the platform Function App (which checks again).')
param allowedTenantIds string = ''

// Entra External ID (customer tenant), the site's only sign-in. All from GitHub
// vars; the workflow refuses a deploy without the tenant and client id, and
// webapp.bicep's @minLength refuses an empty one. There is deliberately no
// secret param: Easy Auth is credential-free (ID-token flow, infra/EXTERNAL-ID.md).
@description('Entra External ID tenant id (GitHub var EXTERNAL_TENANT_ID). Easy Auth signs in through it; always allowed, and handed to the router and the platform as EXTERNAL_TENANT_IDS.')
param externalTenantId string

@description('true = a new External ID identity becomes a new platform user (GitHub var EXTERNAL_NEW_USERS_ENABLED; default on); false = 503 migration_pending.')
param externalNewUsersEnabled bool = true

@description('Client id of the Entra External ID app registration (GitHub var AUTH_EXTERNAL_CLIENT_ID), the Easy Auth client.')
param externalClientId string

@description('Authority host of the external tenant (GitHub var AUTH_EXTERNAL_AUTHORITY_HOST), e.g. <tenantId>.ciamlogin.com.')
param externalAuthorityHost string = ''

@description('App role an External ID identity needs to use the site (GitHub var EXTERNAL_ACCESS_ROLE). Empty = Site.Access.')
param externalAccessRole string = ''

var normalizedExternalTenantId = toLower(trim(externalTenantId))

// The External ID tenant, plus any extra tenants ALLOWED_TENANT_IDS names.
var extraAllowedTenantIds = toLower(replace(allowedTenantIds, ' ', ''))
var effectiveAllowedTenantIds = empty(extraAllowedTenantIds)
  ? normalizedExternalTenantId
  : contains(split(extraAllowedTenantIds, ','), normalizedExternalTenantId)
      ? extraAllowedTenantIds
      : '${extraAllowedTenantIds},${normalizedExternalTenantId}'

@description('Kill switch for the HOVTP listener. false = the app is still deployed but answers every request 503 (see modules/hovtp-function.bicep).')
param hovtpEnabled bool = true

@description('Environment the HOVTP listener reports to FS Manager.')
@allowed([
  'Test'
  'Production'
])
param hovtpEnvironment string = 'Test'

@description('Reverse proxies we own in front of the HOVTP listener. 3 when it is published through Front Door + WAF -> API Management (test), 0 when FS Manager posts straight at the Function App (prod, for now). See modules/hovtp-function.bicep.')
param hovtpTrustedProxyHops int = 0

@description('Shared secret API Management injects as X-Proxy-Secret on forwarded HOVTP requests. Empty = the listener accepts direct callers (gate off).')
@secure()
param hovtpProxySharedSecret string = ''

// --- Monitoring (modules/monitoring.bicep, runbook infra/MONITORING.md) ----------

@description('Where alerts are e-mailed (GitHub variable ALERT_EMAIL, set on prod only). Empty = rules fire and show in the portal, nobody is mailed.')
param alertEmail string = ''

@description('true = the 15-minute availability tests run (GitHub variable AVAILABILITY_TESTS_ENABLED). They bill per run: on in prod, off in test outside a verification.')
param availabilityTestsEnabled bool = true

@description('Public health URL of the HOVTP listener behind Front Door + API Management, checked once a day. Empty = not checked.')
param hovtpPublicHealthUrl string = ''

@description('Resource groups outside the per-environment pattern that Resource Health also watches (the publishing layer, the DNS zone). Prod only: they are shared.')
param sharedInfraResourceGroupNames array = []

@description('true = alert on Azure Service Health incidents. Subscription-wide and both environments share the subscription, so prod only.')
param serviceHealthAlertEnabled bool = false

// rg-fs-site-<env> -> <env>; the tool repos use the same suffix
// (rg-fs-judgepapers-<env> / log-fs-judgepapers-<env>).
var environmentName = last(split(resourceGroupName, '-'))

// The tools are deployed from their own repos; a tool whose URL is not set in
// this environment is left out of every check instead of failing the deploy.
var hasJudgepapers = !empty(functionAppUrlJudgepapers)
var hasScoremodifier = !empty(functionAppUrlScoremodifier)
var hasProtocolgenerator = !empty(functionAppUrlProtocolgenerator)
var hasGdprtool = !empty(functionAppUrlGdprtool)

// Checked once a day by the platform app's daily_check timer: what does not
// need a 15-minute test. (The banner generator has no backend of its own.)
var dailyCheckTargets = concat(
  hasScoremodifier ? [{ name: 'scoremodifier', url: '${functionAppUrlScoremodifier}/api/health' }] : [],
  hasGdprtool ? [{ name: 'gdpr-tool', url: '${functionAppUrlGdprtool}/api/health' }] : [],
  empty(hovtpPublicHealthUrl) ? [] : [{ name: 'fsm-endpoint', url: hovtpPublicHealthUrl }]
)

var toolWorkspaceType = 'Microsoft.OperationalInsights/workspaces'
var judgepapersWorkspaceId = resourceId(subscription().subscriptionId, 'rg-fs-judgepapers-${environmentName}', toolWorkspaceType, 'log-fs-judgepapers-${environmentName}')
var scoremodifierWorkspaceId = resourceId(subscription().subscriptionId, 'rg-fs-scoremodifier-${environmentName}', toolWorkspaceType, 'log-fs-scoremodifier-${environmentName}')
var protocolsWorkspaceId = resourceId(subscription().subscriptionId, 'rg-fs-protocols-${environmentName}', toolWorkspaceType, 'log-fs-protocols-${environmentName}')

// The tools' nightly sweep ends with this line (shared by all three repos).
var toolSweepLine = 'Auto-deletion sweep complete'

var resourceHealthGroupNames = concat(
  [resourceGroupName],
  hasJudgepapers ? ['rg-fs-judgepapers-${environmentName}'] : [],
  hasScoremodifier ? ['rg-fs-scoremodifier-${environmentName}'] : [],
  hasProtocolgenerator ? ['rg-fs-protocols-${environmentName}'] : [],
  hasGdprtool ? ['rg-fs-gdpr-${environmentName}'] : [],
  sharedInfraResourceGroupNames
)

// Per-environment site resource group.
resource rg 'Microsoft.Resources/resourceGroups@2021-04-01' = {
  name: resourceGroupName
  location: location
}

// Shared DNS resource group. Created (idempotently) by every environment so the zone
// exists regardless of which environment deploys first, and survives test teardown.
resource dnsRg 'Microsoft.Resources/resourceGroups@2021-04-01' = {
  name: dnsResourceGroupName
  location: location
}

// --- Router Web App -------------------------------------------------------------

module webApp 'modules/webapp.bicep' = {
  scope: rg
  name: 'webAppDeployment'
  params: {
    location: location
    webAppName: 'app-fs-site-${uniqueString(rg.id)}'
    appServicePlanName: 'asp-fs-site-web'
    authLoginProvider: authLoginProvider
    externalClientId: trim(externalClientId)
    externalTenantId: normalizedExternalTenantId
    externalAuthorityHost: trim(externalAuthorityHost)
    externalTenantIds: normalizedExternalTenantId
    externalAccessRole: externalAccessRole
    // The platform Function App is created by this same deployment, so its URL
    // comes straight from the module output (forward reference — Bicep orders
    // the modules by this dependency). The tool Function Apps are deployed from
    // their own repos and are passed in as parameters.
    functionAppUrlPlatform: platformFunction.outputs.functionAppUrl
    functionAppUrlJudgepapers: functionAppUrlJudgepapers
    functionAppUrlScoremodifier: functionAppUrlScoremodifier
    functionAppUrlProtocolgenerator: functionAppUrlProtocolgenerator
    functionAppUrlGdprtool: functionAppUrlGdprtool
    proxySharedSecretPlatform: proxySharedSecretPlatform
    proxySharedSecretJudgepapers: proxySharedSecretJudgepapers
    proxySharedSecretScoremodifier: proxySharedSecretScoremodifier
    proxySharedSecretProtocolgenerator: proxySharedSecretProtocolgenerator
    proxySharedSecretGdprtool: proxySharedSecretGdprtool
    adminRole: adminRole
    allowedTenantIds: effectiveAllowedTenantIds
    // Probed by the router's admin diagnostics.
    hovtpHealthUrl: '${hovtpFunction.outputs.functionAppUrl}/api/health'
  }
}

// --- Platform backend (competitions registry) -----------------------------------

module platformStorage 'modules/platform-storage.bicep' = {
  scope: rg
  name: 'platformStorageDeployment'
  params: {
    location: location
    storageAccountName: 'stfsplat${uniqueString(rg.id)}'
  }
}

// The listener's own storage account. It is anonymous and internet-facing, so
// its Functions host state must not sit next to the platform app's deployment
// package — see modules/hovtp-storage.bicep.
module hovtpStorage 'modules/hovtp-storage.bicep' = {
  scope: rg
  name: 'hovtpStorageDeployment'
  params: {
    location: location
    storageAccountName: 'stfshovtp${uniqueString(rg.id)}'
  }
}

module platformFunction 'modules/platform-function.bicep' = {
  scope: rg
  name: 'platformFunctionDeployment'
  params: {
    location: location
    functionAppName: 'func-fs-platform-${uniqueString(rg.id)}'
    appServicePlanName: 'asp-fs-platform'
    appInsightsName: 'ai-fs-platform'
    // rg-fs-site-<env> -> log-fs-platform-<env>
    logAnalyticsWorkspaceName: 'log-fs-platform-${last(split(resourceGroupName, '-'))}'
    storageAccountName: platformStorage.outputs.storageAccountName
    deploymentContainerUrl: platformStorage.outputs.deploymentContainerUrl
    dataContainerName: platformStorage.outputs.dataContainerName
    proxySharedSecret: proxySharedSecretPlatform
    retentionPurgeEnabled: retentionPurgeEnabled
    clockTableName: platformStorage.outputs.clockTableName
    adminLogTableName: platformStorage.outputs.adminLogTableName
    usersTableName: platformStorage.outputs.usersTableName
    userIdentitiesTableName: platformStorage.outputs.userIdentitiesTableName
    competitionAccessTableName: platformStorage.outputs.competitionAccessTableName
    allowedTenantIds: effectiveAllowedTenantIds
    externalTenantIds: normalizedExternalTenantId
    externalNewUsersEnabled: externalNewUsersEnabled
    // Informational copy for the admin diagnostics; the listener's own
    // setting (below) is the one that switches it.
    hovtpEnabled: hovtpEnabled
    dailyCheckTargets: string(dailyCheckTargets)
  }
}

module platformRoleAssignment 'modules/platform-roleassignment.bicep' = {
  scope: rg
  name: 'platformRoleAssignmentDeployment'
  params: {
    storageAccountName: platformStorage.outputs.storageAccountName
    functionPrincipalId: platformFunction.outputs.functionPrincipalId
  }
}

// --- HOVTP listener (FS Manager push endpoint) ----------------------------------

// Separate Function App on purpose: the only anonymous, internet-facing surface
// of the platform, so it can be stopped or revoked without touching the site API.
// Own storage account, own plan, own identity; shares only the ai-fs-platform
// App Insights component and — through narrowly scoped RBAC below — the
// competition-data container and competitions table of the platform account.
module hovtpFunction 'modules/hovtp-function.bicep' = {
  scope: rg
  name: 'hovtpFunctionDeployment'
  params: {
    location: location
    functionAppName: 'func-fs-hovtp-${uniqueString(rg.id)}'
    appServicePlanName: 'asp-fs-hovtp'
    storageAccountName: hovtpStorage.outputs.storageAccountName
    deploymentContainerUrl: hovtpStorage.outputs.deploymentContainerUrl
    dataStorageAccountName: platformStorage.outputs.storageAccountName
    appInsightsConnectionString: platformFunction.outputs.appInsightsConnectionString
    dataContainerName: platformStorage.outputs.dataContainerName
    hovtpEnabled: hovtpEnabled
    hovtpEnvironment: hovtpEnvironment
    hovtpTrustedProxyHops: hovtpTrustedProxyHops
    hovtpProxySharedSecret: hovtpProxySharedSecret
  }
}

// Account-scoped Blob Data Contributor on the listener's OWN account only: the
// Functions host creates azure-webjobs-hosts/-secrets itself, which
// container-scoped RBAC cannot do. That account holds nothing but host state
// and the listener's deployment package, so the wide scope costs nothing.
module hovtpHostRoleAssignment 'modules/hovtp-host-roleassignment.bicep' = {
  scope: rg
  name: 'hovtpHostRoleAssignmentDeployment'
  params: {
    storageAccountName: hovtpStorage.outputs.storageAccountName
    functionPrincipalId: hovtpFunction.outputs.functionPrincipalId
  }
}

// Everything the listener may touch in the PLATFORM account: the
// `competition-data` container and the `competitions` table, each scoped to the
// child resource — no account-scoped role, so `app-package` (the platform app's
// deployment zip) is out of reach. Replaces the old account-scoped
// hovtpRoleAssignment; incremental deployment does not delete that one, so see
// infra/MIGRATION.md for the manual removal.
module hovtpDataAccess 'modules/hovtp-data-access.bicep' = {
  scope: rg
  name: 'hovtpDataAccessDeployment'
  params: {
    storageAccountName: platformStorage.outputs.storageAccountName
    dataContainerName: platformStorage.outputs.dataContainerName
    functionPrincipalId: hovtpFunction.outputs.functionPrincipalId
  }
}

// Cross-tool read access: the competition-data container (shared file pool),
// the retentionclock table (the platform retention clock the tools follow —
// never the registry's competitions table) and the access model tables
// useridentities + competitionaccess (never users, which holds e-mails), each
// scoped to the child resource. No-op until the TOOL_PRINCIPAL_ID_* GitHub
// env vars are populated.
module sharedDataAccess 'modules/shared-data-access.bicep' = {
  scope: rg
  name: 'sharedDataAccessDeployment'
  params: {
    storageAccountName: platformStorage.outputs.storageAccountName
    dataContainerName: platformStorage.outputs.dataContainerName
    clockTableName: platformStorage.outputs.clockTableName
    userIdentitiesTableName: platformStorage.outputs.userIdentitiesTableName
    competitionAccessTableName: platformStorage.outputs.competitionAccessTableName
    toolPrincipalIds: toolFunctionPrincipalIds
  }
}

// --- DNS + custom domain --------------------------------------------------------

// Single zone for the whole apex + every subdomain. Each environment declares only its
// own record set; incremental deployments leave all other records (other envs, the
// tool CNAMEs, MX, etc.) untouched.
module dns 'modules/dns.bicep' = {
  scope: dnsRg
  name: 'dnsDeployment'
  params: {
    zoneName: dnsZoneName
    customDomain: customDomain
    webAppInboundIpAddress: webApp.outputs.inboundIpAddress
    webAppDefaultHostname: webApp.outputs.webAppDefaultHostName
    domainVerificationId: webApp.outputs.customDomainVerificationId
  }
}

// Bind the custom domain only after the DNS records exist: App Service validation
// reads public DNS, so the A/CNAME + asuid TXT records must already resolve.
module webAppCustomDomain 'modules/webapp-customdomain.bicep' = if (!empty(customDomain)) {
  scope: rg
  name: 'customDomainDeployment'
  params: {
    webAppName: webApp.outputs.webAppName
    customDomain: customDomain
    appServicePlanId: webApp.outputs.appServicePlanId
    location: location
  }
  dependsOn: [
    dns
  ]
}

// --- Monitoring -----------------------------------------------------------------

// One action group and every alert rule. What each rule means and what to look
// at first is in infra/MONITORING.md.
var siteBaseUrl = empty(customDomain) ? 'https://${webApp.outputs.webAppDefaultHostName}' : 'https://${customDomain}'

module monitoring 'modules/monitoring.bicep' = {
  scope: rg
  name: 'monitoringDeployment'
  params: {
    location: location
    environmentName: environmentName
    alertEmail: trim(alertEmail)
    availabilityTestsEnabled: availabilityTestsEnabled
    appInsightsId: platformFunction.outputs.appInsightsId
    webAppId: webApp.outputs.webAppId
    appServicePlanId: webApp.outputs.appServicePlanId
    platformWorkspaceId: platformFunction.outputs.logAnalyticsWorkspaceId
    // What matters is tested every 15 minutes from outside; the rest once a day
    // (dailyCheckTargets above).
    availabilityTests: concat(
      [
        {
          key: 'site'
          title: 'Site'
          url: '${siteBaseUrl}/health'
          certificateCheck: true
          hint: 'The router Web App does not answer ${siteBaseUrl}/health, or its certificate has under 14 days left. Check the Web App, the DNS records and the managed certificate.'
        }
        {
          key: 'signin'
          title: 'Sign-in'
          url: '${siteBaseUrl}/signin?return=/'
          followRedirects: true
          contentMatch: 'Sign in to your account'
          certificateCheck: true
          hint: '${siteBaseUrl}/signin no longer ends on the External ID sign-in page. The chain is router -> Easy Auth -> the login host (Front Door) -> Entra External ID; open it in a private window to see where it stops.'
        }
        {
          key: 'platform'
          title: 'Platform API'
          url: '${platformFunction.outputs.functionAppUrl}/api/health'
          hint: 'The platform Function App (competition registry) does not answer /api/health. Every tool depends on it. Open /admin/diagnostics and the Function App in the portal.'
        }
      ],
      hasJudgepapers
        ? [
            {
              key: 'judgepapers'
              title: 'Judge Paper Creator'
              url: '${functionAppUrlJudgepapers}/api/health'
              hint: 'The Judge Paper Creator Function App does not answer /api/health. Open /admin/diagnostics and the Function App in the portal; a failed deploy is the usual cause.'
            }
          ]
        : [],
      hasProtocolgenerator
        ? [
            {
              key: 'protocolgenerator'
              title: 'Protocol Generator'
              url: '${functionAppUrlProtocolgenerator}/api/health'
              hint: 'The Protocol Generator Function App does not answer /api/health. Open /admin/diagnostics and the Function App in the portal; a failed deploy is the usual cause.'
            }
          ]
        : []
    )
    // Thresholds: none of these apps had a failed operation in 30 days, except
    // the listener, which sees storage-throttling bursts (infra/MONITORING.md).
    logTargets: concat(
      [
        {
          key: 'platform'
          title: 'Platform API'
          workspaceId: platformFunction.outputs.logAnalyticsWorkspaceId
          rolePrefix: 'func-fs-platform'
          errorThreshold: 1
        }
        {
          key: 'hovtp'
          title: 'HOVTP listener'
          workspaceId: platformFunction.outputs.logAnalyticsWorkspaceId
          rolePrefix: 'func-fs-hovtp'
          errorThreshold: 5
        }
      ],
      hasJudgepapers
        ? [
            {
              key: 'judgepapers'
              title: 'Judge Paper Creator'
              workspaceId: judgepapersWorkspaceId
              rolePrefix: 'func-fs-judgepapers'
              errorThreshold: 1
            }
          ]
        : [],
      hasScoremodifier
        ? [
            {
              key: 'scoremodifier'
              title: 'Score Modifier'
              workspaceId: scoremodifierWorkspaceId
              rolePrefix: 'func-fs-scoremodifier'
              errorThreshold: 1
            }
          ]
        : [],
      hasProtocolgenerator
        ? [
            {
              key: 'protocolgenerator'
              title: 'Protocol Generator'
              workspaceId: protocolsWorkspaceId
              rolePrefix: 'func-fs-protocols'
              errorThreshold: 1
            }
          ]
        : []
    )
    heartbeats: concat(
      [
        {
          key: 'platform-sweep'
          title: 'Platform retention sweep'
          workspaceId: platformFunction.outputs.logAnalyticsWorkspaceId
          rolePrefix: 'func-fs-platform'
          messagePrefix: 'Retention sweep ('
        }
        {
          key: 'platform-daily-check'
          title: 'Platform daily check'
          workspaceId: platformFunction.outputs.logAnalyticsWorkspaceId
          rolePrefix: 'func-fs-platform'
          messagePrefix: 'Daily check: '
        }
      ],
      hasJudgepapers
        ? [
            {
              key: 'judgepapers-sweep'
              title: 'Judge Paper Creator clean-up'
              workspaceId: judgepapersWorkspaceId
              rolePrefix: 'func-fs-judgepapers'
              messagePrefix: toolSweepLine
            }
          ]
        : [],
      hasScoremodifier
        ? [
            {
              key: 'scoremodifier-sweep'
              title: 'Score Modifier clean-up'
              workspaceId: scoremodifierWorkspaceId
              rolePrefix: 'func-fs-scoremodifier'
              messagePrefix: toolSweepLine
            }
          ]
        : [],
      hasProtocolgenerator
        ? [
            {
              key: 'protocolgenerator-sweep'
              title: 'Protocol Generator clean-up'
              workspaceId: protocolsWorkspaceId
              rolePrefix: 'func-fs-protocols'
              messagePrefix: toolSweepLine
            }
          ]
        : []
    )
    resourceHealthScopes: map(resourceHealthGroupNames, name => subscriptionResourceId('Microsoft.Resources/resourceGroups', name))
    serviceHealthAlertEnabled: serviceHealthAlertEnabled
  }
}

output resourceGroupName string = rg.name
output webAppName string = webApp.outputs.webAppName
output webAppDefaultHostName string = webApp.outputs.webAppDefaultHostName
output webAppInboundIpAddress string = webApp.outputs.inboundIpAddress
output platformFunctionAppName string = platformFunction.outputs.functionAppName
output platformFunctionAppUrl string = platformFunction.outputs.functionAppUrl
output platformFunctionPrincipalId string = platformFunction.outputs.functionPrincipalId
output platformStorageAccountName string = platformStorage.outputs.storageAccountName
output hovtpStorageAccountName string = hovtpStorage.outputs.storageAccountName
output hovtpFunctionAppName string = hovtpFunction.outputs.functionAppName
output hovtpFunctionAppUrl string = hovtpFunction.outputs.functionAppUrl
output hovtpFunctionPrincipalId string = hovtpFunction.outputs.functionPrincipalId
// Surfaced so CI can run the listener smoke check (and stamp its
// X-HOVTP-Environment header) from what was actually deployed, instead of
// re-deriving the per-environment bicepparam defaults in shell.
output hovtpEnabled bool = hovtpEnabled
output retentionPurgeEnabled bool = retentionPurgeEnabled
output hovtpEnvironment string = hovtpEnvironment
output toolPrincipalsGranted int = sharedDataAccess.outputs.grantedCount
output customDomain string = customDomain
output dnsZoneName string = dnsZoneName
output dnsResourceGroupName string = dnsRg.name
output dnsNameServers array = dns.outputs.nameServers
output alertActionGroupName string = monitoring.outputs.actionGroupName
output alertEmailConfigured bool = monitoring.outputs.alertEmailConfigured
output availabilityTestsEnabled bool = availabilityTestsEnabled
