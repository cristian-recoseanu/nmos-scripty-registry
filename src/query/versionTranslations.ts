/**
 * Downgrade translations between IS-04 minor versions.
 *
 * Implements the "Version Translations" table of the IS-04 Upgrade Path document: to present a
 * resource registered at a newer minor version to a client using an older Query API version, the
 * keys introduced in between are removed. A resource is translated one minor version at a time
 * (v1.3 -> v1.2 -> v1.1 -> v1.0), so e.g. a v1.3 resource served at v1.1 loses the v1.3 and the v1.2
 * keys. Major versions are never translated.
 */
import type { ResourcePlural } from "../store/registryPort.js";

type Obj = Record<string, unknown>;
type Translate = (obj: Obj) => void;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deletes `keys` from `obj`. */
function drop(obj: Obj, ...keys: string[]): void {
  for (const k of keys) delete obj[k];
}

/** Deletes `keys` from every object in the array found at `obj[arrayKey]`. */
function dropIn(obj: Obj, arrayKey: string, ...keys: string[]): void {
  const arr = obj[arrayKey];
  if (!Array.isArray(arr)) return;
  for (const el of arr) if (isObj(el)) drop(el, ...keys);
}

/** Deletes `keys` from the object found at `obj[objKey]`. */
function dropAt(obj: Obj, objKey: string, ...keys: string[]): void {
  const child = obj[objKey];
  if (isObj(child)) drop(child, ...keys);
}

/**
 * Translations keyed by the minor version being downgraded *from*
 * (key 3 = the v1.3 -> v1.2 step).
 */
const STEPS: Record<number, Partial<Record<ResourcePlural, Translate>>> = {
  // v1.3 -> v1.2
  3: {
    nodes: (o) => {
      dropIn(o, "interfaces", "attached_network_device");
      const api = o.api;
      if (isObj(api)) dropIn(api, "endpoints", "authorization");
      dropIn(o, "services", "authorization");
    },
    devices: (o) => dropIn(o, "controls", "authorization"),
    sources: (o) => drop(o, "event_type"),
    flows: (o) => drop(o, "event_type"),
  },
  // v1.2 -> v1.1
  2: {
    nodes: (o) => drop(o, "interfaces"),
    senders: (o) => drop(o, "caps", "interface_bindings", "subscription"),
    receivers: (o) => {
      drop(o, "interface_bindings");
      dropAt(o, "subscription", "active");
    },
  },
  // v1.1 -> v1.0
  1: {
    nodes: (o) => drop(o, "api", "clocks", "description", "tags"),
    devices: (o) => drop(o, "controls", "description", "tags"),
    sources: (o) => drop(o, "channels", "clock_name", "grain_rate"),
    flows: (o) =>
      drop(
        o,
        "bit_depth",
        "colorspace",
        "components",
        "device_id",
        "DID_SDID",
        "frame_height",
        "frame_width",
        "grain_rate",
        "interlace_mode",
        "media_type",
        "sample_rate",
        "transfer_characteristic",
      ),
  },
};

/**
 * Returns a copy of `body` translated from minor version `fromMinor` down to `toMinor`
 * (both within the same major version). Returns an unmodified copy if `fromMinor <= toMinor`.
 */
export function downgradeResource(
  plural: ResourcePlural,
  body: Obj,
  fromMinor: number,
  toMinor: number,
): Obj {
  const out = structuredClone(body) as Obj;
  for (let minor = fromMinor; minor > toMinor; minor--) {
    STEPS[minor]?.[plural]?.(out);
  }
  return out;
}
