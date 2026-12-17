import { routes, type VercelConfig } from '@vercel/config/v1';

// Keep the protected branch pair together without redirecting production traffic.
const minjunPreview =
  process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_GIT_COMMIT_REF === 'minjun';
const apiOrigin = minjunPreview
  ? 'https://dangil-api-git-minjun-skyjun04.vercel.app'
  : 'https://dangil-api.vercel.app';

export const config: VercelConfig = {
  framework: 'vite',
  buildCommand: 'npm run build',
  outputDirectory: 'dist',
  rewrites: [
    routes.rewrite('/api/:path*', `${apiOrigin}/api/:path*`),
    routes.rewrite('/((?!api(?:/|$)).*)', '/index.html'),
  ],
};
