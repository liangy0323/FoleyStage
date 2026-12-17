import { withRsbuildConfig } from '@rstest/adapter-rsbuild';
import { defineConfig } from '@rstest/core';

import { getBaseConfig } from './build/rsbuild.base.config';

export default defineConfig({
  extends: withRsbuildConfig({
    config: getBaseConfig('production'),
    configPath: './build/rsbuild.base.config.ts',
  }),
  include: ['tests/unit/**/*.test.ts'],
  testEnvironment: 'node',
  output: { distPath: '.rstest' },
});
