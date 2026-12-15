/**
 * Resource version projection for Query API responses.
 *
 * This module handles projecting stored resources to different API versions,
 * stripping fields that don't exist in older minor versions when downgrade is requested.
 */
import type { ParsedIs04Version } from "./downgrade.js";
import { parseIs04Version } from "./downgrade.js";
import type { ResourcePlural } from "../store/registryPort.js";
import { downgradeResource } from "./versionTranslations.js";

/**
 * Projects a stored resource to the appropriate shape for the Query API response.
 * When the stored resource is newer than the requested path version, removes the keys introduced
 * in the versions in between, per the IS-04 Upgrade Path translations (see versionTranslations.ts).
 */
export function projectResourceForQuery(
  plural: ResourcePlural,
  body: Record<string, unknown>,
  pathVer: ParsedIs04Version,
  storedApiVersionRaw: string,
): Record<string, unknown> {
  const stored = parseIs04Version(storedApiVersionRaw);
  if (!stored || stored.major !== pathVer.major) return { ...body };
  if (stored.minor <= pathVer.minor) return { ...body };
  return downgradeResource(plural, body, stored.minor, pathVer.minor);
}
