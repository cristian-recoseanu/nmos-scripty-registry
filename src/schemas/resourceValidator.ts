/**
 * JSON-schema validation of registered resources against the AMWA IS-04 schemas.
 *
 * The schemas are vendored per API version under `schemas/is04/<version>/` (see the README there).
 * The IS-04 schemas are JSON Schema draft-04 and refer to each other by relative file name, so
 * every file of a version is added to one Ajv instance under its file name.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import AjvModule from "ajv-draft-04";
import type { ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import type { ResourcePlural } from "../store/registryPort.js";
import logger from "../logger.js";

// Both packages are CommonJS: under NodeNext the default import is the module object, whose
// `default` member is the class / plugin function.
const Ajv = AjvModule.default;
const addFormats = addFormatsModule.default;
type AjvInstance = InstanceType<typeof Ajv>;

/** Directory holding the vendored schema sets (resolved from both `src/` and `dist/`). */
const SCHEMA_ROOT = fileURLToPath(
  new URL("../../schemas/is04/", import.meta.url),
);

/** Schema file describing each resource type's `data` payload. */
const SCHEMA_FILE: Record<ResourcePlural, string> = {
  nodes: "node.json",
  devices: "device.json",
  sources: "source.json",
  flows: "flow.json",
  senders: "sender.json",
  receivers: "receiver.json",
};

const MAX_REPORTED_ERRORS = 5;

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

type VersionSet = {
  ajv: AjvInstance;
  compiled: Map<ResourcePlural, ValidateFunction>;
};

/**
 * Validates resource payloads for a given IS-04 API path version (e.g. `v1.3`).
 * Versions without vendored schemas are not validated (`supports()` is false).
 */
export class ResourceValidator {
  private readonly sets = new Map<string, VersionSet | null>();
  private readonly root: string;

  constructor(root: string = SCHEMA_ROOT) {
    this.root = root;
  }

  /** True if schemas for `version` are available. */
  supports(version: string): boolean {
    return this.load(version) !== null;
  }

  /** Validates `data` as a resource of type `plural` registered under `version`. */
  validate(
    version: string,
    plural: ResourcePlural,
    data: unknown,
  ): ValidationResult {
    const set = this.load(version);
    if (!set) return { ok: true };
    let fn = set.compiled.get(plural);
    if (!fn) {
      fn = set.ajv.getSchema(SCHEMA_FILE[plural]);
      if (!fn) return { ok: true };
      set.compiled.set(plural, fn);
    }
    if (fn(data)) return { ok: true };
    return { ok: false, errors: formatErrors(fn.errors ?? []) };
  }

  private load(version: string): VersionSet | null {
    if (this.sets.has(version)) return this.sets.get(version) ?? null;
    let set: VersionSet | null = null;
    // Guard against path tricks: only accept plain `v<major>.<minor>` names.
    const dir = /^v\d+\.\d+$/.test(version) ? `${this.root}${version}` : "";
    if (dir && existsSync(dir)) {
      const ajv = new Ajv({ allErrors: true, strict: false });
      addFormats(ajv);
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        ajv.addSchema(JSON.parse(readFileSync(`${dir}/${file}`, "utf8")), file);
      }
      set = { ajv, compiled: new Map() };
      logger.info("Loaded IS-04 schemas for resource validation", { version });
    } else {
      logger.warn(
        "No IS-04 schemas available for API version; resources will not be validated",
        { version },
      );
    }
    this.sets.set(version, set);
    return set;
  }
}

type AjvError = NonNullable<ValidateFunction["errors"]>[number];

function formatErrors(errors: AjvError[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  // Errors for `oneOf` as a whole are uninformative next to the per-branch errors.
  const specific = errors.filter((e) => e.keyword !== "oneOf");
  for (const e of specific.length > 0 ? specific : errors) {
    const path =
      e.instancePath === ""
        ? "data"
        : `data${e.instancePath.replace(/\//g, ".")}`;
    let msg = e.message ?? "is invalid";
    if (e.keyword === "additionalProperties") {
      msg += `: '${String((e.params as { additionalProperty?: string }).additionalProperty)}'`;
    } else if (e.keyword === "enum") {
      msg += `: ${JSON.stringify((e.params as { allowedValues?: unknown }).allowedValues)}`;
    }
    const line = `${path} ${msg}`;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= MAX_REPORTED_ERRORS) break;
  }
  return out;
}
