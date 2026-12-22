import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const docker = (args, options = {}) => run("docker", args, { timeout: 90_000, ...options });
const repo = fileURLToPath(new URL("../", import.meta.url));
const origin = "https://play.nexus.test";
const skip = process.env.NEXUS_DOCKER_TESTS !== "1";

test("ingress-check Compose has no published ports, game mounts or default tunnel connector", { skip }, async () => {
  const args = ["compose", "-f", resolve(repo, "deploy/compose.ingress-check.yaml")];
  const env = { ...process.env, NEXUS_PUBLIC_ORIGIN: origin };
  const defaults = JSON.parse((await docker([...args, "config", "--format", "json"], { env })).stdout);
  assert.equal(defaults.services.cloudflared, undefined);
  const config = JSON.parse((await docker([...args, "--profile", "tunnel", "config", "--format", "json"], { env })).stdout);
  const check = config.services["ingress-check"];
  const tunnel = config.services.cloudflared;
  assert.equal(check.network_mode, "none");
  assert.equal(check.user, "1000:2100");
  assert.equal(tunnel.user, "65532:2100");
  assert.deepEqual(check.command, ["node", "src/ingress-check.js"]);
  assert.equal(check.secrets, undefined);
  assert.equal(check.volumes.length, 1);
  assert.equal(tunnel.volumes.length, 1);
  assert.equal(tunnel.volumes[0].read_only, true);
  for (const service of [check, tunnel]) {
    assert.equal(service.ports, undefined);
    assert.equal(service.volumes[0].target, "/run/nexus-player");
    assert.equal(service.read_only, true);
    assert.deepEqual(service.cap_drop, ["ALL"]);
  }
  assert.deepEqual(tunnel.secrets, [{ source: "tunnel-token", target: "tunnel-token" }]);
  assert.ok(tunnel.command.includes("--token-file"));
  assert.equal(tunnel.environment?.TUNNEL_TOKEN, undefined);
});

test("Linux container socket admits only its ingress group and starts/stops cleanly without networking", {
  skip, timeout: 120_000,
}, async (t) => {
  const name = `nexus-ingress-test-${randomUUID()}`;
  const image = `${name}:test`;
  const volume = `${name}-socket`;
  t.after(async () => {
    await docker(["rm", "-f", name]).catch(() => undefined);
    await docker(["volume", "rm", volume]).catch(() => undefined);
    await docker(["image", "rm", image]).catch(() => undefined);
  });
  await docker(["build", "-f", resolve(repo, "deploy/Dockerfile"), "-t", image, repo]);
  await docker(["volume", "create", volume]);
  await docker(["run", "--rm", "--network", "none", "--user", "0:0", "-v", `${volume}:/run/nexus-player`,
    image, "node", "--input-type=module", "-e",
    'import { chownSync, chmodSync } from "node:fs"; chownSync("/run/nexus-player",1000,2100); chmodSync("/run/nexus-player",0o750);']);
  await docker(["run", "-d", "--name", name, "--read-only", "--network", "none", "--user", "1000:2100",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--memory", "128m", "--pids-limit", "32",
    "-e", `NEXUS_PUBLIC_ORIGIN=${origin}`, "-v", `${volume}:/run/nexus-player`, image, "node", "src/ingress-check.js"]);
  const probe = ["node", "src/ingress-check.js", "--probe"];
  // Retry only startup; each probe itself has an absolute three-second bound.
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try { await docker(["exec", name, ...probe]); ready = true; break; }
    catch { await new Promise((done) => setTimeout(done, 100)); }
  }
  assert.equal(ready, true, "connection check did not become ready");
  const client = (user) => docker(["run", "--rm", "--read-only", "--network", "none", "--user", user,
    "--cap-drop", "ALL", "-e", `NEXUS_PUBLIC_ORIGIN=${origin}`, "-v", `${volume}:/run/nexus-player:ro`, image, ...probe]);
  await client("65532:2100");
  await assert.rejects(client("2000:2000"), (error) => /EACCES/.test(error.stderr));
  const state = JSON.parse((await docker(["inspect", name])).stdout)[0];
  assert.equal(state.HostConfig.NetworkMode, "none");
  assert.ok(!state.HostConfig.PortBindings || Object.keys(state.HostConfig.PortBindings).length === 0);
  assert.equal(state.Mounts.length, 1);
  await docker(["stop", "--time", "5", name]);
  const stopped = JSON.parse((await docker(["inspect", name])).stdout)[0];
  assert.equal(stopped.State.ExitCode, 0);
  await docker(["start", name]);
  await docker(["exec", name, ...probe]);
});
