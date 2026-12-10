/** @type {import('next').NextConfig} */
const nextConfig = {
  // The harness runs real child processes and must never be bundled into an edge runtime.
  serverExternalPackages: ["pg"],
};

export default nextConfig;
