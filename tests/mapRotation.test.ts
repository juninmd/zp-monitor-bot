import { expect, spyOn, test } from "bun:test";
import {
  checkMapRotation,
  decideMapRotation,
  type MapRotationConfig,
  type MapRotationRuntimeDeps,
} from "../src/mapRotation";
import { monitorState } from "../src/monitorState";

const baseConfig: MapRotationConfig = {
  enabled: true,
  emptyMinutes: 15,
  cooldownMinutes: 60,
  popularMaps: ["zm_dust2_2k15"],
  candidateMaps: ["zm_lost_temple", "zm_deleted_scryptmap", "zm_dust2_2k15"],
};

test("não roda antes do limiar de minutos vazio", () => {
  const decision = decideMapRotation("zm_unpopular", 0, 10, null, baseConfig);
  expect(decision.rotate).toBe(false);
});

test("não roda se o mapa atual já é popular", () => {
  const decision = decideMapRotation("zm_dust2_2k15", 0, 30, null, baseConfig);
  expect(decision.rotate).toBe(false);
});

test("não roda se ainda tem gente jogando", () => {
  const decision = decideMapRotation("zm_unpopular", 3, 30, null, baseConfig);
  expect(decision.rotate).toBe(false);
});

test("respeita o cooldown desde a última rotação automática", () => {
  const decision = decideMapRotation("zm_unpopular", 0, 30, 10, baseConfig);
  expect(decision.rotate).toBe(false);
});

test("roda passado o cooldown e escolhe um candidato diferente do atual", () => {
  const decision = decideMapRotation("zm_unpopular", 0, 30, 90, baseConfig);
  expect(decision.rotate).toBe(true);
  expect(decision.targetMap).toBe("zm_lost_temple");
  expect(decision.reason).toContain("zm_unpopular");
  expect(decision.reason).toContain("zm_lost_temple");
});

test("pula o primeiro candidato se ele for o mapa atual", () => {
  const decision = decideMapRotation("zm_lost_temple", 0, 30, null, baseConfig);
  expect(decision.targetMap).toBe("zm_deleted_scryptmap");
});

test("lista de candidatos vazia não roda e não estoura exceção", () => {
  const decision = decideMapRotation("zm_unpopular", 0, 30, null, {
    ...baseConfig,
    candidateMaps: [],
  });
  expect(decision.rotate).toBe(false);
  expect(decision.targetMap).toBeNull();
});

test("feature desligada nunca roda", () => {
  const decision = decideMapRotation("zm_unpopular", 0, 999, null, {
    ...baseConfig,
    enabled: false,
  });
  expect(decision.rotate).toBe(false);
});

test("avança circularmente entre 3 candidatos sem oscilar A <-> B", () => {
  const cfg: MapRotationConfig = {
    ...baseConfig,
    popularMaps: [],
    candidateMaps: ["zm_a", "zm_b", "zm_c"],
  };
  expect(decideMapRotation("zm_a", 0, 30, null, cfg).targetMap).toBe("zm_b");
  expect(decideMapRotation("zm_b", 0, 30, null, cfg).targetMap).toBe("zm_c");
  expect(decideMapRotation("zm_c", 0, 30, null, cfg).targetMap).toBe("zm_a");
});

test("prioriza mapa candidato com maior score de retenção quando disponível", () => {
  const cfg: MapRotationConfig = {
    ...baseConfig,
    popularMaps: [],
    candidateMaps: ["zm_a", "zm_b", "zm_c"],
  };
  const decision = decideMapRotation("zm_a", 0, 30, null, cfg, {
    zm_a: 9,
    zm_b: 2.1,
    zm_c: 6.5,
  });
  expect(decision.targetMap).toBe("zm_c");
});

test("falha no changelevel não queima o cooldown: tenta de novo no próximo tick", async () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});
  monitorState.connection.online = true;
  monitorState.info = {
    name: "x",
    map: "zm_unpopular",
    players: 0,
    maxplayers: 32,
    bots: 0,
    password: false,
    ping: 5,
  };
  monitorState.players = [];

  let now = 1_000_000;
  const rconCalls: string[] = [];
  const notified: string[] = [];
  let rconFails = true;
  const deps: Partial<MapRotationRuntimeDeps> = {
    now: () => now,
    loadScores: async () => ({}),
    config: {
      ...baseConfig,
      popularMaps: [],
      candidateMaps: ["zm_good"],
    },
    runRcon: async (command) => {
      rconCalls.push(command);
      if (rconFails) throw new Error("RCON timeout");
      return "ok";
    },
    notify: (text) => {
      notified.push(text);
    },
  };

  await checkMapRotation(deps);
  expect(rconCalls).toHaveLength(0);

  now += 16 * 60_000;
  await checkMapRotation(deps);
  expect(rconCalls).toEqual(["changelevel zm_good"]);
  expect(notified).toHaveLength(0);

  rconFails = false;
  now += 60_000;
  await checkMapRotation(deps);
  expect(rconCalls).toEqual(["changelevel zm_good", "changelevel zm_good"]);
  expect(notified).toHaveLength(1);

  now += 60_000;
  await checkMapRotation(deps);
  expect(rconCalls).toHaveLength(2);
  errorSpy.mockRestore();
});
