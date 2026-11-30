// Integration specs against real MySQL and MariaDB servers; see test/integration/backup-restore.int.spec.ts.
const base = require('./jest.config.cjs');

module.exports = {
  ...base,
  roots: ['<rootDir>/test/integration'],
  testPathIgnorePatterns: ['/node_modules/'],
  testRegex: '\.int\.spec\.ts$',
  testTimeout: 300000
};
