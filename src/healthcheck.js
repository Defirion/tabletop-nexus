// Container health check for every listener this configuration should serve.
import { request } from "node:http";

import { readSplitConfiguration } from "./split-config.js";

function check(target, host) {
  return new Promise((done, reject) => {
    const probe = request({ ...target, path: "/healthz", agent: false, headers: host === undefined ? {} : { host } }, (response) => {
      response.resume();
      response.once("end", () => (response.statusCode === 200 ? done() : reject(new Error(`health check returned ${response.statusCode}`))));
    });
    const timer = setTimeout(() => probe.destroy(new Error("health check timed out")), 5_000);
    probe.once("close", () => clearTimeout(timer));
    probe.once("error", reject);
    probe.end();
  });
}

try {
  const split = readSplitConfiguration(process.env);
  const tcp = { host: "127.0.0.1", port: Number(process.env.PORT ?? "3000") };
  await Promise.all(split === null ? [check(tcp)]
    : [check(tcp, split.adminHost), check({ socketPath: split.playerSocket }, split.playerHost)]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
