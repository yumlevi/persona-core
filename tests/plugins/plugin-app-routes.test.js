'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PluginManager } = require('../../src/plugins/manager');

function logger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

test('plugin manager exposes app links and resolves app routes', () => {
  const mgr = new PluginManager({}, logger());
  mgr.plugins.set('fake-app', {
    instance: {
      getAppLinks() {
        return [{ id: 'fake', label: 'Fake', path: '/fake', icon: '*' }];
      },
      getAppRoutes() {
        return [
          { method: 'GET', path: '/fake*', handler: () => {}, public: true },
        ];
      },
    },
  });

  assert.deepEqual(mgr.getAppLinks(), [{
    pluginId: 'fake-app',
    id: 'fake',
    label: 'Fake',
    path: '/fake',
    icon: '*',
  }]);
  assert.equal(mgr.resolveAppRoute('GET', '/fake')?.pluginId, 'fake-app');
  assert.equal(mgr.resolveAppRoute('GET', '/fake/project')?.pluginId, 'fake-app');
  assert.equal(mgr.resolveAppRoute('GET', '/fakeish'), null);
  assert.equal(mgr.resolveAppRoute('GET', '/api/fake'), null);
});

test('plugin manager separates first-class apps from plugin app-link compatibility', () => {
  const mgr = new PluginManager({}, logger());
  const routeHandler = () => {};
  mgr.plugins.set('spore-design', {
    manifest: {
      id: 'spore-design',
      name: 'Spore Design',
      version: '0.1.0',
      kind: 'app',
      app: {
        id: 'spore-design',
        label: 'Design',
        mountPath: '/design',
        apiPrefix: '/api/design',
        sharedGraphRole: 'design_kb',
        projectGraphRole: 'design-project',
      },
    },
    source: 'bundled',
    instance: {
      getAppDefinition() {
        return {
          id: 'spore-design',
          label: 'Design',
          mountPath: '/design',
          apiPrefix: '/api/design',
          sharedGraphRole: 'design_kb',
          projectGraphRole: 'design-project',
        };
      },
      getAppLinks() {
        return [{ id: 'design', label: 'Design', path: '/design', icon: '*' }];
      },
      getWebRoutes() {
        return [{ method: 'GET', path: '/projects', handler: routeHandler, public: false }];
      },
    },
  });

  assert.deepEqual(mgr.getAppLinks({ appsOnly: true }), [{
    pluginId: 'spore-design',
    id: 'design',
    label: 'Design',
    path: '/design',
    icon: '*',
    appId: 'spore-design',
  }]);
  assert.equal(mgr.listInstalledApps()[0].id, 'spore-design');
  assert.equal(mgr.listInstalledApps()[0].mountPath, '/design');
  assert.equal(mgr.resolveApp('spore-design')?.pluginId, 'spore-design');
  assert.equal(mgr.resolveAppWebRoute('GET', '/api/apps/spore-design/projects')?.handler, routeHandler);
  assert.equal(mgr.resolveAppWebRoute('GET', '/api/apps/spore-design/projectz'), null);
});

test('plugin manager exposes app-local extensions without making them apps', () => {
  const mgr = new PluginManager({}, logger());
  mgr.plugins.set('spore-design', {
    manifest: { id: 'spore-design', name: 'Spore Design', kind: 'app', app: { id: 'spore-design', mountPath: '/design' } },
    instance: { getAppDefinition: () => ({ id: 'spore-design', label: 'Design', mountPath: '/design' }) },
  });
  mgr.plugins.set('design-exporter-pack', {
    manifest: {
      id: 'design-exporter-pack',
      name: 'Design Exporter Pack',
      kind: 'tool',
      extendsApp: 'spore-design',
      extensionPoints: ['exporter'],
    },
    instance: {},
  });

  assert.equal(mgr.listInstalledApps().length, 1);
  assert.deepEqual(mgr.getAppExtensions('spore-design').map(e => e.pluginId), ['design-exporter-pack']);
  assert.deepEqual(mgr.getAppExtensions('spore-design')[0].extensionPoints, ['exporter']);
});

test('plugin API supports headless apps with no dock link', () => {
  const mgr = new PluginManager({}, logger());
  mgr.plugins.set('spore-code', {
    manifest: {
      id: 'spore-code',
      name: 'Spore Code',
      kind: 'app',
      app: {
        id: 'spore-code',
        label: 'Code',
        apiPrefix: '/api/spore-code',
        dock: false,
        projectGraphRole: 'project',
      },
    },
    source: 'bundled',
    instance: {
      getAppDefinition() {
        return {
          id: 'spore-code',
          label: 'Code',
          mountPath: null,
          apiPrefix: '/api/spore-code',
          dock: false,
          projectGraphRole: 'project',
        };
      },
      getAppLinks() {
        return [];
      },
    },
  });

  const app = mgr.listInstalledApps()[0];
  assert.equal(app.id, 'spore-code');
  assert.equal(app.mountPath, null);
  assert.equal(app.dock, false);
  assert.deepEqual(mgr.getAppLinks({ appsOnly: true }), []);
});

test('plugin web routes support exact and nested prefix matching', () => {
  const mgr = new PluginManager({}, logger());
  const exact = () => {};
  const nested = () => {};
  mgr.plugins.set('fake-api', {
    instance: {
      getWebRoutes() {
        return [
          { method: 'GET', path: '/items', handler: exact, public: false },
          { method: 'GET', path: '/items*', handler: nested, public: false },
        ];
      },
    },
  });

  assert.equal(mgr.resolveWebRoute('GET', '/api/plugins/fake-api/items')?.handler, exact);
  assert.equal(mgr.resolveWebRoute('GET', '/api/plugins/fake-api/items/one')?.handler, nested);
  assert.equal(mgr.resolveWebRoute('GET', '/api/plugins/fake-api/itemsets'), null);
});
