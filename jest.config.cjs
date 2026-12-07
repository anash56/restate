
module.exports = {
  testEnvironment: 'jsdom',

  testMatch: [
    '<rootDir>/apps/**/*.test.ts',
    '<rootDir>/packages/**/*.test.ts',
  ],

  extensionsToTreatAsEsm: ['.ts', '.tsx'],

  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2022',
          jsx: 'react-jsx',
          esModuleInterop: true,
          strict: true,
          skipLibCheck: true,
          isolatedModules: true,
          baseUrl: '.',
          paths: {
            '@restate/contracts': [
              'packages/contracts/src/index.ts',
            ],
          },
        },
      },
    ],
  },

  moduleNameMapper: {
    '^@restate/contracts$':
      '<rootDir>/packages/contracts/src/index.ts',
    '\\.(css)$': '<rootDir>/jest.style-mock.cjs',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },

  setupFiles: ['fake-indexeddb/auto'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.cjs'],
}
