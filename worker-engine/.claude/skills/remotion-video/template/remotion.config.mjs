import { Config } from "@remotion/cli/config";

// Remotion's public licence key, when this instance has one (REMOTION_PUBLIC_LICENSE_KEY).
export const REMOTION_PUBLIC_LICENSE_KEY = process.env.REMOTION_PUBLIC_LICENSE_KEY ?? null;

if (REMOTION_PUBLIC_LICENSE_KEY !== null) Config.setPublicLicenseKey(REMOTION_PUBLIC_LICENSE_KEY);
