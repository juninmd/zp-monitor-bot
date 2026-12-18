import { type BaseTool, FunctionTool } from "@google/adk";
import { z } from "zod";
import { config } from "../config";
import { type AuditEvent, auditEvent } from "../database";
import { runRconCommand } from "../rcon";
import { escapeHtml, type sendTelegram } from "../telegram";
import { remainingMin, tryConsume } from "./cooldowns";

// The HLDS console splits on ";" and does not strip a second layer of
// quotes - never interpolate raw player/LLM text into an RCON command
// without passing it through this first.
function sanitizeToken(s: string, maxLen: number): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, maxLen);
}

export interface PlayerCtx {
  name: string;
  uid: string;
  steamId: string;
}

interface PlayerToolDependencies {
  runRcon: typeof runRconCommand;
  notify: typeof sendTelegram;
  consume: typeof tryConsume;
  cooldownRemaining: typeof remainingMin;
  audit?: (event: AuditEvent) => Promise<void>;
}

const productionDependencies: PlayerToolDependencies = {
  runRcon: runRconCommand,
  // Ações da IA ficam só no log: o canal do Telegram é restrito a entrada/saída, chat e mapa.
  notify: (text) => console.info("[agent]", text),
  consume: tryConsume,
  cooldownRemaining: remainingMin,
  audit: auditEvent,
};

/** Builds the allowlisted admin tools, bound to the player who is chatting. */
export function buildToolsForPlayer(
  player: PlayerCtx,
  dependencies: PlayerToolDependencies = productionDependencies,
): BaseTool[] {
  // amx_* commands take the in-game name; a quoted exact-name target is safer
  // than uid against a stale/duplicated slot, and avoids letting the LLM name
  // an arbitrary other player (only this sender's own name is ever used).
  const safeName = player.name.replace(/["\n;]/g, "").slice(0, 32);
  const recordAudit = (request: string, response: string, status: AuditEvent["status"]) =>
    dependencies.audit?.({
      chatId: "ingame:chat",
      actor: `${player.name} (${player.steamId})`,
      action: "command",
      request,
      response,
      status,
    }) ?? Promise.resolve();

  const respawnPlayer = new FunctionTool({
    name: "respawn_player",
    description:
      "Ressuscita/respawna o jogador que está pedindo ajuda no chat (ele mesmo), caso esteja morto/travado esperando o round. Só funciona se ele estiver morto e num time válido.",
    execute: async () => {
      const key = `respawn:${player.steamId}`;
      if (!dependencies.consume(key, config.agentRespawnCooldownMin)) {
        return {
          ok: false,
          reason: `cooldown, tente de novo em ${dependencies.cooldownRemaining(key, config.agentRespawnCooldownMin)} min`,
        };
      }
      const cmd = `zp_respawn "${safeName}"`;
      const out = await dependencies.runRcon(cmd);
      await recordAudit(cmd, out.trim().slice(0, 200), "success").catch(() => {});
      dependencies.notify(
        `🤖 IA respawnou <b>${escapeHtml(player.name)}</b> a pedido dele no chat.`,
      );
      return { ok: true, rconOutput: out.trim().slice(0, 200) };
    },
  });

  const giveAmmoPacks = new FunctionTool({
    name: "give_ammo_packs",
    description:
      "Dá Ammo Packs (AP, a moeda do Zombie Plague) para o jogador que está pedindo no chat (ele mesmo). Use uma quantidade modesta.",
    parameters: z.object({
      amount: z
        .number()
        .int()
        .min(1)
        .max(config.agentAmmoMaxAmount)
        .describe(`Quantidade de AP a dar, entre 1 e ${config.agentAmmoMaxAmount}`),
    }),
    execute: async ({ amount }) => {
      const key = `ammo:${player.steamId}`;
      if (!dependencies.consume(key, config.agentAmmoCooldownMin)) {
        return {
          ok: false,
          reason: `cooldown, tente de novo em ${dependencies.cooldownRemaining(key, config.agentAmmoCooldownMin)} min`,
        };
      }
      const clamped = Math.min(Math.max(1, Math.round(amount)), config.agentAmmoMaxAmount);
      const cmd = `zp_give_ammo "${safeName}" ${clamped}`;
      const out = await dependencies.runRcon(cmd);
      await recordAudit(cmd, out.trim().slice(0, 200), "success").catch(() => {});
      dependencies.notify(
        `🤖 IA deu <b>${clamped} AP</b> para <b>${escapeHtml(player.name)}</b> a pedido dele no chat.`,
      );
      return { ok: true, amount: clamped, rconOutput: out.trim().slice(0, 200) };
    },
  });

  const unstickPlayer = new FunctionTool({
    name: "unstick_player",
    description:
      "Dá um leve empurrão (sem dano) no jogador que está pedindo ajuda no chat (ele mesmo), útil quando ele está preso/travado na geometria do mapa.",
    execute: async () => {
      const key = `unstick:${player.steamId}`;
      if (!dependencies.consume(key, config.agentRespawnCooldownMin)) {
        return {
          ok: false,
          reason: `cooldown, tente de novo em ${dependencies.cooldownRemaining(key, config.agentRespawnCooldownMin)} min`,
        };
      }
      const cmd = `amx_slap "${safeName}" 0`;
      const out = await dependencies.runRcon(cmd);
      await recordAudit(cmd, out.trim().slice(0, 200), "success").catch(() => {});
      dependencies.notify(
        `🤖 IA deu um "slap" (destravar) em <b>${escapeHtml(player.name)}</b> a pedido dele no chat.`,
      );
      return { ok: true, rconOutput: out.trim().slice(0, 200) };
    },
  });

  const changeMap = new FunctionTool({
    name: "change_map",
    description:
      "Troca o mapa do servidor quando os jogadores pedirem. Use com moderação - só quando explicitamente pedido, não por qualquer comentário.",
    parameters: z.object({
      mapName: z.string().min(3).max(32).describe("Nome exato do mapa (ex: zm_dust2)"),
    }),
    execute: async ({ mapName }) => {
      const safeMap = sanitizeToken(mapName, 32);
      if (safeMap.length < 3) {
        return { ok: false, reason: "nome de mapa inválido" };
      }
      const key = "map-change";
      if (!dependencies.consume(key, config.agentMapChangeCooldownMin)) {
        return {
          ok: false,
          reason: `cooldown global, tente de novo em ${dependencies.cooldownRemaining(key, config.agentMapChangeCooldownMin)} min`,
        };
      }
      const cmd = `changelevel ${safeMap}`;
      const out = await dependencies.runRcon(cmd);
      await recordAudit(cmd, out.trim().slice(0, 200), "success").catch(() => {});
      dependencies.notify(
        `🤖 IA trocou o mapa para <b>${escapeHtml(safeMap)}</b> a pedido de <b>${escapeHtml(player.name)}</b> no chat.`,
      );
      return { ok: true, mapName: safeMap, rconOutput: out.trim().slice(0, 200) };
    },
  });

  return [respawnPlayer, giveAmmoPacks, unstickPlayer, changeMap];
}
