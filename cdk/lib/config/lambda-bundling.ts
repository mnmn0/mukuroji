import type * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';

/**
 * esbuild options shared by every Node.js Lambda that the stack bundles.
 *
 * Source maps are left out: no function starts Node.js with `--enable-source-maps`, so a map
 * was never read at run time yet made up about 80% of the uploaded assets. Turning maps on
 * would also make cold starts parse tens of megabytes. `keepNames` keeps function and class
 * names in minified stack traces so logs still point at the failing code.
 */
export const NODE_LAMBDA_BUNDLING: lambdaNodejs.BundlingOptions = {
  bundleAwsSDK: true,
  keepNames: true,
  minify: true,
  sourceMap: false,
  target: 'node22',
};
