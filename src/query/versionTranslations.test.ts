/**
 * Tests for IS-04 minor-version downgrade translations.
 *
 * The expected key removals are those of the "Version Translations" section of the IS-04
 * Upgrade Path document. The IS-04 schemas allow additional properties, so schema validity alone
 * cannot show that keys were stripped; these tests assert on the keys directly.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ResourceValidator } from "../schemas/resourceValidator.js";
import type { ResourcePlural } from "../store/registryPort.js";
import { parseIs04Version } from "./downgrade.js";
import { downgradeResource } from "./versionTranslations.js";
import { projectResourceForQuery } from "./versionProjection.js";

type Obj = Record<string, unknown>;

/** A resource carrying every key that any downgrade step removes, plus untouched keys. */
function kitchenSink(plural: ResourcePlural): Obj {
  const keep = { id: "x", label: "kept", version: "1:0" };
  switch (plural) {
    case "nodes":
      return {
        ...keep,
        description: "d",
        tags: {},
        api: {
          versions: ["v1.3"],
          endpoints: [
            { host: "h", port: 80, protocol: "http", authorization: true },
          ],
        },
        clocks: [{ name: "clk0", ref_type: "internal" }],
        services: [{ href: "http://h/", type: "t", authorization: true }],
        interfaces: [
          {
            name: "eth0",
            port_id: "p",
            chassis_id: "c",
            attached_network_device: { port_id: "a" },
          },
        ],
      };
    case "devices":
      return {
        ...keep,
        description: "d",
        tags: {},
        controls: [{ href: "http://h/", type: "t", authorization: true }],
        senders: [],
        receivers: [],
      };
    case "sources":
      return {
        ...keep,
        event_type: "boolean",
        channels: [],
        clock_name: "clk0",
        grain_rate: { numerator: 25, denominator: 1 },
        format: "urn:x-nmos:format:video",
      };
    case "flows":
      return {
        ...keep,
        event_type: "boolean",
        bit_depth: 8,
        colorspace: "BT709",
        components: [],
        device_id: "d",
        DID_SDID: [],
        frame_height: 1,
        frame_width: 1,
        grain_rate: {},
        interlace_mode: "progressive",
        media_type: "video/raw",
        sample_rate: {},
        transfer_characteristic: "SDR",
        format: "urn:x-nmos:format:video",
        source_id: "s",
      };
    case "senders":
      return {
        ...keep,
        caps: {},
        interface_bindings: ["eth0"],
        subscription: { receiver_id: null, active: false },
        transport: "urn:x-nmos:transport:rtp",
      };
    case "receivers":
      return {
        ...keep,
        interface_bindings: ["eth0"],
        subscription: { sender_id: null, active: false },
        caps: {},
        format: "urn:x-nmos:format:video",
      };
  }
}

const has = (o: Obj, k: string) => Object.hasOwn(o, k);
const first = (o: Obj, k: string) => (o[k] as Obj[])[0];

describe("downgradeResource", () => {
  it("v1.3 -> v1.2 removes only the v1.3 keys", () => {
    const node = downgradeResource("nodes", kitchenSink("nodes"), 3, 2);
    expect(has(first(node.api as Obj, "endpoints"), "authorization")).toBe(
      false,
    );
    expect(has(first(node, "services"), "authorization")).toBe(false);
    expect(has(first(node, "interfaces"), "attached_network_device")).toBe(
      false,
    );
    expect(first(node, "interfaces").name).toBe("eth0");
    expect(first(node.api as Obj, "endpoints").host).toBe("h");
    expect(
      has(node, "clocks") && has(node, "tags") && has(node, "description"),
    ).toBe(true);

    const dev = downgradeResource("devices", kitchenSink("devices"), 3, 2);
    expect(has(first(dev, "controls"), "authorization")).toBe(false);
    expect(first(dev, "controls").href).toBe("http://h/");

    for (const t of ["sources", "flows"] as const) {
      const r = downgradeResource(t, kitchenSink(t), 3, 2);
      expect(has(r, "event_type"), t).toBe(false);
      expect(r.label).toBe("kept");
    }
    // v1.2 keys survive a v1.3 -> v1.2 step
    const sender = downgradeResource("senders", kitchenSink("senders"), 3, 2);
    expect(
      has(sender, "caps") &&
        has(sender, "interface_bindings") &&
        has(sender, "subscription"),
    ).toBe(true);
  });

  it("v1.2 -> v1.1 removes interfaces, sender caps/bindings/subscription, receiver bindings and subscription.active", () => {
    const node = downgradeResource("nodes", kitchenSink("nodes"), 2, 1);
    expect(has(node, "interfaces")).toBe(false);
    expect(has(node, "api")).toBe(true);

    const sender = downgradeResource("senders", kitchenSink("senders"), 2, 1);
    for (const k of ["caps", "interface_bindings", "subscription"])
      expect(has(sender, k), k).toBe(false);

    const rx = downgradeResource("receivers", kitchenSink("receivers"), 2, 1);
    expect(has(rx, "interface_bindings")).toBe(false);
    expect(rx.subscription).toEqual({ sender_id: null });
    expect(has(rx, "caps")).toBe(true);
  });

  it("v1.1 -> v1.0 removes the v1.1 keys", () => {
    const node = downgradeResource("nodes", kitchenSink("nodes"), 1, 0);
    for (const k of ["api", "clocks", "description", "tags"])
      expect(has(node, k), k).toBe(false);
    const dev = downgradeResource("devices", kitchenSink("devices"), 1, 0);
    for (const k of ["controls", "description", "tags"])
      expect(has(dev, k), k).toBe(false);
    const src = downgradeResource("sources", kitchenSink("sources"), 1, 0);
    for (const k of ["channels", "clock_name", "grain_rate"])
      expect(has(src, k), k).toBe(false);
    const flow = downgradeResource("flows", kitchenSink("flows"), 1, 0);
    for (const k of [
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
    ])
      expect(has(flow, k), k).toBe(false);
    expect(flow.source_id).toBe("s");
  });

  it("chains steps: v1.3 -> v1.1 applies the v1.3 and v1.2 removals", () => {
    const node = downgradeResource("nodes", kitchenSink("nodes"), 3, 1);
    expect(has(node, "interfaces")).toBe(false);
    expect(has(first(node.api as Obj, "endpoints"), "authorization")).toBe(
      false,
    );
    expect(has(first(node, "services"), "authorization")).toBe(false);
    const sender = downgradeResource("senders", kitchenSink("senders"), 3, 1);
    expect(has(sender, "caps")).toBe(false);
  });

  it("does not mutate its input and is a no-op when not downgrading", () => {
    const src = kitchenSink("nodes");
    const before = JSON.stringify(src);
    downgradeResource("nodes", src, 3, 0);
    expect(JSON.stringify(src)).toBe(before);
    expect(downgradeResource("nodes", src, 2, 2)).toEqual(src);
    expect(downgradeResource("nodes", src, 1, 3)).toEqual(src);
  });

  it("projectResourceForQuery translates only when the stored version is newer", () => {
    const pv = (v: string) => parseIs04Version(v)!;
    const sink = kitchenSink("senders");
    expect(
      has(projectResourceForQuery("senders", sink, pv("v1.1"), "v1.3"), "caps"),
    ).toBe(false);
    expect(
      has(projectResourceForQuery("senders", sink, pv("v1.3"), "v1.3"), "caps"),
    ).toBe(true);
    expect(
      has(projectResourceForQuery("senders", sink, pv("v1.3"), "v1.2"), "caps"),
    ).toBe(true);
    // never across major versions
    expect(
      has(projectResourceForQuery("senders", sink, pv("v2.0"), "v1.3"), "caps"),
    ).toBe(true);
  });
});

describe("downgraded AMWA example resources stay schema-valid", () => {
  const validator = new ResourceValidator();
  const types: Array<[string, ResourcePlural]> = [
    ["node", "nodes"],
    ["device", "devices"],
    ["source", "sources"],
    ["flow", "flows"],
    ["sender", "senders"],
    ["receiver", "receivers"],
  ];
  for (const [single, plural] of types) {
    for (const to of [2, 1, 0]) {
      it(`${single}: v1.3 -> v1.${to}`, () => {
        const fixture = JSON.parse(
          readFileSync(
            new URL(`../schemas/fixtures/v1.3_${single}.json`, import.meta.url),
            "utf8",
          ),
        ) as Obj;
        const dg = downgradeResource(plural, fixture, 3, to);
        expect(validator.validate(`v1.${to}`, plural, dg)).toEqual({
          ok: true,
        });
      });
    }
  }
});
