/**
 * Headlamp's allowed namespaces for a cluster. The plugin build leaves
 * `@kinvolk/headlamp-plugin/lib/k8s/*` to the running Headlamp, so this is
 * that version's helper. Kept apart so unit tests can stand in for it, since
 * the path resolves only through the TypeScript path map and the build.
 * Read it through useReadScope (readScope.ts explains what it misses).
 */
export { getAllowedNamespaces } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
