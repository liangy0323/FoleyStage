import { defineConfig, mergeRsbuildConfig, type RsbuildConfig } from '@rsbuild/core';
import { getBaseConfig } from './rsbuild.base.config';

export default defineConfig(() => {
  const prodConfig: RsbuildConfig = {
    splitChunks: {
      preset: 'none',
      chunks: 'all',
    },
    tools: {
      cssExtract: {
        loaderOptions: {
          publicPath: '../',
        },
        pluginOptions: {
          ignoreOrder: true,
        },
      },
    },
    output: {
      polyfill: 'off',
    },
  };

  return mergeRsbuildConfig(getBaseConfig('production'), prodConfig);
});
