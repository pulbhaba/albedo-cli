import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configPath, configTemplate, parseConfig, resolveProfile } from "../src/config/index.js";
import { ConfigError } from "../src/util/errors.js";
import { useTempHome } from "./helpers/env.js";

const home = useTempHome();

const sample = `
default_profile = "local"

[profiles.local]
auth_base_url = "http://localhost:8080/"
api_base_url = "http://localhost:8000//"

[profiles.prod]
auth_base_url = "https://auth.example.com"
api_base_url = "https://example.com/api/"
client_id = "custom"
scopes = "read"
callback_port = 53682
`;

describe("config", () => {
  it("applies defaults and trims trailing slashes", () => {
    const config = parseConfig(sample);
    expect(config.defaultProfile).toBe("local");
    expect(config.profiles.local).toEqual({
      authBaseUrl: "http://localhost:8080",
      apiBaseUrl: "http://localhost:8000",
      clientId: "albedo-cli",
      scopes: "read write",
      callbackPort: 0,
    });
    expect(config.profiles.prod).toMatchObject({
      apiBaseUrl: "https://example.com/api",
      clientId: "custom",
      scopes: "read",
      callbackPort: 53682,
    });
  });

  it("defaults the profile name to default", () => {
    expect(parseConfig("").defaultProfile).toBe("default");
  });

  it("rejects invalid URLs, ports and unknown keys", () => {
    expect(() => parseConfig(`[profiles.a]\nauth_base_url = "nope"\napi_base_url = "http://x"`)).toThrow(
      /auth_base_url .* not a valid URL/,
    );
    expect(() => parseConfig(`[profiles.a]\nauth_base_url = "ftp://x"\napi_base_url = "http://x"`)).toThrow(
      /http or https/,
    );
    expect(() => parseConfig(`[profiles.a]\nauth_base_url = "http://x"`)).toThrow(/api_base_url .* is required/);
    expect(() =>
      parseConfig(`[profiles.a]\nauth_base_url = "http://x"\napi_base_url = "http://x"\ncallback_port = 70000`),
    ).toThrow(/callback_port/);
    expect(() => parseConfig(`colour = "x"`)).toThrow(/Unknown top-level key/);
    expect(() => parseConfig(`this is = = not toml`)).toThrow(ConfigError);
  });

  it("resolves the config path from flag, environment and XDG", () => {
    expect(configPath()).toBe(join(home.dir(), "config", "albedo", "config.toml"));
    process.env.ALBEDO_CONFIG = "/etc/albedo.toml";
    expect(configPath()).toBe("/etc/albedo.toml");
    expect(configPath({ config: "/tmp/x.toml" })).toBe("/tmp/x.toml");
  });

  it("selects profiles by flag, environment and default", async () => {
    const file = join(home.dir(), "config", "albedo", "config.toml");
    await mkdir(join(home.dir(), "config", "albedo"), { recursive: true });
    await writeFile(file, sample);

    expect((await resolveProfile()).name).toBe("local");
    process.env.ALBEDO_PROFILE = "prod";
    const prod = await resolveProfile();
    expect(prod).toMatchObject({ name: "prod", authBaseUrl: "https://auth.example.com", configPath: file });
    expect((await resolveProfile({ profile: "local" })).name).toBe("local");
    await expect(resolveProfile({ profile: "missing" })).rejects.toThrow(/Profile "missing" not found .*local, prod/);
  });

  it("explains a missing config file", async () => {
    await expect(resolveProfile()).rejects.toThrow(/Config file not found.*albedo config init/);
  });

  it("produces a template that parses", () => {
    const config = parseConfig(configTemplate());
    expect(config.defaultProfile).toBe("local");
    expect(config.profiles.local?.apiBaseUrl).toBe("http://localhost:8000");
    expect(configTemplate()).toContain("https://auth.example.com");
  });
});
