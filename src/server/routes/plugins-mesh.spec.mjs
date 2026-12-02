import { expect, it } from 'vitest';
import { loadPluginModule } from '../../core/plugin-runtime.mjs';
import route from './plugins-mesh.mjs';

it('re-exports the route that the Mesh plugin owns', async () => {
  const owner = await loadPluginModule('mesh', 'route-plugins-mesh');
  expect(route).toBeTruthy();
  expect(route).toBe(owner.default);
});
