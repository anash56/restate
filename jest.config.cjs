module.exports = {
  testEnvironment: 'jsdom',
  testMatch: ['<rootDir>/apps/**/*.test.ts', '<rootDir>/packages/**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: {
          module: 'CommonJS',
          moduleResolution: 'Node',
          target: 'ES2022',
          jsx: 'react-jsx',
          esModuleInterop: true,
          strict: true,
          skipLibCheck: true,
          baseUrl: '.',
          paths: {
            '@restate/contracts': ['packages/contracts/src/index.ts'],
          },
        },
      },
    ],
  },
  moduleNameMapper: {
    '^@restate/contracts$': '<rootDir>/packages/contracts/src/index.ts',
    '\\.(css)$': '<rootDir>/jest.style-mock.cjs',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  setupFiles: ['fake-indexeddb/auto'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.cjs'],
}
