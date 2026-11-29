import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Headlamp renders nothing for an icon name it cannot load, so a misspelt or
 * missing icon shows up only as a blank space in the sidebar. The Waypoints
 * entry shipped that way with `mdi:signpost-right`, which does not exist (#33).
 */
const SOURCES = ['src/registry/register.tsx', 'src/registry/resources.tsx'];
const MDI_DIR = join(process.cwd(), 'node_modules', '@iconify', 'icons-mdi');

const mdiIcons = SOURCES.flatMap(file =>
  [...readFileSync(join(process.cwd(), file), 'utf8').matchAll(/icon: '(mdi:[^']+)'/g)].map(
    m => [file, m[1]] as const
  )
);

describe('sidebar icons', () => {
  it('finds the icons it is meant to check', () => {
    expect(mdiIcons.length).toBeGreaterThan(10);
    expect(mdiIcons.map(([, icon]) => icon)).toContain('mdi:view-dashboard-outline');
  });

  it.each(mdiIcons)('%s uses %s, which exists in Material Design Icons', (_file, icon) => {
    expect(existsSync(join(MDI_DIR, `${icon.slice('mdi:'.length)}.js`))).toBe(true);
  });
});
