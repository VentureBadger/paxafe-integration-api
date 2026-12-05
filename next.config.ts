import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // This is a headless webhook/API service: every route is request-time.
  poweredByHeader: false,
};

export default nextConfig;
