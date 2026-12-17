// Keep the protected branch pair together without redirecting production traffic.
const minjunPreview =
  process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_GIT_COMMIT_REF === 'minjun';
const apiOrigin = minjunPreview
  ? 'https://dangil-api-git-minjun-skyjun04.vercel.app'
  : 'https://dangil-api.vercel.app';

export const config = {
  "framework": "vite",
  "buildCommand": "npm run build",
  "outputDirectory": "dist",
  "rewrites": [
    {
      "source": "/api/:path*",
      "destination": `${apiOrigin}/api/:path*`
    },
    {
      "source": "/((?!api(?:/|$)).*)",
      "destination": "/index.html"
    }
  ]
};
