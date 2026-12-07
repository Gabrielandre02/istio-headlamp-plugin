import { expect, Page, test } from '@playwright/test';

/**
 * Checks against the sample mesh from dev/sample-istio-config.yaml: an ambient
 * `shop` namespace behind `shop-waypoint`, a sidecar `legacy` namespace, and
 * policies built to hit the L7 enforcement cases.
 *
 * These cover what unit tests cannot: that the plugin loads into a real
 * Headlamp, reads a real API server, and puts its sections on Headlamp's own
 * pages.
 */

const CLUSTER = process.env.HEADLAMP_CLUSTER ?? 'kind-istio-dev';
// Relative, so the path stays under a base URL such as /headlamp/.
const go = (page: Page, path: string) => page.goto(`c/${CLUSTER}${path}`);

/** The Istio section Headlamp's own detail pages get from the plugin. */
const istioSection = (page: Page) =>
  page
    .getByRole('heading', { name: 'Istio', exact: true })
    .locator('xpath=ancestor::*[.//table][1]');

test('the sidebar lists the Istio section', async ({ page }) => {
  await go(page, '/');
  const nav = page.getByRole('navigation');
  await nav.getByText('Istio', { exact: true }).click();
  await expect(nav.getByText('Mesh Overview', { exact: true })).toBeVisible();
  await expect(nav.getByText('Waypoints', { exact: true })).toBeVisible();
});

test('mesh overview reports ambient and sidecar namespaces', async ({ page }) => {
  await go(page, '/istio');
  await expect(page.getByRole('heading', { name: 'Istio mesh overview' })).toBeVisible();
  await expect(page.getByText('Ambient + sidecar')).toBeVisible();
  const enrolment = page.getByRole('row').filter({ hasText: 'shop-waypoint' }).first();
  await expect(enrolment).toContainText('Ambient');
});

test('VirtualService detail renders the spec without the editor', async ({ page }) => {
  await go(page, '/istio/virtualservices/shop/reviews');
  await expect(page.getByText('VirtualService: reviews')).toBeVisible();
  await expect(page.getByText(/HTTP routes/)).toBeVisible();
  await expect(page.getByText('Full spec')).toBeVisible();
  // The route table must use the match operator and show the share, not just raw weights.
  await expect(page.getByText('header x-env exact: "canary"')).toBeVisible();
  await expect(page.getByText('URI prefix: "/api/"')).toBeVisible();
  await expect(page.getByText('90% share (weight 90)')).toBeVisible();
  await expect(page.getByText('10% share (weight 10)')).toBeVisible();
});

test('DestinationRule detail renders traffic policy and subsets', async ({ page }) => {
  await go(page, '/istio/destinationrules/shop/reviews');
  await expect(page.getByRole('heading', { name: 'Traffic policy' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Subsets/ })).toBeVisible();
});

// The full spec leads with the tree and offers YAML behind the toggle, for
// reading the document as written and copying it back out.
test('Full spec shows the tree and switches to YAML', async ({ page }) => {
  await go(page, '/istio/virtualservices/shop/reviews');
  await expect(page.getByText('Full spec')).toBeVisible();
  await expect(page.getByText('[0] canary')).toBeVisible();

  await page.getByRole('button', { name: 'YAML' }).click();
  await expect(page.locator('pre').filter({ hasText: 'hosts:' }).first()).toContainText(
    'reviews.shop.svc.cluster.local'
  );

  await page.getByRole('button', { name: 'Tree' }).click();
  await expect(page.getByText('[0] canary')).toBeVisible();
});

// The mesh default lives in a ConfigMap, not in ProxyConfig resources, and the
// page was empty on clusters configured entirely through that ConfigMap.
test('Proxy Configs shows the mesh default and the overrides', async ({ page }) => {
  await go(page, '/istio/proxyconfigs');
  await expect(page.getByRole('heading', { name: 'Mesh default' })).toBeVisible();
  await expect(page.getByText('istiod.istio-system.svc:15012')).toBeVisible();
  await expect(page.getByText('istio-system/istio')).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Overrides (ProxyConfig)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'shop-proxy' })).toBeVisible();
});

test('an L7 policy whose Service has no waypoint is flagged as unenforced', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/orders-l7-unenforced');
  await expect(page.getByText('This policy is not enforced for these Services')).toBeVisible();
});

// ztunnel drops a DENY rule's HTTP attributes, so one with nothing else blocks
// nothing. The page once said "ztunnel will deny" here (#37).
test('a selector DENY policy with only L7 rules is shown as blocking nothing', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/block-legacy-paths');
  await expect(page.getByText('L7 — ztunnel blocks nothing')).toBeVisible();
  await expect(page.getByText('ztunnel enforces none of this DENY policy')).toBeVisible();
});

/** The "Enforcement layer" chip on an AuthorizationPolicy page. */
const enforcementChip = async (page: Page, path: string) => {
  await go(page, `/istio/authorizationpolicies/${path}`);
  // The header is a definition list: the chip is the term's next sibling.
  return page
    .getByText('Enforcement layer', { exact: true })
    .locator('xpath=following-sibling::*[1]');
};

// A selector policy is enforced by whatever carries its workloads: in a
// sidecar namespace that is the sidecars, even though the cluster runs ztunnel.
test('a selector policy in a sidecar namespace is left to the sidecars', async ({ page }) => {
  const chip = await enforcementChip(page, 'legacy/legacy-path-deny');
  await expect(chip).toContainText('L7 — enforced by sidecars');
  // Pods can pick their own data plane, so the page says what it judged from.
  await expect(page.getByText(/judged from the namespace labels/)).toBeVisible();
});

// Separate entries are OR'd: dropping the path-only one opens a gap rather
// than blocking more.
// Another rule may already cover the gap, so it is worded as possible.
test('a DENY path entry beside a port entry is shown as possibly missing parts', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-or-port');
  await expect(chip).toContainText('L7 — ztunnel may miss parts');
  await expect(page.getByText('ztunnel may let parts of this DENY policy through')).toBeVisible();
});

test('a DENY entry mixing a port and a path is shown as possibly blocking more', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-port');
  await expect(chip).toContainText('L7 — ztunnel may block more than written');
  await expect(page.getByText('ztunnel may block more than this DENY policy says')).toBeVisible();
});

// A rule with no conditions matches everything, so the dropped path changes
// nothing; it once read as letting parts through.
test('a DENY with a match-all rule is shown as blocking everything either way', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-all-and-admin');
  await expect(chip).toContainText('L7 — blocks all, at ztunnel too');
  await expect(page.getByText('This DENY policy blocks all traffic, at ztunnel too')).toBeVisible();
});

// Another ALLOW policy may still allow the traffic, so the page says what
// this policy does rather than that the traffic is denied.
test('an ALLOW policy with only L7 rules is shown as matching nothing at ztunnel', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/allow-api-only');
  await expect(chip).toContainText('L7 — matches nothing at ztunnel');
  await expect(page.getByText('No rule of this ALLOW policy can match at ztunnel')).toBeVisible();
  // allRules means no rule can still match there, not that every rule has L7.
  await expect(page.getByText(/No rule here can still match at ztunnel/)).toBeVisible();
});

test('an AUDIT policy in an ambient namespace is shown as not enforced by ztunnel', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/audit-from-legacy');
  await expect(chip).toContainText('AUDIT — not enforced by ztunnel');
});

// What ztunnel does with a dry-run policy depends on settings and versions the
// page cannot read, so it only says the annotation is set.
test('a dry-run policy is shown without a claimed effect', async ({ page }) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-dry-run');
  await expect(chip).toContainText('dry run annotation set');
  await expect(page.getByText('This policy has the dry-run annotation')).toBeVisible();
});

// Remote IP blocks come from X-Forwarded-For, so ztunnel cannot match them.
test('remoteIpBlocks counts as L7 and blocks nothing at ztunnel', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies');
  // The list shows 15 rows a page, and samples created in the same second have
  // no fixed order, so search for the row rather than expect it on page one.
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Show/Hide search' }).click();
  await main.getByRole('textbox', { name: /search/i }).fill('deny-remote-ip');
  await expect(main.getByRole('row').filter({ hasText: 'allow-api-only' })).toHaveCount(0);
  const row = main.getByRole('row').filter({ hasText: 'deny-remote-ip' });
  await expect(row).toContainText('L7');
  const chip = await enforcementChip(page, 'shop/deny-remote-ip');
  await expect(chip).toContainText('L7 — ztunnel blocks nothing');
});

test('a policy in a namespace with both data plane labels says some pods may be ambient', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'e2e-dual-dataplane/mixed-path-deny');
  await expect(chip).toContainText('L7 — sidecars, pods may be ambient');
});

// Injection ignores the ambient label, so new pods in this namespace get a sidecar.
test('a namespace with both data plane labels reads as sidecar', async ({ page }) => {
  await go(page, '/namespaces/e2e-dual-dataplane');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText('Sidecar', { exact: true })).toBeVisible();
  await expect(section.getByText(/dataplane-mode=ambient is ignored/)).toBeVisible();
});

// The chip once imported a router path that Headlamp does not expose to
// plugins, and the whole "Applies to" cell failed to render.
test('a targetRef chip opens the Service within Headlamp', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/reviews-read-only');
  await page.evaluate(() => ((window as { spaMarker?: boolean }).spaMarker = true));
  await page.getByRole('link', { name: 'Service/reviews' }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${CLUSTER}/services/shop/reviews$`));
  expect(await page.evaluate(() => (window as { spaMarker?: boolean }).spaMarker)).toBe(true);
});

// Sidecar and EnvoyFilter select with workloadSelector.labels; reading
// matchLabels missed it and showed the whole namespace.
test('an EnvoyFilter applies to the workloads its labels select', async ({ page }) => {
  await go(page, '/istio/envoyfilters/shop/add-response-header');
  // The Full spec tree shows the same label, so look inside the Applies to box.
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
  await expect(page.getByText('All workloads in namespace')).toHaveCount(0);
});

test('a Sidecar applies to the workloads its labels select', async ({ page }) => {
  await go(page, '/istio/sidecars/shop/reviews-egress');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

test('a Sidecar without a selector applies to its whole namespace', async ({ page }) => {
  await go(page, '/istio/sidecars/legacy/restrict-egress');
  await expect(page.getByText('All workloads in namespace legacy')).toBeVisible();
});

// The kinds that keep selector.matchLabels read it through the same getter.
test('an AuthorizationPolicy applies to the workloads it selects', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/block-legacy-paths');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

// Fields the rule cells once dropped: a source given only by service accounts,
// and a condition with both values and notValues. Read in the rules table, as
// the Full spec below repeats the values.
test('an AuthorizationPolicy rule shows service accounts and both condition lists', async ({
  page,
}) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-authz-fields');
  const rules = page.getByRole('table');
  const sa = rules.getByText('service account', { exact: true }).locator('xpath=..');
  await expect(sa.getByText('shop/frontend')).toBeVisible();
  const notSa = rules.getByText('not service account', { exact: true }).locator('xpath=..');
  await expect(notSa.getByText('shop/legacy')).toBeVisible();
  const condition = rules.getByRole('cell', { name: /request\.headers\[x-env\]/ });
  await expect(condition.getByText('prod*', { exact: true })).toBeVisible();
  const not = condition.getByText('not', { exact: true }).locator('xpath=..');
  await expect(not.getByText('prod-canary', { exact: true })).toBeVisible();
  await expect(not.getByText('prod*', { exact: true })).toHaveCount(0);
});

// The kind cluster runs istiod 1.30.1, which reads trust domains for no proxy:
// measured there, a sidecar skips a rule with source.trustDomain as an
// "unknown attribute". The page says so, and neither claims that sidecars and
// waypoints read them nor asks for a waypoint.
test('an AuthorizationPolicy says what this istiod does with trust domains', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-trust-domain');
  await expect(page.getByText('No proxy enforces these trust domains')).toBeVisible();
  await expect(page.getByText(/istiod 1\.30\.1\S* reads trust domains for no proxy/)).toBeVisible();
  await expect(
    page.getByText(
      /drops every rule with a source\.trustDomain condition, so the policy allows less/
    )
  ).toBeVisible();
  await expect(page.getByText(/Sidecars and waypoints read them\./)).toHaveCount(0);
  await expect(page.getByText('ztunnel does not enforce these trust domains')).toHaveCount(0);
  await expect(page.getByText(/Not expressible/)).toHaveCount(0);
  const rules = page.getByRole('table');
  await expect(
    rules.getByText(/a rule with this key is dropped by Istio before 1\.30\.2/)
  ).toBeVisible();
});

test('a dry-run AuthorizationPolicy makes no trust domain claim', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-trust-domain-dry-run');
  await expect(page.getByText('This policy has the dry-run annotation')).toBeVisible();
  await expect(
    page.getByText(/(does not|cannot) enforce|No proxy enforces|[Tt]rust domain support/)
  ).toHaveCount(0);
});

test('a RequestAuthentication rule shows a cookie and what it passes upstream', async ({
  page,
}) => {
  await go(page, '/istio/requestauthentications/e2e-dual-dataplane/e2e-jwt-fields');
  const jwt = page.getByRole('table');
  await expect(jwt.getByText('cookie auth-token', { exact: true })).toBeVisible();
  await expect(jwt.getByText(/Authorization: Bearer/)).toHaveCount(0);
  await expect(jwt.getByText('original token', { exact: true })).toBeVisible();
  await expect(jwt.getByText('claim group in x-jwt-group', { exact: true })).toBeVisible();
  await expect(jwt.getByText('fetch timeout 10s', { exact: true })).toBeVisible();
  await expect(jwt.getByText('roles', { exact: true })).toBeVisible();
  // The second rule: its cookie keeps the token, and its inline keys take no timeout.
  await expect(jwt.getByText('token left in cookie session', { exact: true })).toBeVisible();
  await expect(jwt.getByText('(inline)', { exact: true })).toBeVisible();
  await expect(jwt.getByText('fetch timeout 3s')).toHaveCount(0);
});

test('a WasmPlugin applies to the workloads it selects', async ({ page }) => {
  await go(page, '/istio/wasmplugins/shop/rate-limit');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

test('a ServiceEntry shows its workload selector and no STATIC warning', async ({ page }) => {
  await go(page, '/istio/serviceentries/shop/billing-vms');
  const selector = page
    .getByText('Endpoints are discovered from in-mesh workloads matching these labels')
    .locator('xpath=..');
  await expect(selector.getByText('app=billing')).toBeVisible();
  await expect(page.getByText('This ServiceEntry may not do what you expect')).toHaveCount(0);
  // The endpoint list is empty because the selector supplies the backends.
  await expect(page.getByText('the backends are the workloads it selects')).toBeVisible();
  await expect(page.getByText('these endpoints are the only backends')).toHaveCount(0);
});

test('a STATIC ServiceEntry without endpoints or a selector is flagged', async ({ page }) => {
  await go(page, '/istio/serviceentries/shop/broken-static');
  await expect(page.getByText('This ServiceEntry may not do what you expect')).toBeVisible();
  await expect(page.getByText('these endpoints are the only backends')).toBeVisible();
});

// Policies in the mesh root namespace reach every namespace; a page that
// says "All workloads in namespace istio-system" understates them.
test('a selectorless PeerAuthentication in the root applies mesh-wide', async ({ page }) => {
  await go(page, '/istio/peerauthentications/istio-system/default');
  await expect(page.getByText('All applicable workloads across the mesh')).toBeVisible();
  await expect(page.getByText('All workloads in namespace')).toHaveCount(0);
});

test('a root AuthorizationPolicy selector matches every namespace', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/istio-system/e2e-root-selector');
  const appliesTo = page.getByText('Workloads in every namespace matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=e2e-none')).toBeVisible();
});

test('a root PeerAuthentication selector is shown as not in effect', async ({ page }) => {
  await go(page, '/istio/peerauthentications/istio-system/e2e-root-selector-pa');
  await expect(page.getByText('Not in effect: selector in the mesh root namespace')).toBeVisible();
});

// Istio keeps the oldest namespace-wide PeerAuthentication.
test('a newer duplicate PeerAuthentication is shown as not in effect', async ({ page }) => {
  await go(page, '/istio/peerauthentications/e2e-dual-dataplane/e2e-pa-b');
  await expect(page.getByText('Not in effect: Istio uses an older policy')).toBeVisible();
  await expect(
    page.getByText('Not in effect: Istio uses the older e2e-pa-a instead.')
  ).toBeVisible();
  // Its PERMISSIVE mode is configured, not applied.
  await expect(page.getByText('PERMISSIVE accepts plaintext')).toHaveCount(0);
});

test('the oldest PeerAuthentication names the duplicates it overrides', async ({ page }) => {
  await go(page, '/istio/peerauthentications/e2e-dual-dataplane/e2e-pa-a');
  await expect(page.getByText('Newer duplicates are ignored')).toBeVisible();
  await expect(page.getByText('Not in effect: Istio uses an older policy')).toHaveCount(0);
});

test('a Namespace page names ignored duplicate PeerAuthentications', async ({ page }) => {
  await go(page, '/namespaces/e2e-dual-dataplane');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(
    section.getByText('Ignored newer PeerAuthentications: e2e-dual-dataplane/e2e-pa-b')
  ).toBeVisible();
});

test("a Service page lists policies on its waypoint's GatewayClass", async ({ page }) => {
  await go(page, '/services/shop/reviews');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('link', { name: 'istio-system/e2e-gatewayclass' })).toBeVisible();
  // The same target outside the mesh root reaches no waypoint.
  await expect(section).not.toContainText('e2e-gatewayclass-not-root');
});

test('the waypoints page lists the shop waypoint', async ({ page }) => {
  await go(page, '/istio/waypoints');
  await expect(page.getByRole('link', { name: 'shop-waypoint' }).first()).toBeVisible();
});

test("the waypoints page lists root policies on the waypoint's GatewayClass", async ({ page }) => {
  await go(page, '/istio/waypoints');
  const row = page.getByRole('row').filter({ hasText: 'shop/shop-waypoint' });
  await expect(
    row.getByText('istio-system/e2e-gatewayclass (DENY, via GatewayClass)')
  ).toBeVisible();
  // The same target outside the mesh root attaches to no waypoint.
  await expect(row).not.toContainText('e2e-gatewayclass-not-root');
  await expect(row).not.toContainText('mesh root');
});

/** Namespaces allowed in this cluster's settings, as Headlamp keeps them, set before the page loads. */
const withClusterSettings = (page: Page, settings: object) =>
  page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`cluster_settings.${CLUSTER}`, JSON.stringify(settings)]
  );
const withAllowedNamespaces = (page: Page, namespaces: string[]) =>
  withClusterSettings(page, { allowedNamespaces: namespaces });

// Headlamp then lists only those namespaces. With the root and its istiod
// among them, nothing is missing, so the class policy stays attached.
test('the waypoints page keeps class policies when the root and its istiod are listed', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system']);
  await go(page, '/istio/waypoints');
  const row = page.getByRole('row').filter({ hasText: 'shop/shop-waypoint' });
  // The policy cell needs only the waypoint's namespace and the root; the
  // enrolment cells need every namespace, so they say the settings limit them.
  const policies = row.getByRole('cell').last();
  await expect(
    policies.getByText('istio-system/e2e-gatewayclass (DENY, via GatewayClass)')
  ).toBeVisible();
  await expect(policies).not.toContainText('may be incomplete');
  await expect(row.getByRole('cell').nth(2)).toContainText(
    'may be incomplete — cluster settings limit the namespaces listed'
  );
});

// The count is taken in istiod's namespace alone, not across the ones listed.
test('the Overview names the namespace it counts istiod in under the settings', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system']);
  await go(page, '/istio');
  await expect(
    page.getByText(
      /^In istio-system: \d+ istiod deployments?.*; cluster settings limit the namespaces listed$/
    )
  ).toBeVisible();
});

// With istio-system left out, Headlamp drops it even from the lists that name
// it, and they answer in full: istiod and ztunnel go unread, not missing. A
// label selector limits them as a list does; one that matches nothing leaves
// Headlamp's helper with no namespace at all, as if nothing were limited.
for (const [how, settings, listsShop] of [
  ['a namespace list', { allowedNamespaces: ['shop'] }, true],
  ['a label selector', { allowedNamespacesSelector: 'kubernetes.io/metadata.name=shop' }, true],
  // Headlamp lists nothing then, and its helper returns no namespace, which
  // read as no limit at all.
  [
    'a label selector that matches nothing',
    { allowedNamespacesSelector: 'e2e-no-such=label' },
    false,
  ],
] as const) {
  test(`settings that hide istio-system by ${how} leave the mesh unconfirmed, not absent`, async ({
    page,
  }) => {
    await withClusterSettings(page, settings);
    await go(page, '/istio/waypoints');
    await expect(
      page.getByText(/Cannot determine whether ambient mode is installed/)
    ).toBeVisible();
    await expect(page.getByText(/cluster settings leave out/)).toBeVisible();
    await expect(page.getByText(/does not run ambient mode/)).toHaveCount(0);

    await go(page, '/istio');
    await expect(page.getByText('No running istiod among the namespaces listed')).toBeVisible();
    await expect(page.getByText(/No .*istiod.* Deployment found/)).toHaveCount(0);
    // Headlamp did resolve the selector: what it picked is listed.
    if (listsShop) {
      await expect(page.getByRole('row').filter({ hasText: /^shop/ }).first()).toBeVisible();
    }
  });
}

// A policy opened by URL in a namespace the settings leave out: its Service
// list is never sent, which is neither a missing target nor still loading.
test('a policy whose Services the settings hide is undetermined, not dangling', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['legacy', 'istio-system', 'kube-system']);
  const chip = await enforcementChip(page, 'shop/reviews-read-only');
  // The chip reads "cannot determine" while the mesh is still being read too,
  // so wait for the verdict's own reason first.
  await expect(
    page.getByText(/the Services or Namespaces this policy targets could not be read/)
  ).toBeVisible();
  await expect(chip).toContainText('cannot determine');
  await expect(chip).not.toContainText('target not found');
});

// The istio ConfigMap is in istio-system; with it left out, it was not read.
test('Proxy Configs does not call a ConfigMap the settings hide missing', async ({ page }) => {
  await withAllowedNamespaces(page, ['shop']);
  await go(page, '/istio/proxyconfigs');
  await expect(
    page.getByText(/Unknown — cluster settings limit the namespaces listed.*istio ConfigMap/)
  ).toBeVisible();
  await expect(page.getByText(/No istio ConfigMap was found/)).toHaveCount(0);
});

// Headlamp fetches each named namespace in one Promise.all, so one that does
// not exist fails the whole Namespace list: not readable, rather than empty.
test('an allowed namespace that does not exist leaves enrolment unknown', async ({ page }) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system', 'e2e-no-such-namespace']);
  await go(page, '/istio');
  await expect(
    page
      .getByText(
        'Namespaces are not readable (the cluster settings name e2e-no-such-namespace, which does not exist), so enrolment is unknown'
      )
      .first()
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/None enrolled|No namespace is enrolled/)).toHaveCount(0);
});

test('a Service page shows the Istio config that applies to it', async ({ page }) => {
  await go(page, '/services/shop/reviews');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('link', { name: 'shop/reviews' }).first()).toBeVisible();
  await expect(section.getByRole('link', { name: 'shop/reviews-read-only' })).toBeVisible();

  const waypoint = section.getByRole('link', { name: 'shop-waypoint' });
  await expect(waypoint).toBeVisible();
  await expect(section.getByText('via namespace label')).toBeVisible();
});

// The detail panel is narrow; a fixed-width label column once squeezed the
// waypoint name to a few characters per line.
test('the Service Istio section stays readable in the detail panel', async ({ page }) => {
  await go(page, '/services');
  await page.getByRole('link', { name: 'reviews', exact: true }).first().click();
  const waypoint = page.getByRole('link', { name: 'shop-waypoint' }).last();
  await waypoint.scrollIntoViewIfNeeded();
  await expect(waypoint).toBeVisible();
  const box = await waypoint.boundingBox();
  expect(box!.height).toBeLessThan(30);
});

test('a Namespace page shows enrolment, waypoint and revision', async ({ page }) => {
  await go(page, '/namespaces/shop');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText('Ambient', { exact: true })).toBeVisible();
  await expect(section.getByText('shop-waypoint')).toBeVisible();
  await expect(section.getByText('default (no istio.io/rev label)')).toBeVisible();
});

/** Plugin settings, as Headlamp keeps them in localStorage, set before the page loads. */
const withSettings = (page: Page, settings: object) =>
  page.addInitScript(
    s =>
      localStorage.setItem(
        'pluginConfigs',
        JSON.stringify({ '@eottabom/istio-headlamp-plugin': s })
      ),
    settings
  );

// dev/traffic-addons.sh installs Istio's Prometheus addon, and dev.sh e2e waits for
// Istio metrics in it before the tests start. The page is still reloaded until they
// show: a lookup that failed is not kept.
test("the Traffic Map finds Istio's Prometheus without a setting", async ({ page }) => {
  test.setTimeout(150_000);
  await go(page, '/istio/traffic-map');
  await expect(async () => {
    await page.reload();
    await expect(
      page.getByLabel(/istio-system\/prometheus:9090 \(found in the cluster\)/)
    ).toBeVisible({
      timeout: 10_000,
    });
  }).toPass({ timeout: 120_000 });
  await expect(page.getByText('shop', { exact: true }).first()).toBeVisible();
});

test('the Traffic Map says when the address set does not answer', async ({ page }) => {
  await withSettings(page, {
    prometheus: [{ clusters: [CLUSTER], address: 'istio-system/prometheus:9091' }],
  });
  await go(page, '/istio/traffic-map');
  await expect(page.getByText('Prometheus does not answer at this address.')).toBeVisible();
  await expect(
    page.getByText(/Tried: istio-system\/prometheus:9091 \(set in this plugin\)/)
  ).toBeVisible();
});

test('the Traffic Map says when the address set is not one', async ({ page }) => {
  await withSettings(page, {
    prometheus: [{ clusters: [CLUSTER], address: 'istio-system/prometheus' }],
  });
  await go(page, '/istio/traffic-map');
  await expect(
    page.getByText(/The address set for this cluster, istio-system\/prometheus, is not/)
  ).toBeVisible();
});
