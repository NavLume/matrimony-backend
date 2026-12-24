module.exports = {
  forbidden: [
    {
      // The panel reads more than one agency, so nothing an agency's own request runs may reach it.
      name: 'platform-layer-is-narrow',
      severity: 'error',
      from: {
        path: '^src/',
        pathNot: '^src/(super-admin/|container\\.ts$|controller/(app|context)\\.ts$)',
      },
      to: { path: '^src/super-admin/' },
    },
    { name: 'no-cycles', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'controllers-use-services',
      severity: 'error',
      from: { path: '^src/(super-admin/)?controller/' },
      to: { path: '^src/(super-admin/)?(db|mongo|cache|storage)/' },
    },
    {
      name: 'business-uses-resource-services',
      severity: 'error',
      from: { path: '^src/(super-admin/)?(service|process)/' },
      to: {
        path: '^src/(super-admin/)?(db|mongo|storage)/(raw|repository|entity|config)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'domain-independent',
      severity: 'error',
      from: { path: '^src/(super-admin/)?bo/' },
      to: { path: '^src/', pathNot: '^src/(super-admin/)?bo/' },
    },
    {
      name: 'no-upward-infrastructure',
      severity: 'error',
      from: { path: '^src/(super-admin/)?(db|mongo|cache|storage)/' },
      to: { path: '^src/(super-admin/)?(controller|process|service|container)' },
    },
    {
      name: 'no-transport-in-business',
      severity: 'error',
      from: { path: '^src/(super-admin/)?(process|service|db|mongo|cache|storage|security)/' },
      to: { path: '^src/(super-admin/)?controller/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
  },
};
