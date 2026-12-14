using '../main.bicep'

param resourceGroupName = 'rg-fs-site-prod'
param location = 'swedencentral'

// Apex. App Service verifies ownership with the `asuid` TXT record and routes
// via a plain A record holding the Web App's inbound VIP (Azure DNS ALIAS
// records cannot target App Service). The SWA-era `apexValidationToken` /
// `_dnsauth` TXT scheme is gone — delete that record at cutover.
//
// Set the GitHub environment variable SKIP_CUSTOM_DOMAIN=true to deploy on the
// default *.azurewebsites.net hostname only (migration step 1: new stack live
// alongside the untouched Static Web App). Clear it for the DNS cutover.
param customDomain = readEnvironmentVariable('SKIP_CUSTOM_DOMAIN', '') == 'true'
  ? ''
  : 'figureskatingtools.com'

// Supplied by the deploy workflow from GitHub environment secrets + vars. Read
// from the environment rather than passed on the command line so the shared
// secret never appears in a process argument list.
param proxySharedSecretPlatform = readEnvironmentVariable('PROXY_SHARED_SECRET_PLATFORM', '')

// Router proxy targets + their shared secrets. Part of the template so the Web
// App is never deployed without them (FUNCTION_APP_URL_PLATFORM comes from the
// platform Function App module inside the deployment, not from here). Empty
// defaults keep a first deploy working before the tool repos publish their URLs.
param functionAppUrlJudgepapers = readEnvironmentVariable('FUNCTION_APP_URL_JUDGEPAPERS', '')
param functionAppUrlScoremodifier = readEnvironmentVariable('FUNCTION_APP_URL_SCOREMODIFIER', '')
param functionAppUrlProtocolgenerator = readEnvironmentVariable('FUNCTION_APP_URL_PROTOCOLGENERATOR', '')
param functionAppUrlGdprtool = readEnvironmentVariable('FUNCTION_APP_URL_GDPRTOOL', '')

// Easy Auth provider the router's /signin redirects to. Unset GitHub var arrives
// as '' and means aad; change it together with the auth config (Entra External ID).
param authLoginProvider = readEnvironmentVariable('AUTH_LOGIN_PROVIDER', 'aad')
param proxySharedSecretJudgepapers = readEnvironmentVariable('PROXY_SHARED_SECRET_JUDGEPAPERS', '')
param proxySharedSecretScoremodifier = readEnvironmentVariable('PROXY_SHARED_SECRET_SCOREMODIFIER', '')
param proxySharedSecretProtocolgenerator = readEnvironmentVariable('PROXY_SHARED_SECRET_PROTOCOLGENERATOR', '')
param proxySharedSecretGdprtool = readEnvironmentVariable('PROXY_SHARED_SECRET_GDPRTOOL', '')

// Admins are whoever carries this app role (GitHub environment variable
// ADMIN_ROLE; unset = Site.Admin). There is no e-mail list.
param adminRole = readEnvironmentVariable('ADMIN_ROLE', '')

// Extra Entra tenants whose users may use the site (comma-separated), from the
// GitHub environment variable ALLOWED_TENANT_IDS, next to the External ID tenant,
// which is always allowed. Unset = that tenant only.
param allowedTenantIds = readEnvironmentVariable('ALLOWED_TENANT_IDS', '')

// Entra External ID (customer tenant), the only sign-in, from the GitHub
// environment variables EXTERNAL_TENANT_ID, AUTH_EXTERNAL_CLIENT_ID (both
// required) and AUTH_EXTERNAL_AUTHORITY_HOST. There is no secret here and there
// never will be: Easy Auth is credential-free (ID-token flow) — see
// infra/EXTERNAL-ID.md.
param externalTenantId = readEnvironmentVariable('EXTERNAL_TENANT_ID', '')
param externalClientId = readEnvironmentVariable('AUTH_EXTERNAL_CLIENT_ID', '')
param externalAuthorityHost = readEnvironmentVariable('AUTH_EXTERNAL_AUTHORITY_HOST', '')
// App role External ID users need (else the /no-access/ page). Unset = Site.Access.
param externalAccessRole = readEnvironmentVariable('EXTERNAL_ACCESS_ROLE', '')
// New External ID users are created (EXTERNAL_NEW_USERS_ENABLED; 'false' = a new
// identity gets 503 migration_pending instead).
param externalNewUsersEnabled = readEnvironmentVariable('EXTERNAL_NEW_USERS_ENABLED', 'true') != 'false'

// System-assigned principal ids of the tool Function Apps, for read access to
// the shared competition-data container. Empty entries are ignored, so this
// works before the tool repos have been reduced (workstream 6).
param toolFunctionPrincipalIds = [
  readEnvironmentVariable('TOOL_PRINCIPAL_ID_JUDGEPAPERS', '')
  readEnvironmentVariable('TOOL_PRINCIPAL_ID_SCOREMODIFIER', '')
  readEnvironmentVariable('TOOL_PRINCIPAL_ID_PROTOCOLGENERATOR', '')
]

// HOVTP listener (FS Manager push endpoint). Off in prod until it has been proven
// in test — set the GitHub environment variable HOVTP_ENABLED=true to turn it on.
param hovtpEnabled = readEnvironmentVariable('HOVTP_ENABLED', 'false') == 'true'

// Platform retention sweep: purges from day one — the privacy notice promises
// deletion 60 days after creation. The GitHub environment variable
// RETENTION_PURGE_ENABLED=false is the kill switch (dry-run logging only); the
// workflow always exports it, so an unset variable arrives as '' and stays on.
param retentionPurgeEnabled = readEnvironmentVariable('RETENTION_PURGE_ENABLED', 'true') != 'false'
param hovtpEnvironment = 'Production'

// Prod is published as https://api.figureskatingtools.com — Front Door Premium
// + WAF -> API Management -> the listener, live and verified (OPTIONS answers
// 200), with FS Manager repointed at it. Measured X-Forwarded-For at the
// function:
//   <FS Manager IP>, <Front Door IP>:<port>, <Front Door IP>, <APIM outbound IP>:<port>
// Front Door appends the client, APIM v2 appends two and App Service appends
// the socket peer, so the sender is the 4th entry from the right: 3 hops. At 0
// every message was attributed to APIM's outbound IP and accepting one source
// would have trusted all of them.
param hovtpTrustedProxyHops = 3

// The value APIM injects as X-Proxy-Secret, so the raw *.azurewebsites.net
// hostname stops being a way around the proxy chain. Owned by the publishing
// layer:
//   terraform -chdir=infra output -raw fs_hovtp_proxy_secret   (../azure-publishing)
// copied into this environment's GitHub secret PROXY_SHARED_SECRET_HOVTP.
// That secret is NOT set yet, so this resolves to '' and the listener's gate
// keeps failing open exactly as it does today — wiring it up here enforces
// nothing on its own. Adding the GitHub secret is the one step that turns
// enforcement on, and the `proxyHeader` field in the listener's log record is
// how to see beforehand who would be refused.
param hovtpProxySharedSecret = readEnvironmentVariable('PROXY_SHARED_SECRET_HOVTP', '')

// --- Monitoring (modules/monitoring.bicep, infra/MONITORING.md) ---
// Where alerts are e-mailed: the GitHub environment variable ALERT_EMAIL, kept
// out of this public repository. Unset = the rules still fire and show in the
// portal, but nobody is mailed.
param alertEmail = readEnvironmentVariable('ALERT_EMAIL', '')

// The 15-minute availability tests bill per run (about EUR 3.50 a month each).
// On in prod; the GitHub environment variable AVAILABILITY_TESTS_ENABLED=false
// pauses them without removing the rules.
param availabilityTestsEnabled = readEnvironmentVariable('AVAILABILITY_TESTS_ENABLED', 'true') != 'false'

// The FS Manager endpoint as FS Manager reaches it (Front Door + WAF -> API
// Management -> the listener), checked once a day by the platform app.
param hovtpPublicHealthUrl = 'https://api.figureskatingtools.com/api/health'

// Shared by both environments, so only prod watches them: the publishing layer
// (Front Door, API Management) and the DNS zone.
param sharedInfraResourceGroupNames = [
  'rg-pub-shared-swc'
  'rg-fs-dns'
]

// Azure Service Health incidents for Sweden Central and global services.
// Subscription-wide, and test shares the subscription, so prod only.
param serviceHealthAlertEnabled = true
