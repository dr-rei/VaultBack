module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  moduleFileExtensions: ['ts', 'js'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }]
  },
  // Real-server integration specs and the Playwright browser smoke test have their own runners
  // (`npm run test:integration`, `npm run test:e2e`); `npm test` stays the fast unit suite.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/integration/', '<rootDir>/test/e2e/'],
  clearMocks: true,
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts']
};
