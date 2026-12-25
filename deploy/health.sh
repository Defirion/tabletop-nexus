#!/usr/bin/env bash
# Is Nexus well? Run it on the VM: bash deploy/health.sh [days]   It only reads.
set -euo pipefail
days="${1:-7}"
[[ "$days" =~ ^[0-9]+$ ]] || { echo "Usage: health.sh [days]" >&2; exit 2; }

docker exec tabletop-nexus node src/metrics-report.js "$days"

printf '\nMEMORY AND PROCESSOR (since each container started)\n'
for container in tabletop-nexus tabletop-nexus-game-runner-1; do
  docker exec "$container" node -e '
    const read = (name) => { try { return require("fs").readFileSync("/sys/fs/cgroup/" + name, "utf8"); } catch { return ""; } };
    const field = (text, name) => Number(new RegExp("^" + name + " (\\d+)", "m").exec(text)?.[1] ?? 0);
    const cpu = read("cpu.stat"), peak = Number(read("memory.peak")), limit = Number(read("memory.max"));
    const periods = field(cpu, "nr_periods"), killed = field(read("memory.events"), "oom_kill");
    console.log("   " + process.argv[1] + ": at most " + (peak ? Math.round(peak / 1048576) : "?") + " MB"
      + (limit ? " of " + Math.round(limit / 1048576) : "")
      + ", processor limit reached " + (periods ? Math.round(field(cpu, "nr_throttled") / periods * 100) : 0) + "% of the time"
      + (killed ? ", KILLED " + killed + " TIMES FOR TOO MUCH MEMORY" : "") + ".");
  ' "$container" || echo "   $container: not running"
done
