// Connection file format: encode/parse round-trip, envelope and bare-array
// acceptance, view-field tolerance, secrets in the file, duplicate rejection,
// and merge counts.
import { describe, expect, it } from "vitest";
import {
  CONNECTION_FILE_VERSION,
  encodeConnectionFile,
  mergeConfigLists,
  parseConnectionFile,
  stripConfigView,
  validateConfigList,
  type ConnectionEntry,
} from "../lib/connection-file";
import { MAX_CONFIGS, type ConfigSecrets, type SshFsConfig } from "../contract";

const PROD: SshFsConfig = { name: "prod", host: "example.com", user: "deploy", root: "/srv/app" };

describe("encodeConnectionFile / parseConnectionFile", () => {
  it("round-trips the canonical envelope", () => {
    const json = encodeConnectionFile([PROD], {});
    expect(JSON.parse(json)).toEqual({ version: CONNECTION_FILE_VERSION, configs: [PROD] });
    expect(parseConnectionFile(json)).toEqual([PROD]);
  });

  it("round-trips saved passwords and passphrases", () => {
    const secrets: ConfigSecrets = { prod: { password: "s3cret", passphrase: "ph" } };
    const entry: ConnectionEntry = { ...PROD, secrets: { password: "s3cret", passphrase: "ph" } };
    const json = encodeConnectionFile([PROD], secrets);
    expect(JSON.parse(json)).toEqual({
      version: CONNECTION_FILE_VERSION,
      configs: [entry],
    });
    expect(parseConnectionFile(json)).toEqual([entry]);
  });

  it("omits secrets when none are saved for a config", () => {
    const json = encodeConnectionFile([PROD], { prod: {}, other: { password: "x" } });
    expect(JSON.parse(json)).toEqual({
      version: CONNECTION_FILE_VERSION,
      configs: [PROD],
    });
  });

  it("accepts a bare config array and strips view fields but keeps secrets", () => {
    expect(parseConnectionFile(JSON.stringify([PROD]))).toEqual([PROD]);
    expect(
      parseConnectionFile(
        JSON.stringify([{ ...PROD, connected: true, hasPassword: true, secrets: { password: "s3cret" } }]),
      ),
    ).toEqual([{ ...PROD, secrets: { password: "s3cret" } }]);
  });

  it("rejects junk with readable errors", () => {
    expect(() => parseConnectionFile("not json")).toThrow(/Not valid JSON/);
    expect(() => parseConnectionFile('{"version":1}')).toThrow(
      /Expected a JSON array of configs or an exported file/,
    );
    expect(() => parseConnectionFile('{"version":2,"configs":[]}')).toThrow(
      /Unsupported connection file version 2/,
    );
    expect(() => parseConnectionFile('[{"name":"prod","host":"x","hop":"a"}]')).toThrow(
      /Unrecognized key: "hop"/,
    );
    expect(() => parseConnectionFile('[{"name":"prod","host":"x","secrets":{"sudo":true}}]')).toThrow(
      /Unrecognized key/,
    );
  });
});

describe("validateConfigList", () => {
  it("rejects duplicate names and non-array input", () => {
    expect(() => validateConfigList([PROD, { ...PROD, host: "other" }])).toThrow(
      /Duplicate config name "prod"/,
    );
    expect(() => validateConfigList({ name: "x" })).toThrow(/configs/);
  });
});

describe("mergeConfigLists", () => {
  it("upserts by name and reports counts", () => {
    const existing = [PROD, { name: "stage", host: "stage.example.com" }];
    const incoming = [
      { name: "prod", host: "prod.example.com" }, // replaces
      { name: "dev", host: "dev.example.com" }, // adds
    ];
    expect(mergeConfigLists(existing, incoming)).toEqual({
      added: 1,
      updated: 1,
      configs: [
        { name: "prod", host: "prod.example.com" },
        { name: "stage", host: "stage.example.com" },
        { name: "dev", host: "dev.example.com" },
      ],
    });
  });

  it("rejects merges past the config cap", () => {
    const existing = Array.from({ length: MAX_CONFIGS }, (_, i) => ({
      name: `c${i}`,
      host: "x",
    }));
    expect(() => mergeConfigLists(existing, [{ name: "extra", host: "y" }])).toThrow(
      /64 config limit/,
    );
  });
});

describe("stripConfigView", () => {
  it("drops only the view fields", () => {
    const withView = { ...PROD, connected: true, hasPassword: true };
    expect(stripConfigView(withView)).toEqual(PROD);
  });

  it("drops secrets too (they live in the secrets setting)", () => {
    const withSecret = { ...PROD, secrets: { password: "s3cret" } };
    expect(stripConfigView(withSecret)).toEqual(PROD);
  });
});